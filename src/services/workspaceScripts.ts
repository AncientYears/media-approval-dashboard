import { execFile, spawn } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";

const execFileAsync = promisify(execFile);

/**
 * Workspace scripts are named, built-in post-move steps a user can attach to a
 * workspace when it is created (and edit later). They operate ONLY on the
 * workspace (inputs/ -> output/) — never on /download, which qBittorrent seeds
 * from forever, and never as a TorrentPanel button, because a torrent panel is
 * not a workspace. The same set is exposed to the frontend via
 * GET /api/requests/workspace-scripts so the dropdown is not duplicated here
 * and in the UI.
 */
export interface WorkspaceScriptDef {
  id: string;
  label: string;
  description: string;
}

export const WORKSPACE_SCRIPTS: WorkspaceScriptDef[] = [
  {
    id: "extract-archives",
    label: "Extract archives",
    description:
      "Unpack split-RAR / 7z / zip archives from inputs/ into output/ (requires 7z/p7zip or unrar).",
  },
  {
    id: "remux-bluray",
    label: "Remux Blu-ray disc",
    description:
      "Remux a Blu-ray disc folder (BDMV/STREAM) from inputs/ into one playable MKV in output/ (requires mkvmerge; ffmpeg is the fallback).",
  },
];

export interface ScriptRunResult {
  id: string;
  label: string;
  success: boolean;
  message: string;
  /** Archive script: the first volumes it fed to the extractor. */
  extracted?: string[];
  /** Blu-ray script: the MKV names it wrote into output/. */
  created?: string[];
  errors?: string[];
}

/**
 * A progress line a script reports while it works. A 40 GB extraction or disc
 * remux runs for minutes, and `execFile` reports nothing until it exits, so the
 * UI could only ever show a spinner. These are the TOOL's own lines — 7z,
 * unrar and mkvmerge all print a percentage as they go — never an estimate of
 * ours, so a bar that moves is a bar that is telling the truth.
 */
export interface ScriptProgress {
  scriptId: string;
  label: string;
  /** What is happening right now, in the tool's own words where possible. */
  message: string;
  /** 0–100, only when the tool itself printed one. */
  percent?: number;
  /** Which artifact of a multi-artifact script this is (1-based), with `total`
   *  — so a bar can show overall progress instead of resetting per archive. */
  index?: number;
  total?: number;
  /** Which part of the script emitted it. */
  stage: "scan" | "extract" | "remux" | "done";
}
export type ScriptProgressSink = (p: ScriptProgress) => void;

/** The percentage a tool printed (`45%`, `Progress: 45%`, ` 45 %`), if any. */
function percentIn(line: string): number | undefined {
  const m = line.match(/(?:^|\s)(\d{1,3})\s?%/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

/** Kept from the tail of each stream: only the last two lines are used to
 *  explain a failure, and a large extraction prints a line per file. */
const OUTPUT_TAIL_CAP = 128 * 1024;

/**
 * Spawn a CLI tool and forward its output line by line while keeping a capped
 * tail for error classification. `execFile` buffers everything until exit, which
 * is exactly why a minutes-long extraction had no progress to show.
 *
 * Both streams are read: 7z writes progress to stdout, unrar to stdout, and
 * mkvmerge to stderr. Progress is redrawn with `\r` (and 7z pads with
 * backspaces), so the split is on either, and backspaces are stripped — without
 * that a "line" arrives as `\b\b\b 45%` many times over.
 */
function runCommand(
  cmd: string,
  args: string[],
  onLine?: (line: string) => void,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const take = (chunk: Buffer, into: "out" | "err") => {
      const text = chunk.toString();
      if (into === "out") stdout = (stdout + text).slice(-OUTPUT_TAIL_CAP);
      else stderr = (stderr + text).slice(-OUTPUT_TAIL_CAP);
      if (!onLine) return;
      for (const raw of text.split(/[\r\n]+/)) {
        const line = raw.replace(/[\b]/g, "").trim();
        if (line) onLine(line);
      }
    };
    child.stdout?.on("data", (c: Buffer) => take(c, "out"));
    child.stderr?.on("data", (c: Buffer) => take(c, "err"));
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) return resolve({ stdout, stderr });
      const err: any = new Error(`${cmd} exited with code ${code}`);
      err.stdout = stdout;
      err.stderr = stderr;
      err.code = code;
      reject(err);
    });
  });
}

async function commandExists(cmd: string): Promise<boolean> {
  try {
    await execFileAsync("which", [cmd]);
    return true;
  } catch {
    return false;
  }
}

async function findExtractor(): Promise<{ tool: string; kind: "7z" | "unrar" } | null> {
  // 7z is preferred: it handles rar, 7z and zip in one tool.
  for (const tool of ["7z", "7za", "7zr"]) {
    if (await commandExists(tool)) return { tool, kind: "7z" };
  }
  for (const tool of ["unrar", "unrar-free"]) {
    if (await commandExists(tool)) return { tool, kind: "unrar" };
  }
  return null;
}

/**
 * A first volume is what an extractor is fed — never the continuations. The
 * shapes: old scene `.rar` + `.r00`/`.r01`…; the multi-volume `.partN.rar`
 * (part 1/part 01); 7z splits `.7z.001`; a plain `.7z`/`.zip`; and the generic
 * numbered split `.001`. `.r00` and higher `.partN.rar` are continuations and
 * are deliberately rejected, or the extractor would run N times over one set.
 */
export function isFirstArchivePart(name: string): boolean {
  const lower = name.toLowerCase();
  if (/\.part0*1\.rar$/.test(lower)) return true;
  if (/\.rar$/.test(lower) && !/\.part\d+\.rar$/.test(lower)) return true;
  if (/\.7z\.001$/.test(lower)) return true;
  if (/\.7z$/.test(lower)) return true;
  if (/\.zip$/.test(lower)) return true;
  if (/\.001$/.test(lower) && !/\.7z\.001$/.test(lower)) return true;
  return false;
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

/**
 * Scene archives usually wrap their contents in one top-level folder. The
 * processed panel only reads video files DIRECTLY inside the season dir, so a
 * lone wrapper folder would hide the extracted file after Complete & Import.
 * Collapse exactly one wrapper directory; anything else (several folders, or
 * files already at the root) is left untouched rather than merged and risked.
 */
function collapseSingleWrapper(outputDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(outputDir, { withFileTypes: true });
  } catch {
    return;
  }
  const visible = entries.filter((e) => !e.name.startsWith("."));
  if (visible.length !== 1 || !visible[0].isDirectory()) return;
  const wrapper = path.join(outputDir, visible[0].name);
  for (const child of fs.readdirSync(wrapper)) {
    fs.renameSync(path.join(wrapper, child), path.join(outputDir, child));
  }
  try {
    fs.rmdirSync(wrapper);
  } catch {}
}

/**
 * A Blu-ray "disc" is the folder that CONTAINS BDMV/STREAM — a release folder
 * usually wraps it, so it is rarely the workspace root itself. BDMV and
 * CERTIFICATE are never descended into, and the search stops five levels down
 * so a large download tree cannot stall the script.
 */
function findDiscRoots(dir: string, depth = 0): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  if (entries.some((e) => e.isDirectory() && e.name === "BDMV")) {
    if (fs.existsSync(path.join(dir, "BDMV", "STREAM"))) return [dir];
  }
  if (depth >= 5) return [];
  const roots: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || entry.name === "BDMV" || entry.name === "CERTIFICATE") continue;
    roots.push(...findDiscRoots(path.join(dir, entry.name), depth + 1));
  }
  return roots;
}

/** Name for the generated MKV: the disc's own folder, or the workspace's title
 *  when inputs/ IS the disc (that folder is `{requestId}-{sanitized title}`). */
function discLabel(discRoot: string, wsPath: string): string {
  const inputs = path.resolve(path.join(wsPath, "inputs"));
  const root = path.resolve(discRoot);
  if (root === inputs) return path.basename(path.resolve(wsPath)).replace(/^\d+-/, "") || "disc";
  return path.basename(root) || "disc";
}

/**
 * The main feature is the LONGEST playlist, and going through the playlist is
 * the only way to keep chapters and to assemble a seamless-branching feature
 * from its several streams (STREAM/*.m2ts alone cannot). `mkvmerge -J` reports
 * the summed duration of the playlist's play items — exactly the comparison
 * wanted — and an unreadable playlist is skipped rather than fatal.
 */
async function pickMainPlaylist(
  discRoot: string,
  onEach?: (done: number, total: number, name: string) => void,
): Promise<string | null> {
  const dir = path.join(discRoot, "BDMV", "PLAYLIST");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /\.mpls$/i.test(n));
  } catch {
    return null;
  }
  let best: { file: string; duration: number } | null = null;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const file = path.join(dir, name);
    // A retail disc can hold 100+ playlists and each read is a process spawn on
    // a spinning disc, so this phase is long enough to be worth reporting.
    onEach?.(i + 1, names.length, name);
    try {
      const { stdout } = await execFileAsync("mkvmerge", ["-J", file], { maxBuffer: 32 * 1024 * 1024 });
      const info = JSON.parse(stdout);
      if (!info?.container?.recognized) continue;
      const duration = Number(info?.container?.properties?.duration ?? 0);
      if (duration > 0 && (!best || duration > best.duration)) best = { file, duration };
    } catch {
      // Skip: the largest .m2ts is still a usable fallback.
    }
  }
  return best?.file ?? null;
}

function largestStream(discRoot: string): string | null {
  const dir = path.join(discRoot, "BDMV", "STREAM");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /\.m2ts$/i.test(n));
  } catch {
    return null;
  }
  let best: { file: string; size: number } | null = null;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const size = fs.statSync(file).size;
      if (!best || size > best.size) best = { file, size };
    } catch {}
  }
  return best?.file ?? null;
}

async function runRemuxBluray(wsPath: string, onProgress?: ScriptProgressSink): Promise<ScriptRunResult> {
  const def = WORKSPACE_SCRIPTS.find((s) => s.id === "remux-bluray")!;
  const inputsDir = path.join(wsPath, "inputs");
  const outputDir = path.join(wsPath, "output");
  fs.mkdirSync(outputDir, { recursive: true });
  const emit = (stage: ScriptProgress["stage"], message: string, percent?: number, index?: number, total?: number) =>
    onProgress?.({ scriptId: def.id, label: def.label, message, percent, index, total, stage });

  emit("scan", "Looking for a Blu-ray disc in inputs/…");
  const discs = findDiscRoots(inputsDir);
  if (discs.length === 0) {
    return {
      id: def.id,
      label: def.label,
      success: false,
      message: "No Blu-ray disc found in inputs/ (expected a folder containing BDMV/STREAM)",
    };
  }
  emit("scan", `Found ${discs.length} disc${discs.length !== 1 ? "s" : ""}`, 0);

  const hasMkvmerge = await commandExists("mkvmerge");
  const hasFfmpeg = await commandExists("ffmpeg");
  if (!hasMkvmerge && !hasFfmpeg) {
    return {
      id: def.id,
      label: def.label,
      success: false,
      message: "No remux tool found — install mkvtoolnix (mkvmerge) or ffmpeg on the server",
    };
  }

  const created: string[] = [];
  const errors: string[] = [];
  for (let i = 0; i < discs.length; i++) {
    const disc = discs[i];
    const label = discLabel(disc, wsPath);
    let dest = path.join(outputDir, `${label}.mkv`);
    for (let n = 2; fs.existsSync(dest); n++) dest = path.join(outputDir, `${label} (${n}).mkv`);
    try {
      emit("remux", `${i + 1}/${discs.length} · reading playlists of ${label}…`, 0, i + 1, discs.length);
      if (hasMkvmerge) {
        const source = (await pickMainPlaylist(disc, (done, total, name) =>
          emit("scan", `${i + 1}/${discs.length} · reading playlist ${done}/${total} (${name})…`, undefined, i + 1, discs.length),
        )) ?? largestStream(disc);
        if (!source) throw new Error("no PLAYLIST/.mpls or STREAM/.m2ts found");
        const sourceName = path.basename(source);
        emit("remux", `${i + 1}/${discs.length} · remuxing ${sourceName} → ${path.basename(dest)}`, 0, i + 1, discs.length);
        // mkvmerge reports `Progress: 45%` on stderr as it copies.
        await runCommand("mkvmerge", ["-o", dest, "--title", label, source], (line) => {
          const pct = percentIn(line);
          if (pct !== undefined) {
            emit("remux", `${i + 1}/${discs.length} · ${sourceName} → ${path.basename(dest)}`, pct, i + 1, discs.length);
          }
        });
      } else {
        const source = largestStream(disc);
        if (!source) throw new Error("no STREAM/.m2ts found");
        emit("remux", `${i + 1}/${discs.length} · remuxing ${path.basename(source)} with ffmpeg…`, 0, i + 1, discs.length);
        await runCommand(
          "ffmpeg",
          ["-i", source, "-map", "0", "-c", "copy", "-map_chapters", "-1", "-y", dest],
          (line) => {
            // ffmpeg prints `time=00:12:34.56`; nothing reports a percentage.
            const t = line.match(/time=(\d+:\d+:\d+\.\d+)/);
            if (t) emit("remux", `${i + 1}/${discs.length} · ffmpeg at ${t[1].split(".")[0]}`, undefined, i + 1, discs.length);
          },
        );
      }
      if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) throw new Error("remux produced no output");
      created.push(path.basename(dest));
      emit("remux", `${i + 1}/${discs.length} · wrote ${path.basename(dest)}`, 100, i + 1, discs.length);
    } catch (err: any) {
      const raw = `${err?.stderr || ""}\n${err?.stdout || ""}\n${err?.message || err}`.trim();
      const lc = raw.toLowerCase();
      let reason = raw.split(/\r?\n/).filter(Boolean).slice(-2).join(" ").slice(0, 300) || "remux failed";
      if (lc.includes("aacs") || lc.includes("bd+") || lc.includes("encrypt")) {
        reason = "encrypted Blu-ray (AACS/BD+) — decrypt it first (e.g. MakeMKV)";
      }
      errors.push(`${label}: ${reason}`);
      try {
        if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
      } catch {}
    }
  }

  if (created.length === 0) {
    return { id: def.id, label: def.label, success: false, message: "No disc could be remuxed", errors };
  }
  const failed = errors.length > 0 ? ` (${errors.length} failed)` : "";
  return {
    id: def.id,
    label: def.label,
    success: true,
    message: `Remuxed ${created.length} disc${created.length !== 1 ? "s" : ""} into output/${failed}`,
    created,
    errors: errors.length > 0 ? errors : undefined,
  };
}

async function runExtractArchives(wsPath: string, onProgress?: ScriptProgressSink): Promise<ScriptRunResult> {
  const def = WORKSPACE_SCRIPTS.find((s) => s.id === "extract-archives")!;
  const inputsDir = path.join(wsPath, "inputs");
  const outputDir = path.join(wsPath, "output");
  fs.mkdirSync(outputDir, { recursive: true });
  const emit = (stage: ScriptProgress["stage"], message: string, percent?: number, index?: number, total?: number) =>
    onProgress?.({ scriptId: def.id, label: def.label, message, percent, index, total, stage });

  emit("scan", "Looking for archive volumes in inputs/…");
  const files = listFilesRecursive(inputsDir);
  const firstParts = files.filter((f) => isFirstArchivePart(path.basename(f)));
  if (firstParts.length === 0) {
    return { id: def.id, label: def.label, success: false, message: "No archive files found in inputs/" };
  }

  const extractor = await findExtractor();
  if (!extractor) {
    return {
      id: def.id,
      label: def.label,
      success: false,
      message: "No extraction tool found — install 7z/p7zip or unrar on the server",
    };
  }
  emit("scan", `${firstParts.length} archive set${firstParts.length !== 1 ? "s" : ""} to extract with ${extractor.tool}`, 0);

  const extracted: string[] = [];
  const errors: string[] = [];
  for (let i = 0; i < firstParts.length; i++) {
    const part = firstParts[i];
    const base = path.basename(part);
    const label = `${i + 1}/${firstParts.length} · ${base}`;
    emit("extract", `${label} — extracting…`, 0, i + 1, firstParts.length);
    // Both tools print their own percentage as they unpack; that is the only
    // honest measure of progress a 40 GB set can offer.
    const onLine = (line: string) => {
      const pct = percentIn(line);
      if (pct !== undefined) emit("extract", `${label} — extracting…`, pct, i + 1, firstParts.length);
    };
    try {
      if (extractor.kind === "7z") {
        // -bsp1 keeps the progress stream on stdout when it is not a terminal.
        await runCommand(extractor.tool, ["x", "-y", "-bsp1", `-o${outputDir}`, part], onLine);
      } else {
        // unrar x writes into the given directory (trailing separator required).
        await runCommand(extractor.tool, ["x", "-o+", part, outputDir + path.sep], onLine);
      }
      extracted.push(base);
      emit("extract", `${label} — done`, 100, i + 1, firstParts.length);
    } catch (err: any) {
      const raw = `${err?.stderr || ""}\n${err?.stdout || ""}`.trim() || String(err?.message || err);
      const lc = raw.toLowerCase();
      let reason = "extraction failed";
      if (lc.includes("password") || lc.includes("encrypted") || lc.includes("wrong password")) {
        reason = "password-protected archive";
      } else if (lc.includes("cannot open") || lc.includes("volume") || lc.includes("missing") || lc.includes("unexpected end")) {
        reason = "missing or incomplete archive volume(s)";
      } else if (raw) {
        reason = raw.split("\n").slice(-3).join(" ").slice(0, 300);
      }
      errors.push(`${base}: ${reason}`);
      emit("extract", `${label} — FAILED: ${reason}`);
    }
  }

  if (extracted.length > 0) collapseSingleWrapper(outputDir);

  if (extracted.length === 0) {
    return { id: def.id, label: def.label, success: false, message: "All archives failed to extract", errors };
  }
  const parts = errors.length > 0 ? ` (${errors.length} failed)` : "";
  return {
    id: def.id,
    label: def.label,
    success: true,
    message: `Extracted ${extracted.length} archive${extracted.length !== 1 ? "s" : ""} into output/${parts}`,
    extracted,
    errors: errors.length > 0 ? errors : undefined,
  };
}

/** Run the named scripts against a workspace, in order, returning per-script
 *  results. `onProgress` receives the tools' own output lines so a long run can
 *  be watched instead of guessed at. */
export async function runWorkspaceScripts(
  scriptIds: string[],
  wsPath: string,
  onProgress?: ScriptProgressSink,
): Promise<ScriptRunResult[]> {
  const results: ScriptRunResult[] = [];
  for (let i = 0; i < scriptIds.length; i++) {
    const id = scriptIds[i];
    const def = WORKSPACE_SCRIPTS.find((s) => s.id === id);
    if (!def) {
      results.push({ id, label: id, success: false, message: "Unknown script" });
      continue;
    }
    if (id === "extract-archives") {
      results.push(await runExtractArchives(wsPath, onProgress));
    } else if (id === "remux-bluray") {
      results.push(await runRemuxBluray(wsPath, onProgress));
    } else {
      results.push({ id, label: def.label, success: false, message: "Script not implemented" });
    }
    const last = results[results.length - 1];
    // Only the FINAL script may report 100%: a run can stack extract + remux,
    // and claiming completion half-way would take the bar to the end and then
    // snap back when the next script starts.
    const isLast = i === scriptIds.length - 1;
    onProgress?.({
      scriptId: last.id,
      label: last.label,
      message: last.message,
      percent: last.success && isLast ? 100 : undefined,
      stage: "done",
    });
  }
  return results;
}
