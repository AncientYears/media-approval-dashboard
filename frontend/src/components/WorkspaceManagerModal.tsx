import { useState, useRef, useEffect } from "react";
import { fetchWorkspaces, updateWorkspaceMetadata, completeWorkspace, deleteWorkspaceFile, deleteWorkspace, runWorkspaceScriptsStream } from "../api";
import ScriptDropdown from "./ScriptDropdown";

function formatBytes(bytes: number) {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i > 2 ? 2 : 1)} ${units[i]}`;
}

export interface WorkspaceManagerModalProps {
  open: boolean;
  requestId: number;
  workspaceIndex: number;
  onClose: () => void;
  onRefresh?: () => void;
}

export default function WorkspaceManagerModal({ open, requestId, workspaceIndex, onClose, onRefresh }: WorkspaceManagerModalProps) {
  const [ws, setWs] = useState<any>(null);
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [editValue, setEditValue] = useState("");
  const [running, setRunning] = useState(false);
  const [runResults, setRunResults] = useState<any[] | null>(null);
  /** The tools' own progress while a script runs: extraction/remux takes minutes
   *  and used to show nothing but a disabled button. */
  const [progress, setProgress] = useState<{ message: string; percent?: number; index?: number; total?: number; stage?: string } | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const editRef = useRef<HTMLInputElement>(null);
  /** Closing the modal aborts only the FEED. The server keeps extracting —
   *  its outputs still land in output/ — so this must never look like a cancel. */
  const runAbort = useRef<AbortController | null>(null);

  useEffect(() => () => runAbort.current?.abort(), []);

  // A ticking clock, because "Running…" with no numbers is indistinguishable
  // from a hang when the tool is silent for a stretch (a 40 GB 7z pass prints
  // its percentage only as it advances).
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 500);
    return () => clearInterval(t);
  }, [running]);

  const load = () => {
    fetchWorkspaces(requestId).then((data) => {
      const list = data.workspaces || [];
      const found = list.find((w: any) => w.index === workspaceIndex);
      setWs(found || null);
    }).catch(() => {});
  };

  useEffect(() => {
    if (open) load();
  }, [open, requestId, workspaceIndex]);

  useEffect(() => {
    if (editIdx !== null && editRef.current) editRef.current.focus();
  }, [editIdx]);

  if (!open || !ws) return null;

  const meta = ws.metadata || {};

  // Overall percent across a multi-artifact script: the tools report progress
  // for the artifact they are on, so a raw 0→100 per archive would reset the bar
  // mid-run and read as a regression.
  const overallPercent = (() => {
    if (!progress) return undefined;
    if (progress.stage === "done") return 100;
    if (progress.percent == null) return undefined;
    if (!progress.total) return progress.percent;
    return Math.min(100, Math.round((((progress.index ?? 1) - 1) + progress.percent / 100) / progress.total * 100));
  })();
  const elapsedLabel = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;

  const refreshAndReload = () => {
    if (onRefresh) onRefresh();
    load();
  };

  async function runScripts() {
    setRunning(true);
    setRunResults(null);
    setProgress({ message: "Starting…" });
    runAbort.current?.abort();
    const controller = new AbortController();
    runAbort.current = controller;
    try {
      const res = await runWorkspaceScriptsStream(requestId, ws.index, {
        onProgress: (p) =>
          setProgress({ message: p.message, percent: p.percent, index: p.index, total: p.total, stage: p.stage }),
        signal: controller.signal,
      });
      setRunResults(res.results);
    } catch (err: any) {
      // An abort is the user closing the modal, not a failed run: the server
      // keeps going and the outputs still land, so say nothing rather than
      // report a failure that did not happen.
      if (err?.name !== "AbortError") {
        setRunResults([{ id: "error", label: "Run failed", success: false, message: err?.message || "Run failed" }]);
      }
    } finally {
      setRunning(false);
      setProgress(null);
      refreshAndReload();
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {editIdx === ws.index ? (
              <input
                ref={editRef}
                className="workspace-edit-input"
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                onBlur={async () => {
                  if (editValue.trim()) {
                    await updateWorkspaceMetadata(requestId, ws.index, { name: editValue.trim() });
                    refreshAndReload();
                  }
                  setEditIdx(null);
                }}
                onKeyDown={async (e) => {
                  if (e.key === "Enter" && editValue.trim()) {
                    await updateWorkspaceMetadata(requestId, ws.index, { name: editValue.trim() });
                    refreshAndReload();
                    setEditIdx(null);
                  }
                  if (e.key === "Escape") setEditIdx(null);
                }}
              />
            ) : (
              <h3 style={{ margin: 0, cursor: "pointer" }} onClick={() => { setEditValue(meta.name || `Job ${ws.index}`); setEditIdx(ws.index); }}>
                {meta.name || `Job ${ws.index}`}
              </h3>
            )}
          </div>
          <button className="modal-close" onClick={onClose}>&times;</button>
        </div>
        <div className="modal-body">
          <div className="ws-manager-meta">
            <span>{ws.inputCount} input{ws.inputCount !== 1 ? "s" : ""}</span>
            <span>{ws.outputCount} output{ws.outputCount !== 1 ? "s" : ""}</span>
            <span className="ws-manager-date">{new Date(meta.createdAt).toLocaleDateString()}</span>
          </div>
          <div className="ws-manager-section-label">Notes</div>
          <textarea
            className="ws-manager-notes-input"
            rows={2}
            placeholder="Add notes about this workspace..."
            value={meta.notes || ""}
            onChange={(e) => { setWs({ ...ws, metadata: { ...meta, notes: e.target.value } }); }}
            onBlur={async () => { await updateWorkspaceMetadata(requestId, ws.index, { notes: meta.notes || "" }); }}
          />
          <div className="ws-manager-section-label">Scripts</div>
          <ScriptDropdown
            value={meta.scripts || []}
            onChange={async (next) => {
              setWs({ ...ws, metadata: { ...meta, scripts: next } });
              setRunResults(null);
              await updateWorkspaceMetadata(requestId, ws.index, { scripts: next });
            }}
            placeholder="Select scripts..."
          />
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
            <button
              className={`btn btn-tiny ${(meta.scripts || []).length > 0 && !running ? "btn-secondary" : "btn-secondary btn-disabled"}`}
              disabled={(meta.scripts || []).length === 0 || running}
              title={(meta.scripts || []).length === 0 ? "Select a script first" : "Run selected scripts on inputs/"}
              onClick={runScripts}
            >
              {running ? `Running… ${elapsedLabel}` : "Run scripts"}
            </button>
            {running && progress?.message && (
              <span className="ws-run-message" title={progress.message}>
                {progress.message}
              </span>
            )}
          </div>
          {running && (
            <div className="ws-run-progress">
              <div
                className={`ws-run-bar${overallPercent == null ? " ws-run-bar-indeterminate" : ""}`}
                role="progressbar"
                aria-valuenow={overallPercent}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="ws-run-fill" style={overallPercent == null ? undefined : { width: `${overallPercent}%` }} />
              </div>
              <div className="ws-run-meta">
                <span>{overallPercent == null ? "working…" : `${overallPercent}%`}</span>
                <span>{elapsedLabel}</span>
              </div>
            </div>
          )}
          {runResults && (
            <div className="ws-manager-section" style={{ marginTop: 6 }}>
              {runResults.map((r: any, i: number) => (
                <div key={i} style={{ fontSize: 12, marginBottom: 4 }}>
                  <span style={{ color: r.success ? "var(--success, #4ade80)" : "var(--danger, #f87171)" }}>
                    {r.success ? "●" : "■"} {r.label}:
                  </span>{" "}
                  <span style={{ color: "var(--text-secondary)" }}>{r.message}</span>
                  {r.errors?.length > 0 && (
                    <ul style={{ margin: "2px 0 0 16px", color: "var(--text-secondary)" }}>
                      {r.errors.map((e: string, j: number) => <li key={j}>{e}</li>)}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="ws-manager-section">
            <div className="ws-manager-section-label">Inputs ({ws.inputCount})</div>
            {ws.inputFiles?.length > 0 ? (
              ws.inputFiles.map((f: any) => (
                <div key={f.name} className="ws-manager-output-path ws-file-row">
                  <span className="ws-file-exists">{f.exists ? "\u25CF" : "\u25CB"}</span>
                  <span className="ws-file-name" title={f.name}>{f.name}</span>
                  <span className="ws-file-size">{formatBytes(f.size)}</span>
                  <button className="btn btn-danger btn-tiny" title="Delete" onClick={async () => {
                    await deleteWorkspaceFile(requestId, ws.index, "inputs", f.name);
                    refreshAndReload();
                  }}>&times;</button>
                </div>
              ))
            ) : (
              <div className="ws-manager-empty">No input files</div>
            )}
          </div>
          <div className="ws-manager-section">
            <div className="ws-manager-section-label">Outputs ({ws.outputCount})</div>
            {ws.outputFiles?.length > 0 ? (
              ws.outputFiles.map((f: any) => (
                <div key={f.name} className="ws-manager-output-path ws-file-row">
                  <span className="ws-file-exists">{f.exists ? "\u25CF" : "\u25CB"}</span>
                  <span className="ws-file-name" title={`${f.name} - Click to copy`} onClick={() => navigator.clipboard.writeText(f.name)}>{f.name}</span>
                  <span className="ws-file-size">{formatBytes(f.size)}</span>
                  <button className="btn btn-danger btn-tiny" title="Delete" onClick={async () => {
                    await deleteWorkspaceFile(requestId, ws.index, "output", f.name);
                    refreshAndReload();
                  }}>&times;</button>
                </div>
              ))
            ) : (
              <div className="ws-manager-empty">Place processed files in workspace/output/</div>
            )}
          </div>
          {meta.outputPaths?.length > 0 && (
            <div className="ws-manager-section ws-manager-processed">
              <div className="ws-manager-section-label">Processed</div>
              {meta.outputPaths.map((p: string, i: number) => (
                <div key={i} className="ws-manager-output-path" title="Click to copy" onClick={() => navigator.clipboard.writeText(p)}>
                  {p}
                </div>
              ))}
            </div>
          )}
          <div className="ws-manager-actions">
            <button
              className={`btn btn-tiny ${ws.outputCount > 0 ? "btn-primary" : "btn-secondary btn-disabled"}`}
              disabled={ws.outputCount === 0 || meta.status === "completed"}
              title={ws.outputCount === 0 ? "Add output files to enable" : ""}
              onClick={async () => {
                if (!confirm(`Complete "${meta.name || `Job ${ws.index}`}"? Inputs will be deleted, outputs moved to /Processed for library import.`)) return;
                await completeWorkspace(requestId, ws.index);
                refreshAndReload();
                onClose();
              }}
            >
              {meta.status === "completed" ? "Completed" : "Complete & Import"}
            </button>
            <button className="btn btn-danger btn-tiny" onClick={async () => {
              if (!confirm(`Delete workspace "${meta.name || `Job ${ws.index}`}"? This cannot be undone.`)) return;
              await deleteWorkspace(requestId, ws.index);
              if (onRefresh) onRefresh();
              onClose();
            }}>Delete Job</button>
          </div>
        </div>
      </div>
    </div>
  );
}
