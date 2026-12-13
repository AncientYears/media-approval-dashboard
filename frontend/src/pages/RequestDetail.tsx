import { useEffect, useState, Fragment } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { fetchReleases, approveRelease, fetchTorrentStatuses, moveToProcessed, moveToWorkspace, moveToLibrary, removeFromLibrary, pauseTorrent, resumeTorrent, destroyRelease, fetchMoveStatus, fetchRequestProcessed, deleteProcessedFile, processedToWorkspace, fetchWorkspaces, scanProcessedDir, associateProcessedFiles, setFranchiseLanguage, getEpisodeOrders, setFranchiseEpisodeOrder, fixMovieIdentity, retitleMovie, getIdentityCandidates, LANGUAGES } from "../api";
import { useToast } from "../components/Toast";
import TorrentPanel from "../components/TorrentPanel";
import WorkspacePickerModal from "../components/WorkspacePickerModal";
import WorkspaceManagerModal from "../components/WorkspaceManagerModal";
import ImportModal from "../components/ImportModal";
import FixNamesModal from "../components/FixNamesModal";

function formatSize(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb.toFixed(1)} MB`;
}

function getQualityScore(quality: string): number {
  const q = quality.toUpperCase();
  if (q.includes("REMUX-2160") || q.includes("REMUX2160")) return 10;
  if (q.includes("BR-DISK") || q.includes("BLURAY-2160")) return 9;
  if (q.includes("WEB-DL-2160") || q.includes("WEBDL-2160")) return 8;
  if (q.includes("WEBRIP-2160") || q.includes("WEBRIP2160")) return 7;
  if (q.includes("HDTV-2160")) return 6;
  if (q.includes("REMUX-1080") || q.includes("REMUX1080")) return 6;
  if (q.includes("BLURAY-1080")) return 5;
  if (q.includes("WEB-DL-1080") || q.includes("WEBDL-1080")) return 4;
  if (q.includes("WEBRIP-1080") || q.includes("WEBRIP1080")) return 3;
  if (q.includes("HDTV-1080")) return 2;
  if (q.includes("WEB-DL-720")) return 1;
  if (q.includes("2160")) return 7;
  if (q.includes("1080")) return 4;
  if (q.includes("720")) return 1;
  return 0;
}

type SortKey = "app_score" | "radarr_rank" | "size_mb" | "radarr_quality" | "seeders" | "indexer" | "language" | "radarr_custom_formats";
type SortDir = "asc" | "desc";
type FilterQuality = "ALL" | "2160p" | "1080p" | "720p" | "CAM/TS";
type ViewMode = "list" | "table";
type ScoreProfile = "balanced" | "max_quality" | "compact" | "remux_only";

const PROFILES: Record<ScoreProfile, { label: string; desc: string }> = {
  balanced: { label: "Balanced", desc: "Sweet spot size + quality + CF + rank" },
  max_quality: { label: "Max Quality", desc: "Favor bigger files, Remux, no size penalty" },
  compact: { label: "Compact", desc: "Favor smaller encodes under 15 GB" },
  remux_only: { label: "Remux Only", desc: "Only Remux / BR-DISK get high scores" },
};

function computeProfileScore(r: any, profile: ScoreProfile): number {
  const qs = getQualityScore(r.radarr_quality);
  const cf = r.radarr_custom_formats?.length || 0;
  const cfBonus = Math.min(5, cf);
  const rankBonus = r.radarr_rank === 1 ? 2 : r.radarr_rank <= 3 ? 1 : 0;

  switch (profile) {
    case "balanced": {
      const sizeBonus = r.size_mb >= 1000 && r.size_mb <= 15000 ? 3 : r.size_mb >= 500 && r.size_mb <= 25000 ? 2 : r.size_mb > 0 ? 1 : 0;
      return qs + cfBonus + sizeBonus + rankBonus;
    }
    case "max_quality": {
      // Remux/BR-DISK get full marks, size doesn't penalize
      const sizeBonus = r.size_mb > 20000 ? 3 : r.size_mb > 10000 ? 2 : r.size_mb > 0 ? 1 : 0;
      return qs + cfBonus + sizeBonus + rankBonus;
    }
    case "compact": {
      // Sweet spot 500MB-5GB gets max size points, larger = less points
      const sizeBonus = r.size_mb >= 500 && r.size_mb <= 5000 ? 3 : r.size_mb >= 200 && r.size_mb <= 10000 ? 2 : r.size_mb > 0 ? 1 : 0;
      // Penalize huge files
      const sizePenalty = r.size_mb > 25000 ? -2 : r.size_mb > 15000 ? -1 : 0;
      return Math.max(0, qs + cfBonus + sizeBonus + rankBonus + sizePenalty);
    }
    case "remux_only": {
      // Only Remux/BR-DISK get quality points, everything else capped low
      const isRemux = r.radarr_quality.toUpperCase().includes("REMUX") || r.radarr_quality.toUpperCase().includes("BR-DISK");
      const q = isRemux ? qs : Math.min(qs, 4);
      const sizeBonus = r.size_mb > 20000 ? 3 : r.size_mb > 10000 ? 2 : r.size_mb > 0 ? 1 : 0;
      return q + cfBonus + sizeBonus + rankBonus;
    }
  }
}

function parseAudioChannels(title: string): string {
  const m = title.match(/\b(\d\.\d)\b/);
  return m ? m[1] : "";
}

function parseAudioCodec(title: string): string[] {
  const t = title.replace(/[.\-]/g, " ").toUpperCase();
  const codecs: string[] = [];
  if (t.includes("TRUEHD ATMOS") || t.includes("TRUEHDATMOS")) codecs.push("TrueHD Atmos");
  else if (t.includes("TRUEHD")) codecs.push("TrueHD");
  if (t.includes("DTS X") || t.includes("DTS-X") || t.includes("DTSX")) codecs.push("DTS:X");
  else if (t.includes("DTS HD MA") || t.includes("DTS-HD MA") || t.includes("DTSHDMA")) codecs.push("DTS-HD MA");
  else if (t.includes("DTS HD") || t.includes("DTS-HD") || t.includes("DTSHD")) codecs.push("DTS-HD");
  else if (t.includes("DTS")) codecs.push("DTS");
  if (t.includes("ATMOS") && !codecs.some(c => c.includes("Atmos"))) codecs.push("Atmos");
  if (t.includes("DDP") || t.includes("EAC3") || t.includes("E-AC-3")) codecs.push("DD+");
  else if (t.includes("DD 5") || t.includes("AC3") || t.includes("AC-3")) codecs.push("DD");
  if (t.includes("AAC")) codecs.push("AAC");
  if (t.includes("FLAC")) codecs.push("FLAC");
  if (t.includes("LPCM") || t.includes("LPCM")) codecs.push("LPCM");
  if (t.includes("PCM")) codecs.push("PCM");
  return codecs;
}

function ScoreBar({ value, max, className }: { value: number; max: number; className?: string }) {
  return (
    <div className="ed-bar">
      <div className={`ed-fill ${className || ""}`} style={{ width: `${(value / max) * 100}%` }} />
    </div>
  );
}

function Breakdown({ r, profile }: { r: any; profile: ScoreProfile }) {
  const qs = getQualityScore(r.radarr_quality);
  const cf = r.radarr_custom_formats?.length || 0;
  const cfBonus = Math.min(5, cf);
  const rankBonus = r.radarr_rank === 1 ? 2 : r.radarr_rank <= 3 ? 1 : 0;

  let sizeBonus: number;
  let sizeNote = "";
  switch (profile) {
    case "balanced":
      sizeBonus = r.size_mb >= 1000 && r.size_mb <= 15000 ? 3 : r.size_mb >= 500 && r.size_mb <= 25000 ? 2 : r.size_mb > 0 ? 1 : 0;
      break;
    case "max_quality":
      sizeBonus = r.size_mb > 20000 ? 3 : r.size_mb > 10000 ? 2 : r.size_mb > 0 ? 1 : 0;
      sizeNote = "larger = better";
      break;
    case "compact":
      sizeBonus = r.size_mb >= 500 && r.size_mb <= 5000 ? 3 : r.size_mb >= 200 && r.size_mb <= 10000 ? 2 : r.size_mb > 0 ? 1 : 0;
      const penalty = r.size_mb > 25000 ? -2 : r.size_mb > 15000 ? -1 : 0;
      if (penalty < 0) sizeNote = `${penalty} penalty`;
      break;
    case "remux_only":
      sizeBonus = r.size_mb > 20000 ? 3 : r.size_mb > 10000 ? 2 : r.size_mb > 0 ? 1 : 0;
      break;
    default:
      sizeBonus = 0;
  }

  const isRemux = r.radarr_quality.toUpperCase().includes("REMUX") || r.radarr_quality.toUpperCase().includes("BR-DISK");
  const effectiveQs = profile === "remux_only" && !isRemux ? Math.min(qs, 4) : qs;

  const audioCodec = parseAudioCodec(r.title);
  const audioChannels = parseAudioChannels(r.title);

  return (
    <div className="expanded-detail">
      <div className="ed-grid">
        <div className="ed-item"><span>Quality</span><ScoreBar value={effectiveQs} max={10} /><span>{effectiveQs}/10</span><span className="ed-sub">{r.radarr_quality}{profile === "remux_only" && !isRemux ? " (capped)" : ""}</span></div>
        <div className="ed-item"><span>CF</span><ScoreBar value={cf} max={5} className="cf-fill" /><span>{cf}</span><span className="ed-sub">+{cfBonus}pts</span></div>
        <div className="ed-item"><span>Size</span><ScoreBar value={Math.max(0, sizeBonus)} max={3} className="size-fill" /><span>{formatSize(r.size_mb)}</span><span className="ed-sub">+{sizeBonus}pts{sizeNote ? ` (${sizeNote})` : ""}</span></div>
        <div className="ed-item"><span>Rank</span><ScoreBar value={rankBonus} max={2} className="rank-fill" /><span>#{r.radarr_rank}</span><span className="ed-sub">+{rankBonus}pts</span></div>
      </div>
      {(audioCodec.length > 0 || audioChannels || r.edition || r.protocol || r.seeders != null || r.release_group) && (
        <div className="cf-list stream-info">
          {audioCodec.map(c => <span key={c} className="format-tag">{c}</span>)}
          {audioChannels && <span className="format-tag">{audioChannels}</span>}
          {r.edition && <span className="format-tag">{r.edition}</span>}
          {r.protocol && <span className="format-tag">{r.protocol === "torrent" ? "Torrent" : "Usenet"}</span>}
          {r.seeders != null && <span className="format-tag tag-seeders">{r.seeders} Seeders</span>}
          {r.leechers != null && <span className="format-tag tag-leechers">{r.leechers} Leechers</span>}
          {r.release_group && <span className="format-tag">{r.release_group}</span>}
        </div>
      )}
      {cf > 0 && (
        <div className="cf-list">
          {r.radarr_custom_formats.map((f: string) => <span key={f} className="format-tag">{f}</span>)}
        </div>
      )}
    </div>
  );
}

/** A definite problem with this movie's identity, for the button's tooltip. Only
 *  flags what is unambiguously broken (a `:0` year from a failed slug lookup, or
 *  a key that does not parse) â€” a well-formed key built from a mangled title
 *  (`movie:hobbit:2012`) is just as wrong, but nothing local can tell, so the key
 *  is displayed verbatim instead of guessed at. */
function identityKeyIssue(libraryKey?: string | null): string | null {
  if (!libraryKey) return null;
  const m = libraryKey.match(/^movie:(.+):(\d*)$/);
  if (!m) return "this key is malformed";
  if (m[2] === "0" || m[2] === "") return "the `:0` year means the original slug lookup failed";
  return null;
}

export default function RequestDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { toast } = useToast();
  const [request, setRequest] = useState<any>(null);
  const [releases, setReleases] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [sortBy, setSortBy] = useState<SortKey>("app_score");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [filterQuality, setFilterQuality] = useState<FilterQuality>("ALL");
  // TMDB language for the canonical title â€” a movie carries the same per-library_key
  // preference a franchise does, it just had no control of its own.
  const [language, setLanguage] = useState<string>("");
  // Episode-order options for a native series request (the show's per-library_key
  // preference). Only loaded for series with a key â€” the endpoint 400s otherwise.
  const [orderGroups, setOrderGroups] = useState<any[]>([]);
  const [order, setOrder] = useState<string | null>(null);
  const [filterIndexer, setFilterIndexer] = useState("ALL");
  const [filterLanguage, setFilterLanguage] = useState("ALL");
  const [viewMode, setViewMode] = useState<ViewMode>("table");
  const [scoreProfile, setScoreProfile] = useState<ScoreProfile>("balanced");
  const [torrentStatuses, setTorrentStatuses] = useState<any[]>([]);
  const [approvedReleases, setApprovedReleases] = useState<any[]>([]);
  const [moveResults, setMoveResults] = useState<Record<number, any>>({});
  const [moving, setMoving] = useState<number | null>(null);
  const [removeConfirmId, setRemoveConfirmId] = useState<number | null>(null);
  const [approvingId, setApprovingId] = useState<number | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState("");
  const [preprocessingMap, setPreprocessingMap] = useState<Record<number, boolean>>({});
  const [processedFiles, setProcessedFiles] = useState<{ name: string; size: number; isDir: boolean; inLibrary: boolean; libraryPath: string }[]>([]);
  const [processedDir, setProcessedDir] = useState<string>("");
  // One entry per file in flight â€” a move to the library is slow, and a single
  // string meant clicking a second row cleared the first row's spinner while its
  // move was still running.
  const [movingProcessed, setMovingProcessed] = useState<Set<string>>(new Set());
  const [deletingProcessed, setDeletingProcessed] = useState<string | null>(null);
  const [removeLibConfirm, setRemoveLibConfirm] = useState<string | null>(null);
  const [procWorkspaces, setProcWorkspaces] = useState<any[]>([]);
  const [procWsPickerFile, setProcWsPickerFile] = useState<string | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [wsManagerIdx, setWsManagerIdx] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [scanFiles, setScanFiles] = useState<{ name: string; size: number; isDir: boolean }[]>([]);
  const [scanSelected, setScanSelected] = useState<Set<string>>(new Set());
  const [scanning, setScanning] = useState(false);
  const [fixNamesOpen, setFixNamesOpen] = useState(false);
  const [fixingIdentity, setFixingIdentity] = useState(false);
  const [retitlingId, setRetitlingId] = useState<number | null>(null);
  /** Set when fix-identity refuses to guess: the films a human could have meant. */
  const [identityPicker, setIdentityPicker] = useState<{ reason: string; candidates: any[] } | null>(null);
  const [identitySearch, setIdentitySearch] = useState("");
  const [searchingIdentity, setSearchingIdentity] = useState(false);

  const refreshMoveStatus = async () => {
    try {
      const moveStatus = await fetchMoveStatus(Number(id));
      if (moveStatus?.moves) {
        setMoveResults((prev) => {
          const next = { ...prev };
          for (const [relId, move] of Object.entries(moveStatus.moves)) {
            const rid = Number(relId);
            next[rid] = move;
          }
          return next;
        });
      }
    } catch {}
  };

  const loadData = async (initial = false) => {
    try {
      if (initial) setLoading(true);
      const data = await fetchReleases(Number(id));
      setRequest(data);
      setLanguage(data.language || "");
      if (data.type === "series" && data.library_key) {
        try {
          const od = await getEpisodeOrders(Number(id));
          setOrderGroups(od?.groups || []);
          setOrder(od?.current || null);
        } catch {
          // A failed listing just hides the selector â€” the order in force (if
          // any) keeps applying server-side.
          setOrderGroups([]);
          setOrder(null);
        }
      } else {
        setOrderGroups([]);
        setOrder(null);
      }
      setReleases(data.releases || []);
      setApprovedReleases(data.approved_releases || []);
      if (initial) setSearchTerm(data.title || "");
      setError(null);
        try {
          const moveStatus = await fetchMoveStatus(Number(id));
          if (moveStatus?.moves) {
            setMoveResults((prev) => {
              const next = { ...prev };
              for (const [relId, move] of Object.entries(moveStatus.moves)) {
                const rid = Number(relId);
                next[rid] = move;
              }
              return next;
            });
          }
        } catch {}
        try {
          const pData = await fetchRequestProcessed(Number(id));
          setProcessedFiles(pData.files || []);
          setProcessedDir(pData.processedDir || "");
          const wData = await fetchWorkspaces(Number(id));
          setProcWorkspaces(wData.workspaces || []);
        } catch {}
    } catch (err) {
      setError("Failed to load releases");
      console.error(err);
    } finally {
      if (initial) setLoading(false);
    }
  };

  const hasAnyTorrent = approvedReleases.some((r: any) => r.torrent_hash);

  const loadTorrentStatuses = async () => {
    if (!request || !hasAnyTorrent) {
      setTorrentStatuses([]);
      return;
    }
    try {
      const statuses = await fetchTorrentStatuses(Number(id));
      setTorrentStatuses(Array.isArray(statuses) ? statuses : []);
    } catch {
      setTorrentStatuses([]);
    }
  };

  useEffect(() => { loadData(true); }, [id]);
  useEffect(() => { loadTorrentStatuses(); }, [id, hasAnyTorrent]);

  // Poll torrent status while we have active torrents
  useEffect(() => {
    if (!hasAnyTorrent) return;
    const interval = setInterval(loadTorrentStatuses, 3000);
    return () => clearInterval(interval);
  }, [id, hasAnyTorrent]);

  const refreshProcessedAndWorkspaces = async () => {
    try {
      const pData = await fetchRequestProcessed(Number(id));
      setProcessedFiles(pData.files || []);
      setProcessedDir(pData.processedDir || "");
      const wData = await fetchWorkspaces(Number(id));
      setProcWorkspaces(wData.workspaces || []);
    } catch {}
  };

  // A workspace can also be managed from the navbar dropdown, which is mounted
  // outside the routes and owns no page state — so the page listens for its
  // "something changed" signal rather than the modal reaching into it.
  useEffect(() => {
    const onWorkspaceChanged = () => {
      refreshProcessedAndWorkspaces();
      refreshMoveStatus();
    };
    window.addEventListener("workspace-changed", onWorkspaceChanged);
    return () => window.removeEventListener("workspace-changed", onWorkspaceChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const handleLanguage = async (value: string) => {
    const prev = language;
    setLanguage(value);
    try {
      await setFranchiseLanguage(Number(id), value || null);
      setRequest((prevReq: any) => (prevReq ? { ...prevReq, language: value || null } : prevReq));
      toast(value ? `TMDB language: ${value}` : "Using default TMDB language", "success");
    } catch (e: any) {
      setLanguage(prev);
      toast(e?.response?.data?.error || "Could not set language", "error");
    }
  };

  const handleOrder = async (value: string) => {
    const prev = order;
    setOrder(value || null);
    try {
      await setFranchiseEpisodeOrder(Number(id), value || null);
      toast(value ? "Episode order changed" : "Using default aired order", "success");
    } catch (e: any) {
      setOrder(prev);
      toast(e?.response?.data?.error || "Could not set episode order", "error");
    }
  };

  const handleFixIdentity = async () => {
    setFixingIdentity(true);
    try {
      const res = await fixMovieIdentity(Number(id));
      if (res.fixed) {
        toast(`Identity fixed: ${res.old_key} â†’ ${res.new_key}`, "success");
        loadData();
      } else if (res.ambiguous) {
        // Several films match, or TMDB's best match contradicts a year this
        // request states. Binding the card to the wrong film is worse than
        // leaving it broken, so the server hands back the shortlist instead.
        setIdentityPicker({ reason: res.reason || "Several films match", candidates: res.candidates || [] });
      } else {
        toast(res.reason === "unresolved on TMDB" ? "Could not resolve movie on TMDB (server offline / no API key?)" : "Identity already canonical", "info");
      }
    } catch (e: any) {
      toast(e.response?.data?.error || e.message || "Fix identity failed", "error");
    } finally {
      setFixingIdentity(false);
    }
  };

  const handleOpenReattach = async (term?: string) => {
    setSearchingIdentity(true);
    try {
      const res = await getIdentityCandidates(Number(id), term);
      setIdentitySearch(term || "");
      setIdentityPicker({
        reason: `Current identity: ${res.current_key || "(none)"} â€” searched "${term || res.query || ""}"`,
        candidates: res.candidates || [],
      });
    } catch (e: any) {
      toast(e.response?.data?.error || e.message || "Could not load candidates", "error");
    } finally {
      setSearchingIdentity(false);
    }
  };

  const handleRetitle = async (tmdbId: number) => {
    setRetitlingId(tmdbId);
    try {
      const res = await retitleMovie(Number(id), tmdbId);
      setIdentityPicker(null);
      toast(`Re-attached as ${res.new_key}`, "success");
      loadData();
    } catch (e: any) {
      toast(e.response?.data?.error || e.message || "Re-attach failed", "error");
    } finally {
      setRetitlingId(null);
    }
  };

  const handleApprove = async (releaseId: number) => {
    setApprovingId(releaseId);
    try {
      await approveRelease(Number(id), releaseId);
      toast("Release approved, grabbing...", "success");
      loadData();
      let attempts = 0;
      const pollHash = setInterval(async () => {
        attempts++;
        const data = await fetchReleases(Number(id));
        const hasHash = (data.approved_releases || []).some((r: any) => r.torrent_hash);
        if (hasHash || attempts >= 10) {
          clearInterval(pollHash);
          setRequest(data);
          setReleases(data.releases || []);
          setApprovedReleases(data.approved_releases || []);
        }
      }, 3000);
    } catch (err: any) {
      toast(err.response?.data?.error || err.message || "Approve failed", "error");
    } finally {
      setApprovingId(null);
    }
  };

  const handleSearchAgain = async () => {
    setSearching(true);
    setSearchProgress("Starting search...");
    setRequest((prev: any) => prev ? { ...prev, status: "SEARCHING" } : prev);
    try {
      const resp = await fetch(`/api/requests/${id}/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(searchTerm ? { searchTerm } : {}),
      });
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let searchDone = false;
      let eventType = "";

      while (!searchDone) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (line.startsWith("event: ")) {
            eventType = line.slice(7).trim();
          } else if (line.startsWith("data: ")) {
            const data = JSON.parse(line.slice(6));
            if (eventType === "progress") {
              setSearchProgress(data.message);
            } else if (eventType === "done") {
              setSearchProgress(`Done â€” ${data.releasesFound} release(s) found`);
              if (data.releasesFound > 0) toast(`Found ${data.releasesFound} release(s)`, "success");
              searchDone = true;
            } else if (eventType === "error") {
              setSearchProgress("");
              toast(data.error, "error");
              searchDone = true;
            }
          } else if (line.trim() === "") {
            eventType = "";
          }
        }
      }
    } catch {
      setSearchProgress("");
      toast("Search failed", "error");
    } finally {
      setSearching(false);
      loadData();
      setTimeout(() => setSearchProgress(""), 3000);
    }
  };

  const handleCopyPath = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
  };

  const handleMoveToLibrary = async (releaseId: number) => {
    setMoving(releaseId);
    try {
      const result = await moveToLibrary(Number(id));
      setMoveResults((prev) => ({ ...prev, [releaseId]: result }));
      if (!result.alreadyExists) loadData();
    } catch (err: any) {
      setMoveResults((prev) => ({ ...prev, [releaseId]: { error: err?.response?.data?.error || err.message } }));
    } finally {
      setMoving(null);
    }
  };

  const handleMove = async (releaseId: number, workspaceIndex?: number, wsConfig?: { name?: string; notes?: string; scripts?: string[] }) => {
    setMoving(releaseId);
    try {
      const isPreprocess = preprocessingMap[releaseId];
      const result = isPreprocess
        ? await moveToWorkspace(Number(id), releaseId, workspaceIndex, wsConfig)
        : await moveToProcessed(Number(id), releaseId);
      setMoveResults((prev) => ({ ...prev, [releaseId]: result }));
      loadData();
    } catch (err: any) {
      setMoveResults((prev) => ({ ...prev, [releaseId]: { error: err?.response?.data?.error || err.message } }));
    } finally {
      setMoving(null);
    }
  };

  const handleDestroyRelease = async (releaseId: number, deleteFiles: boolean) => {
    try {
      const result = await destroyRelease(Number(id), releaseId, deleteFiles);
      toast(`${result.title || "Torrent"} destroyed. Exported to /media/Torrents/Trackers/`, "success");
      loadData();
      refreshMoveStatus();
    } catch (err: any) {
      toast(`Destroy failed: ${err.message}`, "error");
    }
  };

  const handleRemoveFromLibrary = async (releaseId: number) => {
    if (removeConfirmId !== releaseId) {
      setRemoveConfirmId(releaseId);
      return;
    }
    try {
      await removeFromLibrary(Number(id));
      setRemoveConfirmId(null);
      setMoveResults((prev) => ({ ...prev, [releaseId]: null }));
      loadTorrentStatuses();
      refreshProcessedAndWorkspaces();
      toast("Removed from library", "success");
    } catch (err: any) {
      toast(err?.response?.data?.error || err.message, "error");
      setRemoveConfirmId(null);
    }
  };

  const handlePause = async (releaseId: number) => {
    await pauseTorrent(Number(id), releaseId);
    loadTorrentStatuses();
  };

  const handleResume = async (releaseId: number) => {
    await resumeTorrent(Number(id), releaseId);
    loadTorrentStatuses();
  };

  if (loading) return <div className="container"><p>Loading...</p></div>;
  if (error) return <div className="container error"><p>{error}</p></div>;
  if (!request) return <div className="container"><p>Not found</p></div>;

  const indexers = [...new Set(releases.map((r: any) => r.indexer))].sort();
  const allLangs = releases.flatMap((r: any) => r.language ? r.language.split(", ") : []).filter(Boolean);
  const languages = [...new Set(allLangs)].sort();

  const filtered = releases
    .filter((r: any) => {
      if (filterQuality === "ALL") return true;
      const q = (r.radarr_quality || "").toUpperCase();
      if (filterQuality === "2160p") return q.includes("2160") || q.includes("BR-DISK");
      if (filterQuality === "1080p") return q.includes("1080");
      if (filterQuality === "720p") return q.includes("720");
      if (filterQuality === "CAM/TS") return q.includes("CAM") || q.includes("TELESYNC") || q.includes("TELECINE") || q.includes("SCR");
      return true;
    })
    .filter((r: any) => filterIndexer === "ALL" || r.indexer === filterIndexer)
    .filter((r: any) => {
      if (filterLanguage === "ALL") return true;
      if (r.language && r.language.includes(filterLanguage)) return true;
      const titleUpper = r.title.toUpperCase();
      if (titleUpper.includes("MULTI")) return true;
      if (titleUpper.includes(filterLanguage.toUpperCase())) return true;
      return false;
    })
    .sort((a: any, b: any) => {
      const dir = sortDir === "asc" ? 1 : -1;
      switch (sortBy) {
        case "app_score": return (computeProfileScore(b, scoreProfile) - computeProfileScore(a, scoreProfile)) * dir;
        case "radarr_rank": return (a.radarr_rank - b.radarr_rank) * dir;
        case "size_mb": return (b.size_mb - a.size_mb) * dir;
        case "radarr_quality": return (getQualityScore(b.radarr_quality) - getQualityScore(a.radarr_quality)) * dir;
        case "seeders": return ((b.seeders ?? 0) - (a.seeders ?? 0)) * dir;
        case "indexer": return (a.indexer || "").localeCompare(b.indexer || "") * dir;
        case "language": return (a.language || "").localeCompare(b.language || "") * dir;
        case "radarr_custom_formats": return ((b.radarr_custom_formats?.length || 0) - (a.radarr_custom_formats?.length || 0)) * dir;
        default: return 0;
      }
    });

  const handleDeleteProcessedFile = async (fileName: string) => {
    setDeletingProcessed(fileName);
    try {
      await deleteProcessedFile(Number(id), fileName);
      await refreshProcessedAndWorkspaces();
      refreshMoveStatus();
    } catch (err) {
      console.error("Delete processed file failed:", err);
    }
    setDeletingProcessed(null);
  };

  const handleScanProcessed = async () => {
    setScanning(true);
    try {
      const data = await scanProcessedDir(Number(id));
      const currentNames = new Set(processedFiles.map((f) => f.name));
      const unlinked = (data.files || []).filter((f: any) => !currentNames.has(f.name));
      setScanFiles(unlinked);
      setScanSelected(new Set());
      setScanOpen(true);
    } catch {}
    setScanning(false);
  };

  const handleAssociateSelected = async () => {
    const names = [...scanSelected];
    if (names.length === 0) return;
    try {
      await associateProcessedFiles(Number(id), names);
      await refreshProcessedAndWorkspaces();
      setScanOpen(false);
    } catch (e: any) {
      // The backend refuses files whose name pins another film's IMDb id.
      toast(e?.response?.data?.error || "Could not link those files", "error");
    }
  };

  const openProcWsPicker = async (fileName: string) => {
    setProcWsPickerFile(fileName);
    try {
      const wData = await fetchWorkspaces(Number(id));
      setProcWorkspaces(wData.workspaces || []);
    } catch {}
  };

  const handleProcWsMove = async (config: { workspaceIndex?: number; name?: string; notes?: string; scripts?: string[] }) => {
    if (!procWsPickerFile) return;
    const file = procWsPickerFile;
    setMovingProcessed((prev) => new Set(prev).add(file));
    try {
      await processedToWorkspace(Number(id), file, config);
      await refreshProcessedAndWorkspaces();
      refreshMoveStatus();
    } catch {}
    setMovingProcessed((prev) => { const next = new Set(prev); next.delete(file); return next; });
    setProcWsPickerFile(null);
  };

  return (
    <div className="container">
      <WorkspacePickerModal
        open={!!procWsPickerFile}
        fileName={procWsPickerFile || undefined}
        workspaces={procWorkspaces}
        defaultName={procWsPickerFile?.replace(/\.[^.]+$/, "") || ""}
        onMove={handleProcWsMove}
        onCancel={() => setProcWsPickerFile(null)}
        busy={!!procWsPickerFile && movingProcessed.has(procWsPickerFile)}
      />

      {identityPicker && (
        <div className="modal-overlay" onClick={() => setIdentityPicker(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>Re-attach to the correct movie</span>
              <button className="modal-close" onClick={() => setIdentityPicker(null)}>&times;</button>
            </div>
            <div className="modal-body" style={{ maxHeight: 460, overflowY: "auto" }}>
              <p style={{ margin: "0 0 10px", fontSize: 12, color: "var(--text-muted)" }}>
                {identityPicker.reason}. Picking one rewrites this card's title and{" "}
                <code>library_key</code> to that film â€” and its files stop being offered to sibling films
                that merely share a title.
              </p>
              {/* TMDB indexes a film under its ORIGINAL name, so a localized card
                  title can be unsearchable no matter how we spell it. Searching by
                  the film's real name is the only way to reach it. */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleOpenReattach(identitySearch.trim() || undefined);
                }}
                style={{ display: "flex", gap: 6, marginBottom: 10 }}
              >
                <input
                  value={identitySearch}
                  onChange={(e) => setIdentitySearch(e.target.value)}
                  placeholder="Search TMDB by another nameâ€¦"
                  style={{
                    flex: 1,
                    padding: "6px 8px",
                    background: "var(--card-bg, #1e293b)",
                    border: "1px solid #334155",
                    borderRadius: 6,
                    color: "#e2e8f0",
                    fontSize: 13,
                  }}
                />
                <button
                  type="submit"
                  disabled={searchingIdentity || identitySearch.trim().length < 2}
                  style={{
                    padding: "6px 12px",
                    background: "#334155",
                    border: "1px solid #475569",
                    borderRadius: 6,
                    color: "#e2e8f0",
                    cursor: searchingIdentity ? "wait" : "pointer",
                    opacity: identitySearch.trim().length < 2 ? 0.5 : 1,
                  }}
                >
                  {searchingIdentity ? "Searchingâ€¦" : "Search"}
                </button>
              </form>
              {identityPicker.candidates.length === 0 ? (
                <div style={{ padding: 16, color: "var(--text-muted)" }}>
                  No candidates found on TMDB. Try the film&apos;s original-language title above.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {identityPicker.candidates.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => handleRetitle(c.id)}
                      disabled={retitlingId !== null}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "8px 10px",
                        textAlign: "left",
                        background: "var(--card-bg, #1e293b)",
                        border: "1px solid #334155",
                        borderRadius: 6,
                        color: "#e2e8f0",
                        cursor: retitlingId !== null ? "wait" : "pointer",
                        opacity: retitlingId !== null && retitlingId !== c.id ? 0.5 : 1,
                      }}
                    >
                      {c.poster && (
                        <img
                          src={`https://image.tmdb.org/t/p/w92${c.poster}`}
                          alt=""
                          style={{ width: 46, height: 69, objectFit: "cover", borderRadius: 4, flexShrink: 0 }}
                        />
                      )}
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: "block", fontSize: 13 }}>{c.title}</span>
                        {c.overview && (
                          <span style={{ display: "block", fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {c.overview}
                          </span>
                        )}
                      </span>
                      <span style={{ fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>
                        {retitlingId === c.id ? "Re-attachingâ€¦" : c.year || "?"}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {scanOpen && (
        <div className="modal-overlay" onClick={() => setScanOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>Scan Processed Folder</span>
              <button className="modal-close" onClick={() => setScanOpen(false)}>&times;</button>
            </div>
            <div className="modal-body" style={{ maxHeight: 400, overflowY: "auto" }}>
              {scanFiles.length === 0 ? (
                <div style={{ padding: 16, color: "var(--text-muted)" }}>No files found in processed folder</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {scanFiles.map((f) => (
                    <label key={f.name} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", borderRadius: 6, background: scanSelected.has(f.name) ? "var(--accent-bg)" : "transparent", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={scanSelected.has(f.name)}
                        onChange={(e) => {
                          const next = new Set(scanSelected);
                          if (e.target.checked) next.add(f.name); else next.delete(f.name);
                          setScanSelected(next);
                        }}
                      />
                      <span style={{ flex: 1, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</span>
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{f.isDir ? "dir" : `${(f.size / 1048576).toFixed(1)} MB`}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setScanOpen(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={handleAssociateSelected} disabled={scanSelected.size === 0}>
                Link Selected ({scanSelected.size})
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="torrent-panel processed-panel">
        {/* Flex row: the label and buttons stay left, the language select is
            pushed to the far right like the franchise page's header. */}
        <div className="section-divider processed-divider">
          Processed
          <button className="btn btn-secondary btn-tiny" style={{ marginLeft: 8 }} onClick={handleScanProcessed} disabled={scanning}>
            {scanning ? "Scanning..." : "Scan Folder"}
          </button>
          {request.type !== "series" && (
            <button className="btn btn-secondary btn-tiny" style={{ marginLeft: 4 }} onClick={() => setFixNamesOpen(true)} title="Standardize filenames to the canonical naming template">
              Fix Names
            </button>
          )}
          {/* Beside Fix Names, since it only affects what Fix Names proposes.
              Arr-linked rows have no library_key and the endpoint rejects them,
              so it only shows where the pref is actually honoured. */}
          {request.library_key && (
            <>
              {/* The identity itself, verbatim. A movie's `library_key` is what
                  Fix Names, the folder veto and the canonical filename all key
                  off, so it is worth reading rather than hiding behind a button
                  that only appears when something is obviously broken â€” a key
                  built from a mangled title (`movie:hobbit:2012`) is just as
                  wrong while looking perfectly well-formed. */}
              <code
                title={
                  identityKeyIssue(request.library_key)
                    ? `library_key â€” the identity every match keys off. Note: ${identityKeyIssue(request.library_key)}.`
                    : "library_key â€” the identity every match keys off (Fix Names, folder veto, canonical filename)."
                }
                style={{
                  marginLeft: 8,
                  fontSize: 11,
                  padding: "2px 6px",
                  borderRadius: 4,
                  background: "#0f172a",
                  border: "1px solid #334155",
                  color: identityKeyIssue(request.library_key) ? "#fbbf24" : "#94a3b8",
                }}
              >
                {request.library_key}
              </code>
              {/* Always available, not gated: the repair is also how you correct
                  a key that looks fine but names the wrong film. Series repairs
                  live on the franchise page; this endpoint is the movie
                  counterpart and rejects anything else. */}
              <button
                className="btn btn-secondary btn-tiny"
                style={{ marginLeft: 6 }}
                title="Re-resolve this movie on TMDB and rewrite library_key to `movie:<slug>:<year>`, migrating requests, the TMDB cache and the language pref. If several films match, it asks which one instead of guessing."
                onClick={handleFixIdentity}
                disabled={fixingIdentity}
              >
                {fixingIdentity ? "Fixingâ€¦" : "Fix identity"}
              </button>
              <button
                className="btn btn-secondary btn-tiny"
                style={{ marginLeft: 4 }}
                title="Search TMDB for this movie and pick the right film by hand. Use this when the stored title is mangled even though the key looks fine (e.g. a card still titled 'Hobbit' after its key was repaired) â€” card matching reads the title, so only a retitle can fix it."
                onClick={() => handleOpenReattach()}
                disabled={fixingIdentity}
              >
                Re-attach
              </button>
              <select
                className="lang-select"
                value={language}
                onChange={(e) => handleLanguage(e.target.value)}
                title="TMDB language for the canonical title (per movie/franchise; default = TMDB_LANGUAGE or en-US). Applies to the next Fix Names preview."
                style={{ marginLeft: "auto", fontSize: 12, padding: "2px 6px", borderRadius: 4, border: "1px solid #334155", background: "#0f172a", color: "#e2e8f0" }}
              >
                <option value="">Default language</option>
                {LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
              {/* Series requests reach this page too (a single season's card),
                  and the order pick is per library_key â€” hiding it here meant a
                  show with multiple numbering orders could only be re-ordered
                  from the franchise page. Hidden when the show has no groups
                  (same rule as NativeFranchise) or for movies/arr rows. */}
              {request.type === "series" && orderGroups.length > 0 && (
                <select
                  className="lang-select"
                  value={order || ""}
                  onChange={(e) => handleOrder(e.target.value)}
                  title="Episode order (aired, production, DVDâ€¦) for this show â€” renumbers the episode grids under the picked order."
                  style={{ marginLeft: 8, fontSize: 12, padding: "2px 6px", borderRadius: 4, border: "1px solid #334155", background: "#0f172a", color: "#e2e8f0" }}
                >
                  <option value="">Aired order (default)</option>
                  {orderGroups.map((g: any) => <option key={g.id} value={g.id}>{g.name || g.id}</option>)}
                </select>
              )}
            </>
          )}
        </div>
        {processedFiles.length > 0 && (
          <>
            <div className="processed-header">
              <span className="rtag rtag-content-ok">Processed</span>
              <span className="rtag">{processedFiles.length} file{processedFiles.length !== 1 ? "s" : ""}</span>
            </div>
          {processedFiles.map((f) => {
            const wsForFile = procWorkspaces.find((ws: any) => {
              return ws.inputFiles?.some((inf: any) => inf.name === f.name);
            });
            return (
              <div key={f.name}>
                <div className="torrent-path-row">
                  <span className="path-label">Processed:</span>
                  <span className="torrent-path" title={`${processedDir}/${f.name}`} onClick={() => handleCopyPath(`${processedDir}/${f.name}`)}>
                    {f.name}
                  </span>
                  {f.size > 0 && <span className="rtag" style={{ fontSize: 10, padding: "2px 5px" }}>{formatSize(f.size / (1024 * 1024))}</span>}
                  {f.inLibrary && (
                    <button className={`btn btn-tiny ${removeLibConfirm === f.name ? "btn-danger" : "btn-library-ok"}`} title={`Remove ${f.name} from library`} onClick={async () => { if (removeLibConfirm === f.name) { try { await removeFromLibrary(Number(id), f.name); await refreshProcessedAndWorkspaces(); toast("Removed from library", "success"); } catch (err: any) { toast(err?.response?.data?.error || err.message || "Remove failed", "error"); } setRemoveLibConfirm(null); } else { setRemoveLibConfirm(f.name); } }}>
                      {removeLibConfirm === f.name ? "Remove?" : "In Library"}
                    </button>
                  )}
<div className="move-actions">
                      {!f.inLibrary && (
                        <button className="btn btn-primary btn-tiny" onClick={async () => { setMovingProcessed((prev) => new Set(prev).add(f.name)); try { await moveToLibrary(Number(id), f.name); await new Promise(r => setTimeout(r, 3000)); await refreshProcessedAndWorkspaces(); } catch {} setMovingProcessed((prev) => { const next = new Set(prev); next.delete(f.name); return next; }); }} disabled={movingProcessed.has(f.name)}>
                          {movingProcessed.has(f.name) ? "..." : "To Library"}
                        </button>
                      )}
                      {wsForFile ? (
                        <button className="btn btn-secondary btn-tiny" onClick={() => setWsManagerIdx(wsForFile.index)}>Manage</button>
                      ) : (
                        <button className="btn btn-workspace btn-tiny" onClick={() => openProcWsPicker(f.name)} disabled={movingProcessed.has(f.name)}>
                          To Workspace
                        </button>
                      )}
                      <button className="btn btn-danger btn-tiny" onClick={() => handleDeleteProcessedFile(f.name)} disabled={deletingProcessed === f.name}>
                        {deletingProcessed === f.name ? "..." : "Delete"}
                      </button>
                    </div>
                  </div>
                  {f.inLibrary && f.libraryPath && (
                    <div className="torrent-path-row" style={{ paddingLeft: 18 }}>
                      <span className="path-label">Library:</span>
                      <span className="torrent-path path-exists" title={f.libraryPath} onClick={() => handleCopyPath(f.libraryPath)}>
                        {f.libraryPath}
                      </span>
                    </div>
                  )}
                </div>
            );
          })}
          </>
        )}
      </div>

      {approvedReleases.length > 0 && (
        <div className="section-divider">Torrents</div>
      )}

      {approvedReleases.length > 0 && approvedReleases.map((ar: any) => {
        const ts = torrentStatuses.find((s: any) => s.release_id === ar.id);
        const mr = moveResults[ar.id];
        const isMoving = moving === ar.id;
        const isRemoveConfirm = removeConfirmId === ar.id;

        return (
          <TorrentPanel
            key={ar.id}
            approvedRelease={ar}
            torrentStatus={ts}
            moveResult={mr}
            requestId={Number(id)}
            requestTitle={request.title}
            isMoving={isMoving}
            isRemoveConfirm={isRemoveConfirm}
            preprocessing={!!preprocessingMap[ar.id]}
            onTogglePreprocessing={(checked) => setPreprocessingMap((prev) => ({ ...prev, [ar.id]: checked }))}
            onMove={handleMove}
            onMoveToLibrary={handleMoveToLibrary}
            onRemoveFromLibrary={handleRemoveFromLibrary}
            onPause={handlePause}
            onResume={handleResume}
            onCopyPath={handleCopyPath}
            onRefreshMoveStatus={refreshMoveStatus}
            onDestroy={handleDestroyRelease}
            onUnlinkProcessed={async (fileName: string) => {
              try {
                await deleteProcessedFile(Number(id), fileName);
                await refreshProcessedAndWorkspaces();
                refreshMoveStatus();
              } catch {}
            }}
          />
        );
      })}

      {request.status === "DISMISSED" && !hasAnyTorrent && (
        <div className="torrent-panel">
          <div className="torrent-meta"><span>Dismissed</span></div>
        </div>
      )}

      <div className="detail-topbar">
        <button className="btn btn-secondary btn-tiny" onClick={() => navigate((location.state as any)?.back || "/")}>Back</button>
        <div className="detail-title">
          <span className="detail-title-text">{request.title}</span>
          {request.type === "series" && request.season != null && (
            <span className={`rtag ${request.season === 0 ? "season-special" : ""}`}>{request.season === 0 ? "Special" : `S${String(request.season).padStart(2, "0")}`}</span>
          )}
        </div>
        <input
          className="search-term-input"
          type="text"
          placeholder="Search term..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleSearchAgain(); }}
        />
        <button className="btn btn-primary btn-tiny" onClick={handleSearchAgain} disabled={searching}>
          {searching ? <span className="spinner" /> : "Refresh"}
        </button>
        <button className="btn btn-workspace btn-tiny" onClick={() => setImportOpen(true)}>Import</button>
      </div>

      {searchProgress && (
        <div className="search-progress">
          <span className="spinner" />
          <span>{searchProgress}</span>
        </div>
      )}

      <div className="release-toolbar">
        <div className="toolbar-filters">
          <select value={scoreProfile} onChange={(e) => setScoreProfile(e.target.value as ScoreProfile)} title={PROFILES[scoreProfile].desc}>
            {Object.entries(PROFILES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <select value={filterQuality} onChange={(e) => setFilterQuality(e.target.value as FilterQuality)}>
            <option value="ALL">Quality</option>
            <option value="2160p">2160p</option>
            <option value="1080p">1080p</option>
            <option value="720p">720p</option>
            <option value="CAM/TS">CAM</option>
          </select>
          {languages.length > 1 && (
            <select value={filterLanguage} onChange={(e) => setFilterLanguage(e.target.value)}>
              <option value="ALL">Lang</option>
              {languages.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          )}
          {indexers.length > 1 && (
            <select value={filterIndexer} onChange={(e) => setFilterIndexer(e.target.value)}>
              <option value="ALL">Indexer</option>
              {indexers.map((idx) => <option key={idx} value={idx}>{idx}</option>)}
            </select>
          )}
        </div>
        <div className="toolbar-right">
          <span className="release-count">{filtered.length}/{releases.length}</span>
          <div className="view-toggle">
            <button className={`vt-btn ${viewMode === "table" ? "active" : ""}`} onClick={() => setViewMode("table")} title="Table">=</button>
            <button className={`vt-btn ${viewMode === "list" ? "active" : ""}`} onClick={() => setViewMode("list")} title="List">â‰¡</button>
          </div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state"><p>No matches</p></div>
      ) : viewMode === "table" ? (
        <div className="table-wrap">
          <table className="release-table">
            <thead>
              <tr>
                {([
                  { key: "radarr_rank" as SortKey, label: "#", cls: "th-rank" },
                  { key: null, label: "Title", cls: "" },
                  { key: "radarr_quality" as SortKey, label: "Q", cls: "" },
                  { key: "size_mb" as SortKey, label: "Size", cls: "" },
                  { key: "language" as SortKey, label: "Lang", cls: "" },
                  { key: "indexer" as SortKey, label: "Indexer", cls: "" },
                  { key: "seeders" as SortKey, label: "S/L", cls: "th-sl" },
                  { key: "radarr_custom_formats" as SortKey, label: "CF", cls: "" },
                  { key: "app_score" as SortKey, label: "Score", cls: "th-score" },
                  { key: null, label: "", cls: "th-act" },
                ]).map((col) => (
                  <th
                    key={col.label + col.cls}
                    className={`${col.cls} ${col.key ? "th-sortable" : ""} ${sortBy === col.key ? "th-active" : ""}`}
                    onClick={col.key ? () => {
                      if (sortBy === col.key) {
                        setSortDir((d) => d === "asc" ? "desc" : "asc");
                      } else {
                        setSortBy(col.key);
                        setSortDir(col.key === "radarr_rank" ? "asc" : "desc");
                      }
                    } : undefined}
                  >
                    {col.label}
                    {col.key && sortBy === col.key && <span className="sort-arrow">{sortDir === "asc" ? " â–²" : " â–¼"}</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map((r: any) => {
                const isExpanded = expandedIds.has(r.id);
                return (
                  <Fragment key={r.id}>
                    <tr className={isExpanded ? "row-expanded" : ""} onClick={() => { const next = new Set(expandedIds); if (next.has(r.id)) next.delete(r.id); else next.add(r.id); setExpandedIds(next); }}>
                      <td className="td-rank">{r.radarr_rank}</td>
                      <td className="td-title">
                        {r.info_url ? <a href={r.info_url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} title={r.title}>{r.title}</a> : <span title={r.title}>{r.title}</span>}
                      </td>
                      <td><span className="rtag">{r.radarr_quality}</span></td>
                      <td className="td-size">{formatSize(r.size_mb)}</td>
                      <td className="td-lang">{r.language ? r.language.split(", ").map((l: string) => <span key={l} className="rtag rtag-lang">{l}</span>) : "-"}</td>
                      <td className="td-indexer">{r.indexer}</td>
                      <td className="td-sl">{r.seeders != null ? <><span className="sl-seed">{r.seeders}</span>/<span className="sl-leech">{r.leechers ?? 0}</span></> : "-"}</td>
                      <td className="td-cf">{r.radarr_custom_formats?.length || 0}</td>
                      <td className="td-score">{computeProfileScore(r, scoreProfile)}/{scoreProfile === "compact" ? "17" : "20"}</td>
                      <td className="td-act" onClick={(e) => e.stopPropagation()}>
                        <button className="btn btn-primary btn-tiny" onClick={() => handleApprove(r.id)} disabled={approvingId !== null}>
                          {approvingId === r.id ? "Approving..." : "Approve"}
                        </button>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="expanded-row">
                        <td colSpan={10}>
                          <Breakdown r={r} profile={scoreProfile} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="releases-list">
          {filtered.map((r: any) => {
            const isExpanded = expandedIds.has(r.id);
            const cf = r.radarr_custom_formats?.length || 0;

            return (
              <div key={r.id} className={`release-card ${isExpanded ? "expanded" : ""}`}>
                <div className="release-row" onClick={() => { const next = new Set(expandedIds); if (next.has(r.id)) next.delete(r.id); else next.add(r.id); setExpandedIds(next); }}>
                  <div className="release-main">
                    <div className="release-rank">#{r.radarr_rank}</div>
                    <div className="release-info">
                      {r.info_url ? <a href={r.info_url} target="_blank" rel="noopener noreferrer" className="release-title" onClick={(e) => e.stopPropagation()} title={r.title}>{r.title}</a> : <span className="release-title" title={r.title}>{r.title}</span>}
                      <div className="release-tags">
                        <span className="rtag">{r.radarr_quality}</span>
                        <span className="rtag">{formatSize(r.size_mb)}</span>
                        {r.language && r.language.split(", ").map((l: string) => <span key={l} className="rtag rtag-lang">{l}</span>)}
                        <span className="rtag">{r.indexer}</span>
                        {cf > 0 && <span className="rtag rtag-cf">{cf}CF</span>}
                      </div>
                    </div>
                  </div>
                  <div className="release-right">
                    <div className="score-pill">
                      <span className="score-num">{computeProfileScore(r, scoreProfile)}</span>
                      <span className="score-of">/{scoreProfile === "compact" ? "17" : "20"}</span>
                    </div>
                    <button className="btn btn-primary btn-tiny" onClick={(e) => { e.stopPropagation(); handleApprove(r.id); }} disabled={approvingId !== null}>
                      {approvingId === r.id ? "Approving..." : "Approve"}
                    </button>
                  </div>
                </div>
                {isExpanded && <Breakdown r={r} profile={scoreProfile} />}
              </div>
            );
          })}
        </div>
      )}

      {wsManagerIdx !== null && (
        <WorkspaceManagerModal
          open={wsManagerIdx !== null}
          requestId={Number(id)}
          workspaceIndex={wsManagerIdx}
          onClose={() => setWsManagerIdx(null)}
          onRefresh={() => { refreshProcessedAndWorkspaces(); refreshMoveStatus(); }}
        />
      )}

      <ImportModal
        open={importOpen}
        requestId={Number(id)}
        onClose={() => setImportOpen(false)}
        onImported={() => { loadData(); }}
      />

      {fixNamesOpen && (
        <FixNamesModal
          requestId={Number(id)}
          title={request?.title || `Request #${id}`}
          onClose={() => setFixNamesOpen(false)}
          onApplied={() => { refreshProcessedAndWorkspaces(); refreshMoveStatus(); }}
        />
      )}
    </div>
  );
}
