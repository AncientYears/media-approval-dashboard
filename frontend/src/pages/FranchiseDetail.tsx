import { useEffect, useState, useCallback, useRef, Fragment } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { fetchFranchise, fetchReleases, fetchTorrentStatuses, fetchSeasonEpisodes, approveRelease, pauseTorrent, resumeTorrent, moveToProcessed, moveToWorkspace, moveToLibrary, removeFromLibrary, fetchMoveStatus, fetchRequestProcessed, deleteProcessedFile, processedToWorkspace, fetchWorkspaces, destroyRelease } from "../api";
import { useToast } from "../components/Toast";
import TorrentPanel from "../components/TorrentPanel";
import WorkspacePickerModal from "../components/WorkspacePickerModal";
import WorkspaceManagerModal from "../components/WorkspaceManagerModal";
import ImportModal from "../components/ImportModal";

const SEARCH_MODES = ["season", "episodes"] as const;
type SearchMode = typeof SEARCH_MODES[number];

function formatSize(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb.toFixed(1)} MB`;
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
  return codecs;
}

function parseAudioChannels(title: string): string {
  const m = title.match(/\b(\d\.\d)\b/);
  return m ? m[1] : "";
}

function ScoreBar({ value, max, className }: { value: number; max: number; className?: string }) {
  return (
    <div className="ed-bar">
      <div className={`ed-fill ${className || ""}`} style={{ width: `${(value / max) * 100}%` }} />
    </div>
  );
}

function Breakdown({ r }: { r: any }) {
  const qs = (() => {
    const q = (r.radarr_quality || "").toUpperCase();
    if (q.includes("REMUX-2160") || q.includes("REMUX2160")) return 10;
    if (q.includes("BLURAY-2160")) return 9;
    if (q.includes("WEB-DL-2160") || q.includes("WEBDL-2160")) return 8;
    if (q.includes("REMUX-1080") || q.includes("REMUX1080")) return 6;
    if (q.includes("BLURAY-1080")) return 5;
    if (q.includes("WEB-DL-1080") || q.includes("WEBDL-1080")) return 4;
    if (q.includes("1080")) return 4;
    if (q.includes("720")) return 1;
    return 0;
  })();
  const cf = r.radarr_custom_formats?.length || 0;
  const cfBonus = Math.min(5, cf);
  const sizeBonus = r.size_mb >= 1000 && r.size_mb <= 15000 ? 3 : r.size_mb >= 500 && r.size_mb <= 25000 ? 2 : r.size_mb > 0 ? 1 : 0;
  const rankBonus = r.radarr_rank === 1 ? 2 : r.radarr_rank <= 3 ? 1 : 0;

  const audioCodec = parseAudioCodec(r.title);
  const audioChannels = parseAudioChannels(r.title);

  return (
    <div className="expanded-detail">
      <div className="ed-grid">
        <div className="ed-item"><span>Quality</span><ScoreBar value={qs} max={10} /><span>{qs}/10</span><span className="ed-sub">{r.radarr_quality}</span></div>
        <div className="ed-item"><span>CF</span><ScoreBar value={cf} max={5} className="cf-fill" /><span>{cf}</span><span className="ed-sub">+{cfBonus}pts</span></div>
        <div className="ed-item"><span>Size</span><ScoreBar value={sizeBonus} max={3} className="size-fill" /><span>{formatSize(r.size_mb)}</span><span className="ed-sub">+{sizeBonus}pts</span></div>
        <div className="ed-item"><span>Rank</span><ScoreBar value={rankBonus} max={2} className="rank-fill" /><span>#{r.radarr_rank || "-"}</span><span className="ed-sub">+{rankBonus}pts</span></div>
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
      {cf > 0 && r.radarr_custom_formats && (
        <div className="cf-list">
          {r.radarr_custom_formats.map((f: string) => <span key={f} className="format-tag">{f}</span>)}
        </div>
      )}
    </div>
  );
}

export default function FranchiseDetail() {
  const { sonarrId } = useParams<{ sonarrId: string }>();
  const navigate = useNavigate();
  const [franchise, setFranchise] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<any>(null);
  const [initialSearch, setInitialSearch] = useState<{ term: string; mode: SearchMode } | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [expandedSeasons, setExpandedSeasons] = useState<Set<number>>(new Set());
  const [seasonEpisodes, setSeasonEpisodes] = useState<Record<number, any[]>>({});

  const loadFranchise = useCallback(async () => {
    if (!sonarrId) return;
    try {
      const data = await fetchFranchise(Number(sonarrId));
      setFranchise(data);
      setError(null);
    } catch {
      setError("Failed to load franchise");
    } finally {
      setLoading(false);
    }
  }, [sonarrId]);

  useEffect(() => {
    setLoading(true);
    setSelectedSeason(null);
    loadFranchise();
  }, [loadFranchise]);

  useEffect(() => {
    if (franchise && !searchTerm) {
      setSearchTerm(franchise.title || "");
    }
  }, [franchise, searchTerm]);

  const fireSearchAll = useCallback(async () => {
    if (!franchise?.sonarr_id) return;
    try {
      const resp = await fetch(`/api/requests/managed/${franchise.sonarr_id}/search-all`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: true, searchTerm: searchTerm.trim() || undefined }),
      });
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventType = "";
      while (true) {
        const { done: readerDone, value } = await reader.read();
        if (readerDone) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("event: ")) {
            eventType = line.slice(7).trim();
          } else if (line.startsWith("data: ")) {
            const data = JSON.parse(line.slice(6));
            if (eventType === "found" && data.season != null) {
              setFranchise((prev: any) => {
                if (!prev) return prev;
                const seasons = prev.seasons.map((s: any) => {
                  if (s.season === data.season) {
                    return {
                      ...s,
                      release_count: data.release_count ?? s.release_count,
                      total_size_mb: data.total_size_mb ?? s.total_size_mb,
                      status: data.status ?? s.status,
                    };
                  }
                  return s;
                });
                return {
                  ...prev,
                  seasons,
                  total_size_mb: seasons.reduce((sum: number, s: any) => sum + (s.total_size_mb || 0), 0),
                  total_releases: seasons.reduce((sum: number, s: any) => sum + (s.release_count || 0), 0),
                };
              });
            }
          } else if (line.trim() === "") {
            eventType = "";
          }
        }
      }
    } catch {}
  }, [franchise?.sonarr_id, searchTerm]);

  // Search is only triggered manually via "Search All Seasons" button

  if (loading) return <div className="container"><p>Loading...</p></div>;
  if (error) return <div className="container error"><p>{error}</p></div>;
  if (!franchise) return <div className="container"><p>Not found</p></div>;

  if (selectedSeason) {
    return (
      <SeasonDetail
        season={selectedSeason}
        franchise={franchise}
        initialSearch={initialSearch}
        onBack={() => { setSelectedSeason(null); setInitialSearch(null); }}
      />
    );
  }

  return (
    <div className="container">
      <button className="btn btn-secondary btn-tiny" onClick={() => navigate("/")} style={{ marginBottom: 12 }}>
        &larr; Dashboard
      </button>

      <h2>{franchise.title} <span className="type-suffix">- Series</span></h2>
      <p className="request-meta">
        {franchise.total_releases} release{franchise.total_releases !== 1 ? "s" : ""} · {formatSize(franchise.total_size_mb)}
      </p>

      <div className="detail-topbar" style={{ marginBottom: 12 }}>
        <input
          className="search-term-input"
          type="text"
          placeholder="Search term (e.g. 1080p, S01, Complete)..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && franchise.seasons.length > 0) {
              fireSearchAll();
              setInitialSearch({ term: searchTerm.trim() || franchise.title, mode: "season" });
              setSelectedSeason(franchise.seasons[0]);
            }
          }}
          style={{ flex: 1 }}
        />
        <button className="btn btn-primary btn-tiny" onClick={() => {
          fireSearchAll();
          if (franchise.seasons.length > 0) {
            setInitialSearch({ term: searchTerm.trim() || franchise.title, mode: "season" });
            setSelectedSeason(franchise.seasons[0]);
          }
        }}>
          Search All Seasons
        </button>
      </div>

      <div className="franchise-seasons-list">
        {franchise.seasons.map((season: any) => {
          const hasReleases = season.total_candidates > 0;
          const isSearching = season.status === "SEARCHING";
          const isExpanded = expandedSeasons.has(season.season);
          const epCount = season.episode_count || 0;
          const covered = new Set<number>(season.covered_episodes || []);
          const filledCount = covered.size;
          const missingCount = epCount > 0 ? epCount - filledCount : 0;
          const episodes = seasonEpisodes[season.season] || [];

          const toggleExpand = async () => {
            const next = new Set(expandedSeasons);
            if (isExpanded) {
              next.delete(season.season);
            } else {
              next.add(season.season);
              if (!seasonEpisodes[season.season]) {
                try {
                  const data = await fetchSeasonEpisodes(Number(sonarrId), season.season);
                  setSeasonEpisodes((prev) => ({ ...prev, [season.season]: data.episodes || [] }));
                } catch {}
              }
            }
            setExpandedSeasons(next);
          };

          return (
            <div key={season.season} className="franchise-season-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
              <div className="franchise-season-header" style={{ display: "flex", cursor: "pointer", alignItems: "center" }} onClick={toggleExpand}>
                <div className="fr-season-left">
                  <span className={`season-label ${season.season === 0 ? "season-special" : ""}`}>{season.season === 0 ? "Special" : `S${String(season.season).padStart(2, "0")}`}</span>
                  {isSearching ? (
                    <span className="rtag" style={{ fontSize: 10, padding: "2px 5px" }}>searching</span>
                  ) : filledCount > 0 ? (
                    <>
                      <span className="ep-badge ep-filled" style={{ fontSize: 9 }}>{filledCount}{epCount > 0 ? `/${epCount}` : ""}</span>
                      {missingCount > 0 && <span className="ep-badge ep-missed" style={{ fontSize: 9 }}>{missingCount} missing</span>}
                    </>
                  ) : epCount > 0 ? (
                    <span className={`season-status ${hasReleases ? "has-content" : "empty"}`}>
                      {season.total_candidates > 0 ? `${season.total_candidates} releases` : "no releases"}
                    </span>
                  ) : (
                    <span className={`season-status ${hasReleases ? "has-content" : "empty"}`}>
                      {season.total_candidates > 0 ? `${season.total_candidates} releases` : "no releases"}
                    </span>
                  )}
                </div>
                <div className="fr-season-right" style={{ gap: 6 }}>
                  {season.request_id != null && (
                    <button className="btn btn-secondary btn-tiny" onClick={(e) => {
                      e.stopPropagation();
                      setInitialSearch({ term: season.title, mode: "season" });
                      setSelectedSeason(season);
                    }}>
                      Search
                    </button>
                  )}
                  <button className="btn btn-primary btn-tiny" onClick={(e) => { e.stopPropagation(); setSelectedSeason(season); }}>
                    Open Season &rsaquo;
                  </button>
                  <span className="fr-arrow">{isExpanded ? "\u25BC" : "\u25B6"}</span>
                </div>
              </div>
              {isExpanded && (
                <div className="season-expanded-content">
                  {episodes.length > 0 ? (
                    <>
                      <div className="episode-list">
                        {episodes.map((ep: any) => (
                          <div key={ep.episodeNumber} className={`episode-row ${ep.covered ? "ep-covered" : "ep-missing-row"}`}>
                            <span className="ep-num">E{String(ep.episodeNumber).padStart(2, "0")}</span>
                            {ep.covered ? (
                              <>
                                <span className="ep-title">{ep.title}</span>
                                {ep.quality && <span className="rtag" style={{ fontSize: 9, padding: "1px 4px" }}>{ep.quality}</span>}
                                <span className="ep-badge ep-filled">FILLED</span>
                              </>
                            ) : (
                              <>
                                <span className="ep-title">{ep.title}</span>
                                <span className="ep-badge ep-missed">MISSING</span>
                                {season.request_id != null && (
                                  <button className="btn btn-secondary btn-tiny" style={{ fontSize: 9, padding: "1px 5px" }} onClick={(e) => {
                                    e.stopPropagation();
                                    const epCode = `S${String(season.season).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`;
                                    setInitialSearch({ term: `${epCode} ${ep.title}`, mode: "episodes" });
                                    setSelectedSeason(season);
                                  }}>Search</button>
                                )}
                              </>
                            )}
                          </div>
                        ))}
                      </div>
                      <div className="episode-actions">
                        {season.request_id != null && filledCount < epCount && (
                          <button className="btn btn-secondary btn-tiny" onClick={(e) => {
                            e.stopPropagation();
                            setInitialSearch({ term: "", mode: "season" });
                            setSelectedSeason(season);
                          }}>Search Season</button>
                        )}
                      </div>
                    </>
                  ) : epCount > 0 ? (
                    <div className="episode-grid">
                      {Array.from({ length: epCount }, (_, i) => (
                        <span key={i + 1} className={`ep-cell ${covered.has(i + 1) ? "ep-have" : "ep-missing"}`}>
                          {String(i + 1).padStart(2, "0")}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", padding: "4px 0" }}>No episode data available</div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SeasonDetail({ season, franchise, initialSearch, onBack }: {
  season: any;
  franchise: any;
  initialSearch?: { term: string; mode: SearchMode } | null;
  onBack: () => void;
}) {
  const { toast } = useToast();
  const [releases, setReleases] = useState<any[]>([]);
  const [approvedReleases, setApprovedReleases] = useState<any[]>([]);

  const [torrentStatuses, setTorrentStatuses] = useState<any[]>([]);
  const [searchTerm, setSearchTerm] = useState(initialSearch?.term || "");
  const [searching, setSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState("");
  const [approvingId, setApprovingId] = useState<number | null>(null);
  const [sortBy, setSortBy] = useState<"app_score" | "size_mb" | "seeders" | "quality" | "indexer" | "title">("app_score");
  const [sortAsc, setSortAsc] = useState(false);
  const [filterEpisode, setFilterEpisode] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [moveResults, setMoveResults] = useState<Record<number, any>>({});
  const [moving, setMoving] = useState<number | null>(null);
  const [removeConfirmId, setRemoveConfirmId] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<"table" | "list">("table");
  const [searchMode, setSearchMode] = useState<SearchMode>(initialSearch?.mode || "season");
  const [preprocessingMap, setPreprocessingMap] = useState<Record<number, boolean>>({});
  const [processedFiles, setProcessedFiles] = useState<{ name: string; size: number; isDir: boolean; inLibrary: boolean; libraryPath: string }[]>([]);
  const [processedDir, setProcessedDir] = useState<string>("");
  // One entry per file in flight — a single string meant clicking a second row
  // cleared the first row's spinner while its move was still running.
  const [movingProcessed, setMovingProcessed] = useState<Set<string>>(new Set());
  const [deletingProcessed, setDeletingProcessed] = useState<string | null>(null);
  const [removeLibConfirm, setRemoveLibConfirm] = useState<string | null>(null);
  const [procWorkspaces, setProcWorkspaces] = useState<any[]>([]);
  const [procWsPickerFile, setProcWsPickerFile] = useState<string | null>(null);
  const [wsManagerIdx, setWsManagerIdx] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  const refreshMoveStatus = useCallback(async () => {
    try {
      const moveStatus = await fetchMoveStatus(season.request_id);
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
  }, [season.request_id]);

  const loadData = useCallback(async () => {
    try {
      const data = await fetchReleases(season.request_id);
      setReleases(data.releases || []);
      setApprovedReleases(data.approved_releases || []);
      setSearchTerm((prev) => prev || data.title || "");
        try {
          const moveStatus = await fetchMoveStatus(season.request_id);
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
          const pData = await fetchRequestProcessed(season.request_id);
          setProcessedFiles(pData.files || []);
          setProcessedDir(pData.processedDir || "");
          const wData = await fetchWorkspaces(season.request_id);
          setProcWorkspaces(wData.workspaces || []);
        } catch {}
    } catch {
      // ignore
    }
  }, [season.request_id]);

  const hasAnyTorrent = approvedReleases.some((r: any) => r.torrent_hash);

  const loadTorrentStatuses = useCallback(async () => {
    if (!hasAnyTorrent) { setTorrentStatuses([]); return; }
    try {
      const ts = await fetchTorrentStatuses(season.request_id);
      setTorrentStatuses(Array.isArray(ts) ? ts : []);
    } catch {
      setTorrentStatuses([]);
    }
  }, [season.request_id, hasAnyTorrent]);

  useEffect(() => { loadData(); }, [loadData]);
  useEffect(() => { loadTorrentStatuses(); }, [loadTorrentStatuses]);

  const initialSearchDone = useRef(false);
  useEffect(() => {
    if (initialSearch?.term && !initialSearchDone.current) {
      initialSearchDone.current = true;
      handleSearch();
    }
  });

  useEffect(() => {
    if (!hasAnyTorrent) return;
    const interval = setInterval(loadTorrentStatuses, 3000);
    return () => clearInterval(interval);
  }, [hasAnyTorrent, loadTorrentStatuses]);

  const handleSearch = async () => {
    setSearching(true);
    setSearchProgress("Searching...");
    try {
      const resp = await fetch(`/api/requests/${season.request_id}/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ searchTerm: searchTerm.trim() || undefined }),
      });
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done: readerDone, value } = await reader.read();
        if (readerDone) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("data: ")) {
            const data = JSON.parse(line.slice(6));
            if (data.message) setSearchProgress(data.message);
          }
        }
      }
    } catch {
      setSearchProgress("Search failed");
    }
    setSearching(false);
    setTimeout(() => setSearchProgress(""), 2000);
    await loadData();
  };

  const handleApprove = async (releaseId: number) => {
    setApprovingId(releaseId);
    try {
      await approveRelease(season.request_id, releaseId);
      let attempts = 0;
      const poll = setInterval(async () => {
        attempts++;
        const data = await fetchReleases(season.request_id);
        setReleases(data.releases || []);
        setApprovedReleases(data.approved_releases || []);
        if (attempts >= 10) clearInterval(poll);
      }, 3000);
    } catch (err: any) {
      toast(err.response?.data?.error || err.message || "Approve failed", "error");
    } finally {
      setApprovingId(null);
    }
  };

  const handlePause = async (releaseId?: number) => {
    await pauseTorrent(season.request_id, releaseId);
    loadTorrentStatuses();
  };

  const handleResume = async (releaseId?: number) => {
    await resumeTorrent(season.request_id, releaseId);
    loadTorrentStatuses();
  };

  const handleDestroyRelease = async (releaseId: number, deleteFiles: boolean) => {
    try {
      const result = await destroyRelease(season.request_id, releaseId, deleteFiles);
      toast(`${result.title || "Torrent"} destroyed. Exported to /media/Torrents/Trackers/`, "success");
      loadTorrentStatuses();
      refreshMoveStatus();
    } catch (err: any) {
      toast(`Destroy failed: ${err.message}`, "error");
    }
  };

  const handleCopyPath = async (text: string) => {
    try { await navigator.clipboard.writeText(text); } catch {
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
      const result = await moveToLibrary(season.request_id);
      setMoveResults((prev) => ({ ...prev, [releaseId]: result }));
      if (!result.alreadyExists) loadTorrentStatuses();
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
        ? await moveToWorkspace(season.request_id, releaseId, workspaceIndex, wsConfig)
        : await moveToProcessed(season.request_id, releaseId);
      setMoveResults((prev) => ({ ...prev, [releaseId]: result }));
      loadTorrentStatuses();
    } catch (err: any) {
      setMoveResults((prev) => ({ ...prev, [releaseId]: { error: err?.response?.data?.error || err.message } }));
    } finally {
      setMoving(null);
    }
  };

  const handleRemoveFromLibrary = async (releaseId: number) => {
    if (removeConfirmId !== releaseId) { setRemoveConfirmId(releaseId); return; }
    try {
      await removeFromLibrary(season.request_id);
      setRemoveConfirmId(null);
      setMoveResults((prev) => ({ ...prev, [releaseId]: null }));
      loadTorrentStatuses();
      refreshProcessedAndWorkspaces();
    } catch (err: any) {
      setRemoveConfirmId(null);
    }
  };

  const filtered = releases
    .filter((r: any) => {
      if (!filterEpisode) return true;
      if (!r.parsed_episodes) return false;
      return r.parsed_episodes.toUpperCase().includes(filterEpisode.toUpperCase());
    })
    .sort((a: any, b: any) => {
      let cmp = 0;
      if (sortBy === "app_score") cmp = (b.app_score || 0) - (a.app_score || 0);
      else if (sortBy === "size_mb") cmp = (b.size_mb || 0) - (a.size_mb || 0);
      else if (sortBy === "seeders") cmp = (b.seeders ?? 0) - (a.seeders ?? 0);
      else if (sortBy === "quality") cmp = (a.quality || a.radarr_quality || "").localeCompare(b.quality || b.radarr_quality || "");
      else if (sortBy === "indexer") cmp = (a.indexer || "").localeCompare(b.indexer || "");
      else if (sortBy === "title") cmp = (a.title || "").localeCompare(b.title || "");
      return sortAsc ? -cmp : cmp;
    });

  const uniqueEpisodes = new Set<string>();
  for (const r of releases) {
    if (r.parsed_episodes) {
      const matches = r.parsed_episodes.match(/E\d{1,3}/g);
      if (matches) matches.forEach((m: string) => uniqueEpisodes.add(m));
    }
  }
  const episodeOptions = Array.from(uniqueEpisodes).sort();

  const tsByRelease = new Map<number, any>();
  for (const ts of torrentStatuses) {
    if (ts.release_id) tsByRelease.set(ts.release_id, ts);
  }

  const refreshProcessedAndWorkspaces = async () => {
    try {
      const pData = await fetchRequestProcessed(season.request_id);
      setProcessedFiles(pData.files || []);
      setProcessedDir(pData.processedDir || "");
      const wData = await fetchWorkspaces(season.request_id);
      setProcWorkspaces(wData.workspaces || []);
    } catch {}
  };

  // The navbar dropdown can manage any workspace from any page; it announces a
  // change instead of reaching into this component's fetches.
  useEffect(() => {
    const onWorkspaceChanged = () => {
      refreshProcessedAndWorkspaces();
      refreshMoveStatus();
    };
    window.addEventListener("workspace-changed", onWorkspaceChanged);
    return () => window.removeEventListener("workspace-changed", onWorkspaceChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season.request_id]);

  const openProcWsPicker = async (fileName: string) => {
    setProcWsPickerFile(fileName);
    try {
      const wData = await fetchWorkspaces(season.request_id);
      setProcWorkspaces(wData.workspaces || []);
    } catch {}
  };

  const handleProcWsMove = async (config: { workspaceIndex?: number; name?: string; notes?: string; scripts?: string[] }) => {
    if (!procWsPickerFile) return;
    const file = procWsPickerFile;
    setMovingProcessed((prev) => new Set(prev).add(file));
    try {
      await processedToWorkspace(season.request_id, file, config);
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

      {processedFiles.length > 0 && (
        <div className="torrent-panel processed-panel">
          <div className="section-divider">Processed</div>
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
                    <button className={`btn btn-tiny ${removeLibConfirm === f.name ? "btn-danger" : "btn-library-ok"}`} title={`Remove ${f.name} from library`} onClick={async () => { if (removeLibConfirm === f.name) { try { await removeFromLibrary(season.request_id, f.name); await refreshProcessedAndWorkspaces(); toast("Removed from library", "success"); } catch (err: any) { toast(err?.response?.data?.error || err.message || "Remove failed", "error"); } setRemoveLibConfirm(null); } else { setRemoveLibConfirm(f.name); } }}>
                      {removeLibConfirm === f.name ? "Remove?" : "In Library"}
                    </button>
                  )}
                  <div className="move-actions">
                    {!f.inLibrary && (
                      <button className="btn btn-primary btn-tiny" onClick={async () => { setMovingProcessed((prev) => new Set(prev).add(f.name)); try { await moveToLibrary(season.request_id, f.name); await new Promise(r => setTimeout(r, 3000)); await refreshProcessedAndWorkspaces(); } catch {} setMovingProcessed((prev) => { const next = new Set(prev); next.delete(f.name); return next; }); }} disabled={movingProcessed.has(f.name)}>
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
                    <button className="btn btn-danger btn-tiny" onClick={() => { setDeletingProcessed(f.name); deleteProcessedFile(season.request_id, f.name).then(() => { refreshProcessedAndWorkspaces(); refreshMoveStatus(); }); }} disabled={deletingProcessed === f.name}>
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
        </div>
      )}

      {approvedReleases.length > 0 && (
        <div className="section-divider">Torrents</div>
      )}

      {approvedReleases.length > 0 && approvedReleases.map((ar: any) => {
        const ts = tsByRelease.get(ar.id);
        const mr = moveResults[ar.id];
        const isMoving = moving === ar.id;
        const isRemoveConfirm = removeConfirmId === ar.id;

        return (
          <TorrentPanel
            key={ar.id}
            approvedRelease={ar}
            torrentStatus={ts}
            moveResult={mr}
            requestId={season.request_id}
            requestTitle={franchise.title}
            isMoving={isMoving}
            isRemoveConfirm={isRemoveConfirm}
            preprocessing={!!preprocessingMap[ar.id]}
            onTogglePreprocessing={(checked) => setPreprocessingMap((prev) => ({ ...prev, [ar.id]: checked }))}
            onMove={handleMove}
            onMoveToLibrary={handleMoveToLibrary}
            onRemoveFromLibrary={handleRemoveFromLibrary}
            onPause={(releaseId) => handlePause(releaseId)}
            onResume={(releaseId) => handleResume(releaseId)}
            onCopyPath={handleCopyPath}
            onRefreshMoveStatus={refreshMoveStatus}
            onDestroy={handleDestroyRelease}
            onUnlinkProcessed={async (fileName: string) => {
              try {
                await deleteProcessedFile(season.request_id, fileName);
                await refreshProcessedAndWorkspaces();
                refreshMoveStatus();
              } catch {}
            }}
          />
        );
      })}

      <div className="detail-topbar">
        <button className="btn btn-secondary btn-tiny" onClick={onBack}>&larr; {franchise.title}</button>
        <div className="detail-title">
          <span className="detail-title-text">{franchise.title}</span>
          <span className="rtag">S{String(season.season).padStart(2, "0")}</span>
        </div>
        <div className="search-mode-toggle">
          {SEARCH_MODES.map((m) => (
            <button key={m} className={`btn btn-tiny ${searchMode === m ? "btn-primary" : "btn-secondary"}`} onClick={() => setSearchMode(m)}>
              {m === "season" ? "Season" : "Episodes"}
            </button>
          ))}
        </div>
        <input
          className="search-term-input"
          type="text"
          placeholder={searchMode === "season" ? "Search season pack..." : "e.g. S02E05 1080p..."}
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleSearch(); }}
        />
        <button className="btn btn-primary btn-tiny" onClick={handleSearch} disabled={searching}>
          {searching ? <span className="spinner" /> : "Search"}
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
          {episodeOptions.length > 0 && (
            <select value={filterEpisode} onChange={(e) => setFilterEpisode(e.target.value)}>
              <option value="">All episodes</option>
              {episodeOptions.map((ep) => <option key={ep} value={ep}>{ep}</option>)}
            </select>
          )}
        </div>
        <div className="toolbar-right">
          <span className="release-count">{filtered.length}/{releases.length}</span>
          <div style={{ display: "flex", gap: 4 }}>
            <button className={`btn btn-tiny ${sortBy === "app_score" ? "btn-primary" : "btn-secondary"}`} onClick={() => { if (sortBy === "app_score") setSortAsc((p) => !p); else { setSortBy("app_score"); setSortAsc(false); } }}>Score</button>
            <button className={`btn btn-tiny ${sortBy === "size_mb" ? "btn-primary" : "btn-secondary"}`} onClick={() => { if (sortBy === "size_mb") setSortAsc((p) => !p); else { setSortBy("size_mb"); setSortAsc(false); } }}>Size</button>
            <button className={`btn btn-tiny ${sortBy === "seeders" ? "btn-primary" : "btn-secondary"}`} onClick={() => { if (sortBy === "seeders") setSortAsc((p) => !p); else { setSortBy("seeders"); setSortAsc(false); } }}>Seeders</button>
          </div>
          <div className="view-toggle">
            <button className={`vt-btn ${viewMode === "table" ? "active" : ""}`} onClick={() => setViewMode("table")} title="Table">=</button>
            <button className={`vt-btn ${viewMode === "list" ? "active" : ""}`} onClick={() => setViewMode("list")} title="List">≡</button>
          </div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state"><p>{releases.length === 0 ? "No releases found. Click Search above." : "No matches for this filter."}</p></div>
      ) : viewMode === "table" ? (
        <div className="table-wrap">
          <table className="release-table">
            <thead>
              <tr>
                {([
                  { key: null, label: "Ep", cls: "" },
                  { key: "title" as const, label: "Title", cls: "" },
                  { key: "quality" as const, label: "Q", cls: "" },
                  { key: "size_mb" as const, label: "Size", cls: "" },
                  { key: "indexer" as const, label: "Indexer", cls: "" },
                  { key: "seeders" as const, label: "S/L", cls: "th-sl" },
                  { key: "app_score" as const, label: "Score", cls: "th-score" },
                  { key: null, label: "", cls: "th-act" },
                ]).map((col) => (
                  <th
                    key={col.label + col.cls}
                    className={`${col.cls} ${col.key ? "th-sortable" : ""} ${sortBy === col.key ? "th-active" : ""}`}
                    onClick={col.key ? () => {
                      if (sortBy === col.key) setSortAsc((prev) => !prev);
                      else { setSortBy(col.key!); setSortAsc(false); }
                    } : undefined}
                  >
                    {col.label}
                    {col.key && sortBy === col.key && <span className="sort-arrow">{sortAsc ? "\u25BC" : "\u25B2"}</span>}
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
                      <td className="td-ep">{r.parsed_episodes || "-"}</td>
                      <td className="td-title">
                        {r.info_url ? <a href={r.info_url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} title={r.title}>{r.title}</a> : <span title={r.title}>{r.title}</span>}
                      </td>
                      <td><span className="rtag">{r.quality || r.radarr_quality}</span></td>
                      <td className="td-size">{formatSize(r.size_mb)}</td>
                      <td className="td-indexer">{r.indexer}</td>
                      <td className="td-sl">{r.seeders != null ? <><span className="sl-seed">{r.seeders}</span>/<span className="sl-leech">{r.leechers ?? 0}</span></> : "-"}</td>
                      <td className="td-score">{r.app_score}/20</td>
                      <td className="td-act" onClick={(e) => e.stopPropagation()}>
                        {!r.approved ? (
                          <button className="btn btn-primary btn-tiny" onClick={() => handleApprove(r.id)} disabled={approvingId !== null}>
                            {approvingId === r.id ? "Approving..." : "Approve"}
                          </button>
                        ) : (
                          <span className="rtag" style={{ background: "#2d6a4f" }}>APPROVED</span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="expanded-row">
                        <td colSpan={8}>
                          <Breakdown r={r} />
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
            return (
              <div key={r.id} className={`release-card ${isExpanded ? "expanded" : ""}`}>
                <div className="release-row" onClick={() => { const next = new Set(expandedIds); if (next.has(r.id)) next.delete(r.id); else next.add(r.id); setExpandedIds(next); }}>
                  <div className="release-main">
                    <div className="release-info">
                      {r.info_url ? (
                        <a href={r.info_url} target="_blank" rel="noopener noreferrer" className="release-title" onClick={(e) => e.stopPropagation()} title={r.title}>{r.title}</a>
                      ) : (
                        <span className="release-title" title={r.title}>{r.title}</span>
                      )}
                      <div className="release-tags">
                        {r.parsed_episodes && <span className="rtag">{r.parsed_episodes}</span>}
                        <span className="rtag">{r.quality || r.radarr_quality}</span>
                        <span className="rtag">{formatSize(r.size_mb)}</span>
                        {r.seeders != null && <span className="rtag">{r.seeders}s/{r.leechers ?? 0}l</span>}
                        {r.indexer && <span className="rtag">{r.indexer}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="release-right">
                    <div className="score-pill">
                      <span className="score-num">{r.app_score}</span>
                      <span className="score-of">/20</span>
                    </div>
                    {!r.approved && (
                      <button className="btn btn-primary btn-tiny" onClick={(e) => { e.stopPropagation(); handleApprove(r.id); }} disabled={approvingId !== null}>
                        {approvingId === r.id ? "Approving..." : "Approve"}
                      </button>
                    )}
                    {r.approved && (
                      <span className="rtag" style={{ background: "#2d6a4f" }}>APPROVED</span>
                    )}
                  </div>
                </div>
                {isExpanded && <Breakdown r={r} />}
              </div>
            );
          })}
        </div>
      )}

      {wsManagerIdx !== null && (
        <WorkspaceManagerModal
          open={wsManagerIdx !== null}
          requestId={season.request_id}
          workspaceIndex={wsManagerIdx}
          onClose={() => setWsManagerIdx(null)}
          onRefresh={() => { refreshProcessedAndWorkspaces(); refreshMoveStatus(); }}
        />
      )}

      <ImportModal
        open={importOpen}
        requestId={season.request_id}
        onClose={() => setImportOpen(false)}
        onImported={() => { loadData(); loadTorrentStatuses(); }}
      />
    </div>
  );
}
