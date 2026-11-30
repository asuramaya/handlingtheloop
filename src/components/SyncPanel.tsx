import { useEffect, useMemo, useRef, useState } from "react";
import { fetchMyPlaylists } from "@htl/media";
import {
  normalizeSourceMatch,
  SKIP_MATCH,
  sourceTrackKey,
  trackKey,
  type Library,
  type Playlist,
  type PushService,
  type PushTarget,
  type SourceLike,
  type TrackMeta,
} from "@htl/library";
import {
  type Candidate,
  type Confidence,
  type Me,
  type MatchRow,
  type Service,
  type ServicePlaylist,
  type SourceTrack,
  fetchSpotifyPlaylists,
  fetchTidalPlaylists,
  friendlySyncError as friendly,
  startGoogleSignIn,
  startSpotifyConnect,
  startTidalConnect,
  syncAdd,
  syncCreate,
  syncMatch,
  syncReadSource,
  syncSearch,
} from "@htl/account";
import { cleanPlaylistName } from "./lib/libraryUtils";

// Source can be either connected service OR the in-app library ("htl"): your
// Collection and htl playlists, pushed straight out to a streaming service.
type SyncSource = "htl" | Service;
const LABEL: Record<SyncSource, string> = { htl: "Library", youtube: "YouTube", spotify: "Spotify", tidal: "TIDAL" };
// IMPORT (service → Library) reuses the sync match pipeline: a matched destination
// Candidate becomes a library TrackMeta.
const candidateToTrack = (c: Candidate): TrackMeta => ({
  videoId: c.id,
  title: c.title,
  artist: c.artist,
  duration: c.duration,
  thumbnail: c.thumbnail,
  views: null,
});
// YouTube Data API: 10,000 units a day for the whole app, 50 per playlist insert → ~200 inserts,
// shared by every user. Past this, warn before the transfer rather than fail part-way silently.
const YT_DAILY_SAFE = 150;
const MATCH_SLICE = 15; // tracks matched per request (Worker subrequest budget)
const COLLECTION_ID = "__collection__"; // sentinel: the whole htl Collection
const fmtDur = (s: number) => (s > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "");

const CONF: Record<Confidence, { label: string; cls: string }> = {
  high: { label: "Match", cls: "c-high" },
  medium: { label: "Likely", cls: "c-medium" },
  low: { label: "Weak", cls: "c-low" },
  none: { label: "Not found", cls: "c-none" },
};

type Step = "pick" | "matching" | "review" | "committing" | "done";

// ★ A REVIEW SURVIVES THE YOUTUBE GRANT. Writing to YouTube needs a scope sign-in did not ask for; the
// grant is a full-page redirect, which threw away a review the user may have spent minutes fixing.
// It is parked here on the way out and picked up when the tab next opens (once, within the hour).
const PARKED = "htl:syncReview";
interface Parked {
  at: number;
  source: SyncSource;
  dest: SyncSource;
  selected: ServicePlaylist;
  name: string;
  rows: MatchRow[];
  picks: Record<number, Pick>;
  searchHits: Record<number, Candidate[]>;
  made: Made | null; // a playlist the failed transfer already created, so the retry fills it
}
type Made = { key: string; playlistId: string; url: string; sent: number; added: number };
function readParked(): Parked | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(PARKED) ?? "null") as Parked | null;
    return v && Date.now() - v.at < 3600_000 ? v : null;
  } catch {
    return null;
  }
}
const label = (t: string) => cleanPlaylistName(t) || t;
interface Pick {
  id: string | null; // chosen candidate id (videoId/uri), or null = skip
  include: boolean;
}

// Fullscreen, review-before-commit playlist transfer. Source is a streaming
// service OR the in-app htl library; destination is a streaming service. Pick a
// source playlist, match every track on the destination, REVIEW and fix matches,
// then write only what you confirmed. Tracks that already carry the destination's
// stream id (your htl/YouTube collection → YouTube) match instantly, no search.
export function SyncPanel({
  me,
  library,
  onClose,
  onImport,
  onOpenPlaylist,
  preset,
  linkedCount = 0,
  onResyncAll,
  resyncBusy = false,
  embedded = false,
}: {
  me: Me;
  library: Library;
  onClose: () => void;
  /** File reviewed matches into the library — the same path every import takes (useLibraryImport's
   *  fileImport: link, name, source map). Returns the playlist id. */
  onImport: (
    service: Service,
    sourceListId: string,
    title: string,
    pairs: { track: TrackMeta; source: SourceLike }[],
    missing?: number,
  ) => string;
  /** Show a library playlist (Done after an import lands you on it). */
  onOpenPlaylist?: (id: string) => void;
  /** Open straight on this list's review (a one-click import that missed songs). */
  preset?: { service: Service; list: ServicePlaylist };
  /** Playlists linked to a connected service, and the one-click re-sync of all of them. */
  linkedCount?: number;
  onResyncAll?: () => void;
  resyncBusy?: boolean;
  embedded?: boolean; // render inline (taking over its parent), not as a full-screen modal
}) {
  const hasYouTube = me.connections.includes("google");
  const hasSpotify = me.connections.includes("spotify");
  const hasTidal = me.connections.includes("tidal");
  const connected = useMemo<Service[]>(
    () => [
      ...(hasYouTube ? (["youtube"] as const) : []),
      ...(hasSpotify ? (["spotify"] as const) : []),
      ...(hasTidal ? (["tidal"] as const) : []),
    ],
    [hasYouTube, hasSpotify, hasTidal],
  );

  const [parked] = useState(readParked);
  const [step, setStep] = useState<Step>(parked ? "review" : "pick");
  // Default to pushing your own library out — that's the new capability and it's
  // always available; otherwise start from whichever service is connected.
  const [source, setSource] = useState<SyncSource>(parked?.source ?? preset?.service ?? "htl");
  // Destination is a streaming service OR the in-app Library ("htl" = IMPORT, service →
  // your library). Picking a service source auto-targets the Library below, so import is
  // just "sync into Library" — no separate tab, no connect step (accounts live in Settings).
  const [dest, setDest] = useState<SyncSource>(parked?.dest ?? (preset ? "htl" : connected[0] ?? "htl"));
  const destOptions = useMemo<SyncSource[]>(
    () => (["htl", ...connected] as SyncSource[]).filter((s) => s !== source),
    [connected, source],
  );
  // The service we actually MATCH against. A real service maps to itself; importing into
  // the Library finds YouTube videos (the library's stream id).
  const matchDest: Service = dest === "htl" ? "youtube" : dest;

  // Keep the destination valid as the source changes (can't sync into the source).
  useEffect(() => {
    if (!destOptions.includes(dest)) setDest(destOptions[0] ?? dest);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, destOptions]);

  // Native (htl) source lists: the Collection plus every htl playlist.
  const nativeLists = useMemo<ServicePlaylist[]>(
    () => [
      { id: COLLECTION_ID, title: "Collection", count: library.collection.length, thumbnail: null },
      ...library.playlists.map((p) => ({ id: p.id, title: label(p.name), count: p.trackKeys.length, thumbnail: null })),
    ],
    [library],
  );

  const [playlists, setPlaylists] = useState<ServicePlaylist[]>([]);
  const [plState, setPlState] = useState<"idle" | "loading" | "error">("idle");
  const [plErr, setPlErr] = useState("");
  const [selected, setSelected] = useState<ServicePlaylist | null>(parked?.selected ?? null);
  const [name, setName] = useState(parked?.name ?? "");
  // The list the first playlist load should select instead of clearing (a preset or a parked review),
  // and whether to start matching it straight away (a preset: the user asked for its review).
  const pendingSelect = useRef<ServicePlaylist | null>(parked?.selected ?? preset?.list ?? null);
  const autoRun = useRef(false);

  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [rows, setRows] = useState<MatchRow[]>(parked?.rows ?? []);
  const [picks, setPicks] = useState<Record<number, Pick>>(parked?.picks ?? {});
  const [expanded, setExpanded] = useState<number | null>(null);
  // Per-row free-text re-search: query text + returned candidates, keyed by row.
  const [searchText, setSearchText] = useState<Record<number, string>>({});
  const [searchHits, setSearchHits] = useState<Record<number, Candidate[]>>(parked?.searchHits ?? {});
  const [searchBusy, setSearchBusy] = useState<number | null>(null);
  const [report, setReport] = useState<{ url: string; added: number; total: number } | null>(null);
  const [err, setErr] = useState("");
  const [writeNeeded, setWriteNeeded] = useState(false); // YouTube needs the manage scope → prompt incremental auth
  const [reloadNonce, setReloadNonce] = useState(0); // bump to re-fetch the source playlists after an error
  const [importedId, setImportedId] = useState<string | null>(null);
  // The service playlist a transfer created, kept so a retry (after granting YouTube write, or a
  // failure part-way) fills THAT playlist from where it stopped instead of creating another one.
  const made = useRef<Made | null>(parked?.made ?? null);
  // Leaving the tab mid-match unmounts this; the loop checks and stops rather than spending the
  // rest of the search quota on results nobody will see.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    if (parked) sessionStorage.removeItem(PARKED); // picked up once
    return () => {
      alive.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function parkForGrant() {
    if (!selected) return;
    const v: Parked = { at: Date.now(), source, dest, selected, name, rows, picks, searchHits, made: made.current };
    try {
      sessionStorage.setItem(PARKED, JSON.stringify(v));
    } catch {
      /* storage full or blocked: the grant still works, the review is just not kept */
    }
  }

  // Playlists only shared with you are not offered: the provider will not let apps read them.
  const lists = source === "htl" ? nativeLists : playlists.filter((p) => p.ownedByMe !== false);

  async function reSearch(index: number) {
    const q = (searchText[index] ?? "").trim();
    if (!q) return;
    setSearchBusy(index);
    try {
      const hits = await syncSearch(matchDest, q);
      setSearchHits((h) => ({ ...h, [index]: hits }));
    } catch (e) {
      setErr(friendly((e as Error).message));
    } finally {
      setSearchBusy(null);
    }
  }

  // Load the chosen source's playlists (service sources only — native lists are
  // derived synchronously above).
  useEffect(() => {
    const pre = pendingSelect.current;
    pendingSelect.current = null;
    setSelected(pre);
    if (pre && preset && pre.id === preset.list.id && !parked) autoRun.current = true;
    if (source === "htl") {
      setPlState("idle");
      setPlErr("");
      return;
    }
    let cancelled = false;
    setPlState("loading");
    setPlErr("");
    const load =
      source === "youtube" ? fetchMyPlaylists() : source === "tidal" ? fetchTidalPlaylists() : fetchSpotifyPlaylists();
    load
      .then((pls) => !cancelled && (setPlaylists(pls), setPlState("idle")))
      .catch((e) => !cancelled && (setPlErr(friendly((e as Error).message)), setPlState("error")));
    return () => {
      cancelled = true;
    };
  }, [source, reloadNonce]);

  // A preset starts matching as soon as its list is selected.
  useEffect(() => {
    if (autoRun.current && selected) {
      autoRun.current = false;
      void findMatches();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  // Review filter: every row, the ones worth a look (Weak / Not found / nothing picked), the skipped.
  const [filter, setFilter] = useState<"all" | "check" | "skipped">("all");
  const needsLook = (r: MatchRow) => r.confidence === "low" || r.confidence === "none" || !picks[r.index]?.id;
  const counts = useMemo(
    () => ({
      check: rows.filter(needsLook).length,
      skipped: rows.filter((r) => !picks[r.index]?.include).length,
      weak: rows.filter((r) => r.confidence === "low" && picks[r.index]?.include).length,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, picks],
  );
  const shownRows = filter === "all" ? rows : filter === "check" ? rows.filter(needsLook) : rows.filter((r) => !picks[r.index]?.include);
  // Set every row's include in one go (a row with nothing picked can never be included).
  const bulk = (include: (r: MatchRow, p: Pick) => boolean) =>
    setPicks((prev) => {
      const next = { ...prev };
      for (const r of rows) {
        const p = prev[r.index] ?? { id: null, include: false };
        next[r.index] = { ...p, include: !!p.id && include(r, p) };
      }
      return next;
    });

  const includedCount = useMemo(
    () => Object.values(picks).filter((p) => p.include && p.id).length,
    [picks],
  );

  // Native source tracks → SourceTrack shape (videoId is the YouTube stream id).
  function nativeSourceTracks(listId: string): { tracks: SourceTrack[]; keys: string[] } {
    let metas: TrackMeta[];
    if (listId === COLLECTION_ID) {
      metas = library.collection;
    } else {
      const pl = library.playlists.find((p) => p.id === listId);
      const byKey = new Map(library.collection.map((t) => [trackKey(t), t]));
      metas = (pl?.trackKeys ?? []).map((k) => byKey.get(k)).filter((t): t is TrackMeta => !!t);
    }
    const tracks = metas.map((t) => ({
      title: t.title,
      artist: t.artist,
      duration: t.duration,
      thumbnail: t.thumbnail,
      isrc: null,
      spotifyId: null,
      videoId: t.videoId,
    }));
    return { tracks, keys: metas.map((t) => trackKey(t)) };
  }

  // ★ SENDING A PLAYLIST OUT IS A LINK, NOT A COPY (operator, 2026-11-26: sync cleanup). A library
  // playlist remembers the service playlist it was sent to and what it already sent; sending it again
  // adds only what is new to THAT playlist — and, because progress is saved chunk by chunk, a run that
  // stopped part-way (YouTube's daily quota) picks up where it stopped. The Collection is not a
  // playlist and stays a one-off copy.
  const pushService: PushService | null = dest !== "htl" ? dest : null;
  const pushFrom = source === "htl" && selected && selected.id !== COLLECTION_ID ? library.playlists.find((p) => p.id === selected.id) ?? null : null;
  const link: PushTarget | null = pushFrom && pushService ? pushFrom.pushedTo?.[pushService] ?? null : null;
  const [freshPush, setFreshPush] = useState(false); // "send as a new playlist instead"
  const useLink = !!link && !freshPush;
  // index → source trackKey for the rows of a library-sourced run (what gets recorded as sent).
  const [rowKeys, setRowKeys] = useState<Record<number, string>>({});

  // A track that already carries the destination's stream id (htl/YouTube → YouTube)
  // is a guaranteed match — no search, no quota.
  function directRow(index: number, t: SourceTrack): MatchRow {
    const cand: Candidate = {
      id: t.videoId as string,
      kind: "video",
      title: t.title,
      artist: t.artist,
      duration: t.duration,
      thumbnail: t.thumbnail,
    };
    return { index, source: t, best: cand, confidence: "high", alternatives: [cand] };
  }

  // ★ REVIEWING A PLAYLIST YOU ALREADY HAVE starts from what is in it (operator, 2026-11-26: "got
  // mismatches on some songs"): a song already matched shows the version in the playlist — not a
  // fresh guess, and without spending a search on it — a song you took out shows unticked, and
  // unticking one takes it out (and keeps it out of re-syncs).
  const importInto: Playlist | undefined =
    dest === "htl" && selected ? library.playlists.find((p) => p.sourceListId === selected.id) : undefined;
  function currentRow(index: number, t: SourceTrack, cur: TrackMeta): MatchRow {
    const cand: Candidate = { id: cur.videoId, kind: "video", title: cur.title, artist: cur.artist, duration: cur.duration, thumbnail: cur.thumbnail };
    return { index, source: t, best: cand, confidence: "high", alternatives: [cand] };
  }

  async function findMatches() {
    if (!selected || !dest) return;
    setErr("");
    setStep("matching");
    try {
      let srcTracks: SourceTrack[];
      const keysOut: Record<number, string> = {};
      if (source === "htl") {
        const native = nativeSourceTracks(selected.id);
        const sent = useLink && link ? new Set(link.sent) : null;
        srcTracks = [];
        native.tracks.forEach((t, i) => {
          if (sent?.has(native.keys[i])) return; // already on the linked playlist
          keysOut[srcTracks.length] = native.keys[i];
          srcTracks.push(t);
        });
        if (sent && srcTracks.length === 0 && native.tracks.length > 0) {
          setErr(`Nothing new to send — “${link!.name}” on ${LABEL[dest]} already has every track.`);
          setStep("pick");
          return;
        }
      } else {
        srcTracks = (await syncReadSource(source, selected.id)).tracks;
      }
      if (!alive.current) return;
      setRowKeys(keysOut);
      if (srcTracks.length === 0) {
        setErr(`“${label(selected.title)}” has no tracks to sync.`);
        setStep("pick");
        return;
      }
      setProgress({ done: 0, total: srcTracks.length });

      const rowsOut: MatchRow[] = [];
      const pending: { track: SourceTrack; index: number }[] = [];
      const curMap = normalizeSourceMatch(importInto?.sourceMatch);
      const inList = new Set(importInto?.trackKeys ?? []);
      const libByKey = importInto ? new Map(library.collection.map((t) => [trackKey(t), t] as const)) : null;
      const leftOut = new Set<number>(); // songs the user took out of this playlist
      srcTracks.forEach((t, i) => {
        const cur = curMap[sourceTrackKey(t)];
        if (cur === SKIP_MATCH) leftOut.add(i);
        const curTrack = cur && cur !== SKIP_MATCH && inList.has(cur) ? libByKey?.get(cur) : undefined;
        if (curTrack) rowsOut.push(currentRow(i, t, curTrack));
        else if (matchDest === "youtube" && t.videoId) rowsOut.push(directRow(i, t));
        else pending.push({ track: t, index: i });
      });
      setProgress({ done: rowsOut.length, total: srcTracks.length });

      for (let i = 0; i < pending.length; i += MATCH_SLICE) {
        const slice = pending.slice(i, i + MATCH_SLICE);
        const r = await syncMatch(matchDest, slice.map((s) => s.track), 0);
        if (!alive.current) return;
        r.forEach((row, k) => rowsOut.push({ ...row, index: slice[k].index }));
        setProgress({ done: rowsOut.length, total: srcTracks.length });
      }
      rowsOut.sort((a, b) => a.index - b.index);

      const initial: Record<number, Pick> = {};
      for (const row of rowsOut) {
        initial[row.index] = { id: row.best?.id ?? null, include: !!row.best && row.confidence !== "none" && !leftOut.has(row.index) };
      }
      setRows(rowsOut);
      setPicks(initial);
      setStep("review");
    } catch (e) {
      setErr(friendly((e as Error).message));
      setStep("pick");
    }
  }

  const setPick = (index: number, patch: Partial<Pick>) =>
    setPicks((p) => ({ ...p, [index]: { ...p[index], ...patch } }));

  // Resolve the Candidate the user settled on for a row (a chosen alternative, or best).
  // A pick from the row's own search counts too: it used to be looked up only among the original
  // alternatives, so the row read "No match selected" and an import skipped it.
  const candidateFor = (r: MatchRow): Candidate | null => {
    const id = picks[r.index]?.id;
    if (!id) return null;
    return r.alternatives.find((c) => c.id === id) ?? searchHits[r.index]?.find((c) => c.id === id) ?? (r.best?.id === id ? r.best : null);
  };
  // The playlist name when the field is left empty: an import keeps the source's own name; only a
  // playlist sent OUT to a service is stamped "· via htl".
  const defaultName = (t: string) => (dest === "htl" ? t : `${t} · via htl`);

  async function commit() {
    setErr("");
    setWriteNeeded(false);
    setStep("committing");
    const d = dest;
    try {
      const chosen = rows.filter((r) => picks[r.index]?.include && picks[r.index]?.id);

      // IMPORT (dest = Library): write the matched tracks straight into the local library —
      // find/create the playlist (deduped by source list id), no remote write, no quota.
      if (d === "htl") {
        if (!selected || source === "htl") return;
        const pairs: { track: TrackMeta; source: SourceLike }[] = [];
        for (const r of chosen) {
          const cand = candidateFor(r);
          if (cand && cand.kind === "video") pairs.push({ track: candidateToTrack(cand), source: r.source });
        }
        // Missing = songs with no match at all (a row the user chose to skip is not missing).
        const missing = rows.filter((r) => !candidateFor(r)).length;
        setImportedId(onImport(source, selected.id, name.trim() || selected.title, pairs, missing));
        // Reviewing a playlist you already have: a song unticked here comes out of it, and stays out.
        // AFTER the import, whose source map write would otherwise overwrite the "taken out" marks.
        if (importInto) {
          const curMap = normalizeSourceMatch(importInto.sourceMatch);
          for (const r of rows) {
            if (picks[r.index]?.include) continue;
            const cur = curMap[sourceTrackKey(r.source)];
            if (cur && cur !== SKIP_MATCH && importInto.trackKeys.includes(cur)) library.removeFromPlaylist(importInto.id, cur, { byUser: true });
          }
        }
        setReport({ url: "", added: pairs.length, total: rows.length });
        setStep("done");
        return;
      }

      // TRANSFER (dest = service), from a library PLAYLIST: into its linked service playlist (created
      // the first time), recording each chunk as sent the moment the service accepts it.
      if (pushFrom && pushService) {
        let target: PushTarget | null = useLink ? link : null;
        const already = new Set(target?.sent ?? []);
        const todo = chosen.filter((r) => !already.has(rowKeys[r.index])); // a retry skips what landed
        if (!target) {
          const title = name.trim() || defaultName(label(pushFrom.name));
          const { playlistId, url } = await syncCreate(pushService, title);
          target = { playlistId, url, name: title, sent: [], at: Date.now() };
          library.setPushTarget(pushFrom.id, pushService, target);
          setFreshPush(false);
        }
        const chunk = pushService === "youtube" ? 10 : 100;
        let added = 0;
        let sent = [...target.sent];
        for (let i = 0; i < todo.length; i += chunk) {
          const part = todo.slice(i, i + chunk);
          added += await syncAdd(pushService, target.playlistId, part.map((r) => picks[r.index].id as string));
          sent = [...sent, ...part.map((r) => rowKeys[r.index]).filter(Boolean)];
          target = { ...target, sent, at: Date.now() };
          library.setPushTarget(pushFrom.id, pushService, target);
          setProgress({ done: Math.min(i + chunk, todo.length), total: todo.length });
        }
        setReport({ url: target.url, added, total: rows.length });
        setStep("done");
        return;
      }

      // TRANSFER (dest = service) from another service or the Collection: a one-off copy.
      const ids = chosen.map((r) => picks[r.index].id as string);
      const key = `${d}:${source}:${selected?.id}:${ids.join(",")}`;
      if (made.current?.key !== key) {
        const { playlistId, url } = await syncCreate(d, name.trim() || defaultName(selected?.title ?? "Playlist"));
        made.current = { key, playlistId, url, sent: 0, added: 0 };
      }
      const target = made.current;
      const chunk = d === "youtube" ? 10 : 100;
      for (let i = target.sent; i < ids.length; i += chunk) {
        target.added += await syncAdd(d, target.playlistId, ids.slice(i, i + chunk));
        target.sent = Math.min(i + chunk, ids.length);
        setProgress({ done: target.sent, total: ids.length });
      }
      made.current = null; // finished — a new run is a new playlist
      setReport({ url: target.url, added: target.added, total: rows.length });
      setStep("done");
    } catch (e) {
      const msg = (e as Error).message;
      // Writing to YouTube needs the manage scope; the Worker returns this when the
      // user only granted read-only sign-in. Offer the one-click grant instead of a
      // raw error (the destination playlist may already exist as an empty shell —
      // re-running Transfer after granting fills it).
      if (/youtube_write_required/.test(msg)) setWriteNeeded(true);
      else setErr(friendly(msg));
      setStep("review");
    }
  }


  const inner = (
      <div
        className={`sync-full ${embedded ? "embedded" : ""}`}
        onPointerDown={embedded ? undefined : (e) => e.stopPropagation()}
      >
        <div className="settings-head">
          <h2>
            Sync playlists{" "}
            <span className="sync-dir-chip">
              {LABEL[source]} → {dest ? LABEL[dest] : "—"}
            </span>
          </h2>
          {/* Embedded = a library tab: leave by opening another tab, so no redundant ✕
              (the floating modal keeps one). */}
          {!embedded && (
            <button className="mini x" onClick={onClose} aria-label="Close">
              ✕
            </button>
          )}
        </div>

        {connected.length === 0 ? (
          <p className="settings-hint">
            Connect <strong>YouTube</strong>, <strong>Spotify</strong> or <strong>TIDAL</strong> in your <strong>Profile</strong> (🌐)
            to import or transfer playlists.
          </p>
        ) : step === "pick" ? (
          <div className="sync-body">
            {linkedCount > 0 && onResyncAll && (
              <div className="sync-all">
                <span>
                  {linkedCount} linked playlist{linkedCount === 1 ? "" : "s"} · each re-syncs from its source with ⇄
                </span>
                <button className="hw-btn small" onClick={onResyncAll} disabled={resyncBusy}>
                  {resyncBusy ? "Syncing…" : "⇄ Sync all"}
                </button>
              </div>
            )}
            <div className="sync-route">
              <label className="sync-route-end">
                <span className="sync-route-label">From</span>
                <select className="sync-select" value={source} onChange={(e) => setSource(e.target.value as SyncSource)}>
                  <option value="htl">Library (Collection &amp; playlists)</option>
                  {hasYouTube && <option value="youtube">YouTube</option>}
                  {hasSpotify && <option value="spotify">Spotify</option>}
                  {hasTidal && <option value="tidal">TIDAL</option>}
                </select>
              </label>
              <span className="sync-route-arrow" aria-hidden="true">→</span>
              <label className="sync-route-end">
                <span className="sync-route-label">To</span>
                {destOptions.length > 1 ? (
                  <select className="sync-select" value={dest} onChange={(e) => setDest(e.target.value as SyncSource)}>
                    {destOptions.map((s) => (
                      <option key={s} value={s}>
                        {LABEL[s]}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="sync-select sync-select-static">{destOptions[0] ? LABEL[destOptions[0]] : "—"}</span>
                )}
              </label>
            </div>
            {(
              <>
                <div className="sync-picker">
                  {plState === "loading" && <div className="lib-mine-msg">Loading {LABEL[source]} playlists…</div>}
                  {plState === "error" && (
                    <div className="lib-mine-msg lib-mine-err">
                      {plErr}{" "}
                      {/expired|signed out/i.test(plErr) && source !== "htl" ? (
                        <button
                          className="link-btn"
                          onClick={source === "tidal" ? startTidalConnect : source === "spotify" ? startSpotifyConnect : startGoogleSignIn}
                        >
                          Reconnect
                        </button>
                      ) : (
                        <button className="link-btn" onClick={() => setReloadNonce((n) => n + 1)}>
                          Retry
                        </button>
                      )}
                    </div>
                  )}
                  {plState === "idle" && lists.length === 0 && <div className="lib-mine-msg">No playlists found.</div>}
                  {plState !== "error" &&
                    lists.map((p) => (
                      <button
                        key={p.id}
                        className={`sync-pl ${selected?.id === p.id ? "active" : ""}`}
                        onClick={() => {
                          setSelected(p);
                          setName("");
                        }}
                      >
                        {p.thumbnail ? (
                          <img className="sync-pl-thumb" src={p.thumbnail} alt="" />
                        ) : (
                          <span className="sync-pl-ico" aria-hidden="true">
                            {p.id === COLLECTION_ID ? "💿" : "♪"}
                          </span>
                        )}
                        <span className="sync-pl-name">{label(p.title)}</span>
                        {p.count > 0 && <span className="sync-pl-count">{p.count}</span>}
                      </button>
                    ))}
                </div>
                {err && <p className="signin-err">{err}</p>}
                {link && (
                  <div className="sync-link">
                    {useLink ? (
                      <span>
                        Sends what’s new to{" "}
                        <a href={link.url} target="_blank" rel="noreferrer noopener">
                          “{link.name}”
                        </a>{" "}
                        on {LABEL[dest]} ({link.sent.length} sent so far).
                      </span>
                    ) : (
                      <span>Sends a new {LABEL[dest]} playlist; “{link.name}” stays as it is.</span>
                    )}
                    <button className="link-btn" onClick={() => setFreshPush((v) => !v)}>
                      {useLink ? "New playlist instead" : "Update the linked one"}
                    </button>
                  </div>
                )}
                <div className="sync-run">
                  <input
                    className="yt-input sync-name"
                    placeholder={selected ? defaultName(selected.title) : `New ${LABEL[dest]} playlist name…`}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={!selected || useLink}
                  />
                  <button className="sync-go" onClick={findMatches} disabled={!selected}>
                    Find matches →
                  </button>
                </div>
              </>
            )}
          </div>
        ) : step === "matching" ? (
          <div className="sync-body sync-center">
            <p>Matching tracks on {LABEL[matchDest]}…</p>
            <div className="sync-progress">
              <div className="sync-progress-bar" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} />
            </div>
            <p className="settings-hint">
              {progress.done} / {progress.total}
            </p>
          </div>
        ) : step === "committing" ? (
          <div className="sync-body sync-center">
            <p>Adding to {LABEL[dest]}…</p>
            <div className="sync-progress">
              <div className="sync-progress-bar" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} />
            </div>
            <p className="settings-hint">
              {progress.done} / {progress.total}
            </p>
          </div>
        ) : step === "done" && report ? (
          <div className="sync-body sync-center">
            <div className="sync-done-check">✓</div>
            {dest === "htl" ? (
              <p>
                Imported <strong>{report.added}</strong> of {report.total} tracks into your library.
              </p>
            ) : (
              <>
                <p>
                  Added <strong>{report.added}</strong> of {report.total} tracks to {LABEL[dest]}.
                </p>
                <a className="hw-btn signin" href={report.url} target="_blank" rel="noreferrer noopener">
                  Open in {LABEL[dest]}
                </a>
              </>
            )}
            <button
              className="link-btn"
              onClick={() => (dest === "htl" && importedId && onOpenPlaylist ? onOpenPlaylist(importedId) : onClose())}
            >
              {dest === "htl" && importedId ? "Open playlist" : "Done"}
            </button>
          </div>
        ) : (
          // review
          <>
            <div className="sync-review-head">
              <button className="link-btn sync-back" onClick={() => setStep("pick")} title="Back to the playlist picker">
                ← Back
              </button>
              <span>
                {includedCount} of {rows.length} will {dest === "htl" ? "import" : "transfer"} — fix or skip any below.
              </span>
              <button className="sync-go" onClick={commit} disabled={includedCount === 0}>
                {dest === "htl" ? "Import" : "Transfer"} {includedCount} →
              </button>
            </div>
            {/* ★ A LONG REVIEW IS WORKABLE (operator, 2026-11-26: sync cleanup): see only the rows that
                need a look, and settle the rest in one click instead of three hundred. */}
            <div className="sync-tools" role="toolbar" aria-label="Review">
              {(
                [
                  ["all", `All ${rows.length}`],
                  ["check", `Needs a look ${counts.check}`],
                  ["skipped", `Skipped ${counts.skipped}`],
                ] as const
              ).map(([f, text]) => (
                <button key={f} className={`sync-chip${filter === f ? " on" : ""}`} onClick={() => setFilter(f)}>
                  {text}
                </button>
              ))}
              <span className="sync-tools-gap" />
              <button className="link-btn" onClick={() => bulk((r) => !!candidateFor(r))}>
                Select all
              </button>
              <button className="link-btn" onClick={() => bulk(() => false)}>
                None
              </button>
              {counts.weak > 0 && (
                <button className="link-btn" onClick={() => bulk((r, p) => p.include && r.confidence !== "low")} title="Leave out every Weak match">
                  Skip {counts.weak} weak
                </button>
              )}
            </div>
            {dest === "youtube" && includedCount > YT_DAILY_SAFE && (
              <p className="sync-quota">
                YouTube allows only about {YT_DAILY_SAFE} additions a day for this app. A larger transfer may stop part-way;
                {pushFrom ? " run it again tomorrow and it carries on from where it stopped." : " send a playlist from your library to have it carry on later."}
              </p>
            )}
            {writeNeeded && (
              <div className="sync-write-prompt">
                <span>YouTube needs your permission to create &amp; edit playlists.</span>
                <a className="hw-btn signin" href="/api/auth/google/start?write=1" onClick={parkForGrant}>
                  Grant access →
                </a>
              </div>
            )}
            {err && <p className="signin-err">{err}</p>}
            <div className="sync-review">
              {shownRows.length === 0 && <div className="lib-mine-msg">Nothing here — every row is settled.</div>}
              {shownRows.map((row) => {
                const pick = picks[row.index] ?? { id: null, include: false };
                const chosen = candidateFor(row);
                return (
                  <div key={row.index} className={`sync-row ${pick.include ? "" : "skipped"}`}>
                    <input
                      type="checkbox"
                      checked={pick.include}
                      onChange={(e) => setPick(row.index, { include: e.target.checked })}
                    />
                    <div className="sync-src">
                      <div className="sync-tt" title={row.source.title}>
                        {row.source.title}
                      </div>
                      <div className="sync-ar">
                        {row.source.artist} {fmtDur(row.source.duration) && `· ${fmtDur(row.source.duration)}`}
                      </div>
                    </div>
                    <span className="sync-arrow2">→</span>
                    <div className="sync-dst">
                      {chosen ? (
                        <>
                          <div className="sync-tt" title={chosen.title}>
                            {chosen.title}
                          </div>
                          <div className="sync-ar">
                            {chosen.artist} {fmtDur(chosen.duration) && `· ${fmtDur(chosen.duration)}`}
                          </div>
                        </>
                      ) : (
                        <div className="sync-ar">No match selected</div>
                      )}
                    </div>
                    <span className={`sync-badge ${CONF[row.confidence].cls}`}>{CONF[row.confidence].label}</span>
                    <button
                      className="link-btn sync-change"
                      onClick={() => setExpanded(expanded === row.index ? null : row.index)}
                    >
                      {expanded === row.index ? "close" : "change"}
                    </button>
                    {expanded === row.index && (
                      <div className="sync-alts">
                        <div className="sync-research">
                          <input
                            className="yt-input"
                            value={searchText[row.index] ?? `${row.source.artist} ${row.source.title}`}
                            onChange={(e) => setSearchText((s) => ({ ...s, [row.index]: e.target.value }))}
                            onKeyDown={(e) => e.key === "Enter" && reSearch(row.index)}
                            placeholder={`Search ${LABEL[matchDest]}…`}
                          />
                          <button
                            className="hw-btn small"
                            onClick={() => reSearch(row.index)}
                            disabled={searchBusy === row.index}
                          >
                            {searchBusy === row.index ? "…" : "Search"}
                          </button>
                        </div>
                        {(searchHits[row.index] ?? row.alternatives).map((c) => (
                          <div key={c.id} className="sync-alt-row">
                          <button
                            className={`sync-alt ${pick.id === c.id ? "active" : ""}`}
                            onClick={() => {
                              setPick(row.index, { id: c.id, include: true });
                              setExpanded(null);
                            }}
                          >
                            {c.thumbnail && <img src={c.thumbnail} alt="" />}
                            <span>
                              {c.title} <em>{c.artist}</em> {fmtDur(c.duration)}
                            </span>
                          </button>
                          {matchDest === "youtube" && c.kind === "video" && (
                            <a
                              className="sync-alt-open"
                              href={`https://www.youtube.com/watch?v=${encodeURIComponent(c.id)}`}
                              target="_blank"
                              rel="noreferrer noopener"
                              title="Listen on YouTube (new tab)"
                              aria-label={`Listen to ${c.title} on YouTube`}
                            >
                              ▶
                            </a>
                          )}
                          </div>
                        ))}
                        {(searchHits[row.index] ?? row.alternatives).length === 0 && (
                          <div className="lib-mine-msg">No results — try a different search.</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
  );
  return embedded ? (
    inner
  ) : (
    <div className="modal-backdrop" onPointerDown={onClose}>
      {inner}
    </div>
  );
}
