import { useCallback, useEffect, useState } from "react";
import { scanTrackers, restoreTrackers, linkTrackerTorrent, moveOrphans, deleteOrphans, removeDuplicateTrackers, orphanToWorkspace } from "../api";
import { useToast } from "./Toast";
import WorkspaceManagerModal from "./WorkspaceManagerModal";

interface MissingFile {
  torrentPath: string;
  length: number;
  /** Video file — its absence blocks a restore. Sidecars (nfo/txt/jpg/…) are skipped instead. */
  media: boolean;
  fileIndex: number;
  /** Non-null when the file sits at its expected download path but is not at
   *  full length yet (a partially-downloaded torrent). Present, not missing. */
  partialPath?: string | null;
  /** Bytes currently on disk for a partial file. */
  partialSize?: number;
  /** Non-null when a size-matching file was found but its bytes failed the
   *  torrent's own piece hash — a wrong file, or one overwritten through a
   *  hardlink by a past bad restore. Never used; listed so it can be repaired. */
  corrupt?: { path: string; tree: string } | null;
}

interface TrackerRow {
  infoHash: string;
  name: string;
  sourcePath: string;
  announce: string[];
  layout: "single" | "folder";
  typeGuess: "movie" | "series";
  totalSize: number;
  complete: boolean;
  /** False for a RAR/archive release with no video file of its own — there,
   *  every absent file blocks (the archive is the content). */
  hasMedia: boolean;
  coveredBytes: number;
  fileCount: number;
  missing: MissingFile[];
  matches: { torrentPath: string; length: number; sourcePath: string | null; tree: string; unique: boolean }[];
  live: boolean;
  liveState: string | null;
  liveProgress: number | null;
  liveVerified: boolean;
  liveChecking: boolean;
  linkedRequest: { request_id: number; title: string } | null;
  storedTracker: boolean;
}

/** What the entry actually holds. A packed release (RAR set / Blu-ray disc) has
 *  no playable file, so "Move to Processed" is the wrong action for it — the
 *  drive script is, and the row says so. */
type OrphanContent = "disc" | "archive" | "video" | "none";

const CONTENT_LABEL: Record<OrphanContent, string> = {
  disc: "Blu-ray disc",
  archive: "RAR archive",
  video: "video",
  none: "no playable content",
};

const CONTENT_HINT: Record<OrphanContent, string> = {
  disc: "No playable file — BDMV disc structure. Use To workspace → Remux Blu-ray disc.",
  archive: "No playable file — split archive volumes. Use To workspace → Extract archives.",
  video: "A playable video file.",
  none: "Nothing playable, and no archive or disc structure to unpack.",
};

interface OrphanRow {
  path: string;
  type: "movie" | "series";
  name: string;
  isDir: boolean;
  sizeMb: number;
  videoCount: number;
  existsInProcessed: boolean;
  /** Older backend builds omit this — treat a missing value as unknown. */
  content?: OrphanContent;
  matchedRequest: { id: number; title: string; season: number | null } | null;
}

interface ScanData {
  trackers: TrackerRow[];
  orphans: OrphanRow[];
  duplicates: { infoHash: string; sourcePath: string }[];
  parseErrors: { file: string; error: string }[];
  healed?: { request_id: number; title: string }[];
}

function fmtMB(v: number): string {
  if (!v) return "0 MB";
  const gb = v / 1024;
  return gb >= 1 ? `${gb.toFixed(2)} GB` : `${Math.round(v)} MB`;
}

function fmtBytes(v: number): string {
  if (v <= 0) return "0 B";
  if (v >= 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

/** Floor to one decimal — a 99.9% torrent must never read 100%. */
function fmtPct(p: number): string {
  const pct = Math.floor((p || 0) * 1000) / 10;
  return pct >= 100 ? "100" : Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
}

/** Media files that are genuinely absent — partials (present at their download
 *  path, still incomplete) and sidecars do not block a restore. */
function blockingMediaCount(t: TrackerRow): number {
  return t.missing.filter((m) => m.media && !m.partialPath).length;
}

function partialCount(t: TrackerRow): number {
  return t.missing.filter((m) => m.partialPath).length;
}

/** Absent entirely (excludes partials). */
function absentCount(t: TrackerRow): number {
  return t.missing.filter((m) => !m.partialPath).length;
}

/** Which trees satisfy the plan's files — "1 download · 2 library". */
function matchTreeSummary(t: TrackerRow): string {
  const counts: Record<string, number> = {};
  for (const m of t.matches || []) {
    if (!m.sourcePath) continue;
    counts[m.tree] = (counts[m.tree] || 0) + 1;
  }
  return ["download", "processed", "library"]
    .filter((tree) => counts[tree])
    .map((tree) => `${counts[tree]} ${tree}`)
    .join(" · ");
}

/** Every file the torrent tracks, each with an explicit present/missing status.
 *  The old panel listed ONLY the missing files, so a file that was present had
 *  no row at all and "orange = present" was a fair reading of the colours. */
type FileStatus = "present" | "missing-media" | "missing-side" | "partial" | "corrupt";
interface FileRow {
  key: string;
  name: string;
  size: number;
  status: FileStatus;
  tree?: string;
  partialSize?: number;
  /** Where a present file was found. Matching is by byte length across every
   *  tree, so an identical sidecar from an unrelated release can satisfy this
   *  torrent — showing the source folder makes that visible instead of magic.
   *  For a corrupt row this is the file that failed the hash. */
  source?: string;
}

/** Immediate parent folder of a path, for the compact source hint. */
function parentDir(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

function fileRows(t: TrackerRow): FileRow[] {
  const rows: FileRow[] = [];
  for (const m of t.matches || []) {
    // A null sourcePath is a zero-length entry or torrent padding — present but
    // not a real file, so it is left out of the listing.
    if (!m.sourcePath) continue;
    rows.push({
      key: m.torrentPath,
      name: m.torrentPath.split("/").pop() || m.torrentPath,
      size: m.length,
      status: "present",
      tree: m.tree,
      source: m.sourcePath,
    });
  }
  for (const m of t.missing) {
    if (m.corrupt) {
      rows.push({
        key: m.torrentPath,
        name: m.torrentPath.split("/").pop() || m.torrentPath,
        size: m.length,
        status: "corrupt",
        tree: m.corrupt.tree,
        source: m.corrupt.path,
      });
      continue;
    }
    rows.push({
      key: m.torrentPath,
      name: m.torrentPath.split("/").pop() || m.torrentPath,
      size: m.length,
      status: m.partialPath ? "partial" : m.media || !t.hasMedia ? "missing-media" : "missing-side",
      partialSize: m.partialSize,
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

const FLAG: Record<FileStatus, string> = {
  present: "✓",
  "missing-media": "✗",
  "missing-side": "✗",
  partial: "◐",
  corrupt: "!",
};

const FLAG_CLASS: Record<FileStatus, string> = {
  present: "file-present",
  "missing-media": "miss-media",
  "missing-side": "miss-side",
  partial: "miss-partial",
  corrupt: "miss-corrupt",
};

const TYPE_HINT =
  "A .torrent carries no movie/series label of its own. This picks the destination " +
  "(Movies vs Series download folder) and which requests are matched when linking. " +
  "Guessed from the release name — a S01E01 makes it a Series.";

const STORED_HINT =
  "Tracker metadata is archived in Trackers/<hash>/ (.torrent + trackers.json). " +
  "Restore still (re)creates any missing hardlinks — files already in place are left untouched.";

function statusOf(t: TrackerRow): { label: string; cls: string } {
  if (t.live && t.liveChecking) {
    return { label: `Verifying ${fmtPct(t.liveProgress || 0)}%`, cls: "tor-state-check" };
  }
  if (t.live && t.liveVerified) return { label: "In qBittorrent · complete", cls: "tor-state-up" };
  if (t.live) {
    const st = (t.liveState || "").toLowerCase();
    if ((st.includes("dl") || st.includes("downloading")) && t.liveProgress != null && t.liveProgress < 1) {
      return { label: `Downloading ${fmtPct(t.liveProgress)}%`, cls: "tor-state-muted" };
    }
    return { label: t.liveState || "In qBittorrent", cls: "tor-state-muted" };
  }
  if (t.complete) return { label: "Ready to restore", cls: "tor-state-up" };
  const media = blockingMediaCount(t);
  return { label: media > 0 ? `${media} media file(s) missing` : `${absentCount(t)} file(s) missing`, cls: "tor-state-err" };
}

export default function TrackerRecoveryModal({ onClose }: { onClose: () => void }) {
  const [scan, setScan] = useState<ScanData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<"trackers" | "orphans">("trackers");
  const [types, setTypes] = useState<Record<string, "movie" | "series">>({});
  const [orphanPicks, setOrphanPicks] = useState<Set<string>>(new Set());
  /** Per-row failure text, so a refused/failed move names the reason instead of
   *  only counting ("1 failed") in a toast. */
  const [orphanErrors, setOrphanErrors] = useState<Record<string, string>>({});
  /** Workspace opened right after an orphan was captured into one. */
  const [wsTarget, setWsTarget] = useState<{ requestId: number; index: number } | null>(null);
  const [allowMissingMap, setAllowMissingMap] = useState<Record<string, boolean>>({});
  const [healNote, setHealNote] = useState<string | null>(null);
  const { toast } = useToast();

  // Busy is PER-ROW, so restoring/linking one tracker keeps every other row's
  // buttons live — a single global flag made the whole list appear disabled
  // until the modal was closed and reopened. Global operations (orphan move,
  // duplicate cleanup) still disable everything while they run.
  const markBusy = (key: string) => setBusy((prev) => new Set(prev).add(key));
  const clearBusy = (key: string) =>
    setBusy((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  const globalBusy = busy.has("move-orphans") || busy.has("dupes");
  const rowBusyOf = (hash: string) => busy.has(hash) || busy.has(`link-${hash}`);

  useEffect(() => {
    if (!healNote) return;
    toast(healNote, "success");
    setHealNote(null);
  }, [healNote, toast]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await scanTrackers();
      setScan(data);
      setError("");
      if (data.healed?.length) {
        setHealNote(
          data.healed.length === 1
            ? `#${data.healed[0].request_id} (${data.healed[0].title}) is already in the library — marked complete`
            : `${data.healed.length} linked requests are already in the library — marked complete`,
        );
      }
      setTypes((prev) => {
        const next = { ...prev };
        for (const t of data.trackers as TrackerRow[]) {
          if (!next[t.infoHash]) next[t.infoHash] = t.typeGuess;
        }
        return next;
      });
      setOrphanPicks((prev) => {
        const next = new Set(prev);
        for (const o of data.orphans as OrphanRow[]) next.add(o.path);
        return next;
      });
    } catch (err: any) {
      setError(err?.response?.data?.error || err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Poll while any tracker is still verifying — a restore adds torrents that
  // recheck, and the UI must track them live.
  useEffect(() => {
    const hasChecking = !!scan?.trackers.some((t) => t.liveChecking);
    if (!hasChecking) return;
    const t = setInterval(() => load(true), 3000);
    return () => clearInterval(t);
  }, [load, scan?.trackers]);

  async function restore(t: TrackerRow) {
    markBusy(t.infoHash);
    try {
      const res = await restoreTrackers([
        { infoHash: t.infoHash, type: types[t.infoHash] || t.typeGuess, allowMissing: !!allowMissingMap[t.infoHash] },
      ]);
      const r = res.results?.[0];
      if (r?.ok) {
        toast(
          `${t.name}: ${r.verified ? "added, verified" : r.verifying ? "added, verifying" : "added"}`,
          "success",
        );
        if (r.skippedFiles) toast(`${t.name}: skipping ${r.skippedFiles} missing sidecar file(s)`, "success");
        if (r.contentAligned) toast(`${t.name}: linked ${r.contentAligned} file(s) to qBittorrent's path`, "success");
        if (r.warn) toast(`${t.name}: ${r.warn}`, "error");
        await load(true);
      } else {
        toast(`${t.name}: ${r?.error || "failed"}`, "error");
      }
    } catch (err: any) {
      toast(err?.response?.data?.error || err.message, "error");
    } finally {
      clearBusy(t.infoHash);
    }
  }

  async function link(t: TrackerRow) {
    markBusy(`link-${t.infoHash}`);
    try {
      const res = await linkTrackerTorrent(t.infoHash, types[t.infoHash] || t.typeGuess);
      if (res.linked) {
        if (res.moved) {
          toast(
            `${t.name}: moved to #${res.linked.requestId} — was linked to #${res.moved.fromId} (${res.moved.fromTitle})`,
            "success",
          );
        } else {
          toast(
            res.inLibrary
              ? `${t.name}: linked to #${res.linked.requestId} — already in library, marked complete`
              : `${t.name}: linked to request #${res.linked.requestId}`,
            "success",
          );
        }
        if (res.note) toast(`${t.name}: ${res.note}`, "error");
      } else {
        toast(`${t.name}: restored but no matching request found`, "error");
      }
      await load(true);
    } catch (err: any) {
      toast(err?.response?.data?.error || err.message, "error");
    } finally {
      clearBusy(`link-${t.infoHash}`);
    }
  }

  function toggleOrphan(p: string) {
    setOrphanPicks((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  }

  // Bulk pick for the orphan list. Acts on what is VISIBLE, so the checkbox is
  // never "all of something the user cannot see". The list pre-selects every
  // orphan on scan, but after a move clears the picks there was no way back.
  function toggleAllOrphans() {
    const all = scan?.orphans || [];
    const every = all.length > 0 && all.every((o) => orphanPicks.has(o.path));
    setOrphanPicks(every ? new Set() : new Set(all.map((o) => o.path)));
  }

  // A download orphan that is a leftover hardlink of a file already in
  // /Processed (same inode) can be deleted: it removes only the /download
  // copy — content, inode identity and the request all live on in Processed,
  // and saved-tracker restores (which match by bytes) still find the content.
  async function deleteOrphan(o: OrphanRow) {
    if (
      !window.confirm(
        `Delete "${o.name}" from the download folder?\n\nIts content is already hardlinked into /Processed, so nothing is lost — this only removes the leftover download copy.`,
      )
    ) {
      return;
    }
    const busyKey = `del-${o.path}`;
    markBusy(busyKey);
    try {
      const res = await deleteOrphans([{ path: o.path, type: o.type }]);
      const r = res.results?.[0];
      if (r?.ok) toast(`${o.name}: deleted (content stays in /Processed)`, "success");
      else toast(`${o.name}: ${r?.error || "failed"}`, "error");
      await load(true);
    } catch (err: any) {
      toast(err?.response?.data?.error || err.message, "error");
    } finally {
      clearBusy(busyKey);
    }
  }

  async function moveSelectedOrphans() {
    if (!scan) return;
    const selected = scan.orphans.filter((o) => orphanPicks.has(o.path));
    if (selected.length === 0) return;
    markBusy("move-orphans");
    try {
      const res = await moveOrphans(selected.map((o) => ({ path: o.path, type: o.type })));
      const failures: { path: string; error: string }[] = (res.results || []).filter((r: any) => !r.ok);
      const ok = (res.results?.length || 0) - failures.length;
      // Name the reason on the row AND in the toast: the server's per-item text
      // ("Packed archive (RAR/7z) — use To workspace…") is the only thing that
      // tells the user what to do instead.
      setOrphanErrors(Object.fromEntries(failures.map((f) => [f.path, f.error])));
      if (failures.length === 0) {
        toast(`Moved ${ok} orphan(s) to Processed`, "success");
      } else {
        const first = failures[0].error;
        toast(
          `Moved ${ok}, ${failures.length} failed — ${first}${failures.length > 1 ? " (see the rows for the rest)" : ""}`,
          "error",
        );
      }
      setOrphanPicks(new Set());
      await load(true);
    } catch (err: any) {
      toast(err?.response?.data?.error || err.message, "error");
    } finally {
      clearBusy("move-orphans");
    }
  }

  // Capture ONE orphan (usually a packed release: a RAR set or a Blu-ray disc
  // folder) into a workspace, with the script that makes it playable already
  // attached, then open that workspace so the next click is "Run scripts".
  // /download is only read — moveToWorkspaceSync hardlinks into inputs/.
  async function orphanToWorkspaceRow(o: OrphanRow) {
    const busyKey = `ws-${o.path}`;
    markBusy(busyKey);
    try {
      const res = await orphanToWorkspace({ path: o.path, type: o.type });
      setOrphanErrors((prev) => {
        const next = { ...prev };
        delete next[o.path];
        return next;
      });
      toast(
        `"${o.name}" → workspace #${res.workspaceIndex} (request #${res.requestId})${
          res.scripts?.length ? ` with ${res.scripts.join(", ")}` : ""
        }`,
        "success",
      );
      setOrphanPicks((prev) => {
        const next = new Set(prev);
        next.delete(o.path);
        return next;
      });
      setWsTarget({ requestId: res.requestId, index: res.workspaceIndex });
    } catch (err: any) {
      const msg = err?.response?.data?.error || err.message;
      setOrphanErrors((prev) => ({ ...prev, [o.path]: msg }));
      toast(msg, "error");
    } finally {
      clearBusy(busyKey);
    }
  }

  // Same-hash .torrent copies beyond the surviving one: delete them so the
  // saved-trackers list stops showing phantom duplicates. One copy per hash
  // always remains (the keeper is never in the duplicates list).
  async function removeDuplicates() {
    if (!scan || scan.duplicates.length === 0) return;
    markBusy("dupes");
    try {
      const res = await removeDuplicateTrackers();
      const count = res.removed?.length || 0;
      toast(
        `Removed ${count} duplicate .torrent file(s)${res.errors?.length ? `, ${res.errors.length} failed` : ""}`,
        res.errors?.length ? "error" : "success",
      );
      await load(true);
    } catch (err: any) {
      toast(err?.response?.data?.error || err.message, "error");
    } finally {
      clearBusy("dupes");
    }
  }

  const allTrackers = scan?.trackers || [];
  // Restore = things to restore: only unlinked rows. Linked torrents live on
  // the Torrents page, where their Re-link action belongs.
  const visible = allTrackers.filter((t) => !t.linkedRequest);
  const orphans = scan?.orphans || [];

  return (
    <div className="modal-overlay" onClick={() => !busy.size && onClose()}>
      <div className="modal-box tracker-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">
          Restore saved trackers
          <button className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="tracker-tabs">
          <button className={`tracker-tab ${tab === "trackers" ? "active" : ""}`} onClick={() => setTab("trackers")}>
            Saved trackers <span className="tracker-tab-count">{visible.length}</span>
          </button>
          <button className={`tracker-tab ${tab === "orphans" ? "active" : ""}`} onClick={() => setTab("orphans")}>
            Download orphans <span className="tracker-tab-count">{orphans.length}</span>
          </button>
        </div>
        <div className="modal-body">
          {error && <div className="tor-error">{error}</div>}
          {loading && <div className="tor-empty">Scanning trackers vs download/processed/library…</div>}

          {!loading && scan && tab === "trackers" && (
            <div className="tracker-section">
              <div className="tracker-section-title">
                Restore puts the files back into the download folder and re-adds the torrent paused for verification.
                {scan.duplicates.length > 0 && (
                  <button
                    className="tracker-note tracker-note-btn"
                    title="Same info hash saved more than once (.torrent duplicates). Deleting the extras keeps exactly one copy per torrent."
                    disabled={busy.size > 0}
                    onClick={removeDuplicates}
                  >
                    {scan.duplicates.length} duplicate(s) — remove
                  </button>
                )}
                {scan.parseErrors.length > 0 && <span className="tracker-note tracker-note-err">{scan.parseErrors.length} unreadable</span>}
              </div>

              {visible.length === 0 && (
                <div className="tor-empty">
                  {allTrackers.length === 0 ? "No saved trackers found." : "Every saved tracker is linked — nothing left to restore."}
                </div>
              )}

              <div className="tracker-list">
                {visible.map((t) => {
                  const st = statusOf(t);
                  const isBusy = rowBusyOf(t.infoHash);
                  const stopped = t.live || rowBusyOf(t.infoHash) || globalBusy;
                  const blocking = blockingMediaCount(t);
                  const partials = partialCount(t);
                  const ready = t.fileCount - t.missing.length;
                  const treeSummary = matchTreeSummary(t);
                  const rows = fileRows(t);
                  const presentRows = rows.filter((r) => r.status === "present").length;
                  const corruptRows = rows.filter((r) => r.status === "corrupt").length;
                  const sideMissing = t.hasMedia ? absentCount(t) - blocking : 0;
                  const summaryParts: string[] = [];
                  if (blocking > 0) summaryParts.push(`${blocking} media missing — restore blocked`);
                  if (!t.hasMedia && absentCount(t) > 0) {
                    summaryParts.push(`${absentCount(t)} file(s) missing — no video in this release, all required`);
                  } else if (sideMissing > 0) {
                    summaryParts.push(`${sideMissing} sidecar missing — skipped on restore`);
                  }
                  if (partials > 0) summaryParts.push(`${partials} partially downloaded`);
                  const detailCls = blocking > 0 || (!t.hasMedia && absentCount(t) > 0) ? "blocking" : partials > 0 && sideMissing === 0 ? "partial" : "skippable";
                  return (
                    <div className={`tracker-item ${isBusy ? "tracker-item-busy" : ""}`} key={t.infoHash}>
                      <div className="tracker-item-head">
                        <span className={`tor-state ${st.cls}`}>{st.label}</span>
                        <div className="tracker-item-actions">
                          {t.live && t.liveVerified && (
                            <button className="btn btn-small btn-primary" disabled={globalBusy || rowBusyOf(t.infoHash)} onClick={() => link(t)}>
                              Link to request
                            </button>
                          )}
                          {!t.live && (
                            <>
                              <button
                                className="btn btn-small btn-primary"
                                disabled={(!t.complete && !allowMissingMap[t.infoHash]) || globalBusy || rowBusyOf(t.infoHash)}
                                title={
                                  t.complete
                                    ? undefined
                                    : allowMissingMap[t.infoHash]
                                      ? "Restoring anyway — the missing file(s) will be downloaded from peers once the torrent is resumed"
                                      : "Video files are missing on disk — expand the file list below to see which"
                                }
                                onClick={() => restore(t)}
                              >
                                Restore{!t.complete && allowMissingMap[t.infoHash] ? " anyway" : ""}
                              </button>
                              {!t.complete && (
                                <label
                                  className="tracker-allow-missing"
                                  title="Restores the matched files and lets qBittorrent download whatever is missing — only useful while the tracker still has peers."
                                >
                                  <input
                                    type="checkbox"
                                    checked={!!allowMissingMap[t.infoHash]}
                                    disabled={globalBusy || rowBusyOf(t.infoHash)}
                                    onChange={(e) => setAllowMissingMap((p) => ({ ...p, [t.infoHash]: e.target.checked }))}
                                  />
                                  Restore missing files anyway
                                </label>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                      <div className="tracker-name-row">
                        <span className="tracker-name" title={t.name}>{t.name}</span>
                        <span className="tor-hash" title={t.infoHash}>{t.infoHash.slice(0, 12)}</span>
                      </div>
                      <div className="tracker-item-sub">
                        <select
                          className="tracker-type"
                          title={TYPE_HINT}
                          value={types[t.infoHash] || t.typeGuess}
                          disabled={stopped}
                          onChange={(e) => setTypes((p) => ({ ...p, [t.infoHash]: e.target.value as "movie" | "series" }))}
                        >
                          <option value="movie">Movie</option>
                          <option value="series">Series</option>
                        </select>
                        <span>{fmtMB(t.totalSize / 1024 / 1024)}</span>
                        <span>{partials > 0 ? `${ready}/${t.fileCount} ready · ${partials} partial` : `${ready}/${t.fileCount} present`}</span>
                        {treeSummary && <span className="tracker-trees">found: {treeSummary}</span>}
                        <span>{t.announce.length} tracker(s)</span>
                        {t.storedTracker && <span className="badge tracker-badge" title={STORED_HINT}>stored</span>}
                      </div>
                      {rows.length > 0 && (
                        <details className={`tracker-missing-details ${detailCls}`}>
                          <summary>
                            {summaryParts.length > 0 ? summaryParts.join(" · ") : `${presentRows} file(s) present`}
                          </summary>
                          <div className="tracker-file-flags">
                            <span className="ff-present">✓ present</span>
                            <span className="ff-missing">✗ missing</span>
                            {partials > 0 && <span className="ff-partial">◐ partial</span>}
                            {corruptRows > 0 && <span className="ff-corrupt">! wrong bytes</span>}
                          </div>
                          <ul>
                            {rows.map((r) => (
                              <li key={r.key} className={FLAG_CLASS[r.status]} title={r.source ? `${r.key}\n→ ${r.source}` : r.key}>
                                <span className="file-flag">{FLAG[r.status]}</span>
                                <span className="miss-path">{r.name}</span>
                                <span className="miss-size">
                                  <span className="ms-bytes">
                                    {r.status === "partial"
                                      ? `${fmtBytes(r.partialSize || 0)} / ${fmtBytes(r.size)}`
                                      : fmtBytes(r.size)}
                                  </span>
                                  {r.tree && <span className="ms-tree"> · {r.tree}</span>}
                                  {r.source && parentDir(r.source) && (
                                    <span className="ms-src">/{parentDir(r.source)}</span>
                                  )}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!loading && scan && tab === "orphans" && (
            <div className="tracker-section">
              <div className="tracker-section-title">
                One-time catch-all: download files with no torrent and no saved tracker. A plain video can go
                straight into /Processed; a packed release (RAR set or Blu-ray disc) has to be unpacked in a
                workspace first, which is what <strong>To workspace</strong> is for.
              </div>
              {orphans.length === 0 && <div className="tor-empty">No orphaned download files.</div>}
              {orphans.length > 0 && (
                <>
                  <label className="orphan-select-all">
                    <input
                      type="checkbox"
                      checked={orphans.every((o) => orphanPicks.has(o.path))}
                      ref={(el) => {
                        if (el) el.indeterminate = orphanPicks.size > 0 && !orphans.every((o) => orphanPicks.has(o.path));
                      }}
                      onChange={toggleAllOrphans}
                    />
                    <span>
                      {orphans.every((o) => orphanPicks.has(o.path)) ? "Deselect all" : "Select all"} ({orphanPicks.size}/
                      {orphans.length} selected)
                    </span>
                  </label>
                  <div className="tracker-list">
                    {orphans.map((o) => {
                      const delBusy = busy.has(`del-${o.path}`);
                      const wsBusy = busy.has(`ws-${o.path}`);
                      const content = o.content;
                      const packed = content === "archive" || content === "disc";
                      return (
                        <div
                          className={`tracker-item tracker-orphan ${delBusy || wsBusy ? "tracker-item-busy" : ""}`}
                          key={o.path}
                        >
                          <input type="checkbox" checked={orphanPicks.has(o.path)} onChange={() => toggleOrphan(o.path)} />
                          <div className="tracker-orphan-info">
                            <div className="tracker-name" title={o.path}>
                              {o.name}
                              {o.isDir && " /"}
                            </div>
                            <div className="tracker-item-sub">
                              <span>{o.type}</span>
                              <span>{fmtMB(o.sizeMb)}</span>
                              {content && (
                                <span className={`badge tracker-badge${packed ? " tracker-badge-warn" : ""}`} title={CONTENT_HINT[content]}>
                                  {CONTENT_LABEL[content]}
                                </span>
                              )}
                              {o.existsInProcessed && <span className="badge tracker-badge">already in processed</span>}
                              {o.matchedRequest && (
                                <span className="tracker-linked">
                                  → request #{o.matchedRequest.id} {o.matchedRequest.title}
                                </span>
                              )}
                            </div>
                            {orphanErrors[o.path] && <div className="tor-error tracker-orphan-error">{orphanErrors[o.path]}</div>}
                          </div>
                          {/* Offered whenever there is something to process, even
                              with no matched request: the server re-resolves the
                              owner and its refusal ("link this release to a
                              request first") is the actionable next step. Hiding
                              the button dead-ended exactly the packed releases
                              this action exists for. */}
                          {content && content !== "none" && (
                            <button
                              className="btn btn-small btn-secondary"
                              disabled={globalBusy || delBusy || wsBusy}
                              title={
                                packed
                                  ? "Hardlink this packed release into a workspace with the unpacking script attached, so it can become one playable file. Nothing in /download is modified."
                                  : "Hardlink this into a workspace to process it (inputs/ → output/) without touching /download."
                              }
                              onClick={() => orphanToWorkspaceRow(o)}
                            >
                              {wsBusy ? "…" : "To workspace"}
                            </button>
                          )}
                          {o.existsInProcessed && o.matchedRequest && (
                            <button
                              className="btn btn-small btn-danger"
                              disabled={globalBusy || delBusy}
                              title="This file's content is already hardlinked into /Processed — deleting removes only this leftover download copy. Saved-tracker restores match files by bytes, so the content is still found next time."
                              onClick={() => deleteOrphan(o)}
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        <div className="modal-actions">
          {tab === "orphans" && (
            <button
              className="btn btn-secondary"
              disabled={busy.size > 0 || orphanPicks.size === 0}
              title="Plain video files go straight into /Processed. A packed release (RAR set / Blu-ray disc) is refused here — use To workspace, which unpacks it into a playable file first."
              onClick={moveSelectedOrphans}
            >
              Move selected ({orphanPicks.size}) to Processed
            </button>
          )}
          <button className="btn btn-secondary" onClick={() => load()}>Re-scan</button>
          <button className="btn btn-primary" onClick={onClose}>Done</button>
        </div>
      </div>
      {wsTarget && (
        <div onClick={(e) => e.stopPropagation()}>
          <WorkspaceManagerModal
            open
            requestId={wsTarget.requestId}
            workspaceIndex={wsTarget.index}
            onClose={() => {
              setWsTarget(null);
              load(true);
            }}
            onRefresh={() => load(true)}
          />
        </div>
      )}
    </div>
  );
}
