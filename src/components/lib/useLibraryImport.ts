import { useCallback, useRef, useState } from "react";
import {
  holdRemovals,
  keepSkips,
  withoutSkipped,
  normalizeSourceMatch,
  reconcileResync,
  reconcileYouTubeResync,
  trackKey,
  resyncNeedsMatch,
  sourceTrackKey,
  type Library,
  type Playlist,
  type SourceLike,
  type TrackMeta,
} from "@htl/library";
import { fetchPlaylist } from "@htl/media";
import {
  friendlySyncError,
  syncReadSource,
  syncMatch,
  type ServicePlaylist,
  type SourceTrack,
} from "@htl/account";
import { cleanPlaylistName } from "./libraryUtils";

/** A YouTube track as a source track: it is its own match. */
const youTubeSource = (t: TrackMeta): SourceLike => ({ title: t.title, artist: t.artist, isrc: null, spotifyId: null, videoId: t.videoId });

// Navigate to a freshly imported playlist. Narrow stand-in for the panel's setView so the
// hook doesn't need the full View union.
type ViewToPlaylist = (v: { playlistId: string }) => void;

// The library's playlist import / re-sync engine: pull a YouTube or streaming-service
// playlist into the local library, matching service tracks to playable YouTube videos
// (paged to stay under the Worker subrequest cap). Owns the importing/importMsg status the
// sidebar surfaces. Behaviour identical to the inline version it replaced.
export function useLibraryImport(
  library: Library,
  setView: ViewToPlaylist,
  /** Asked before a manual re-sync removes tracks (they are listed); false keeps them as yours. */
  confirmRemoval?: (pl: Playlist, keys: string[]) => Promise<boolean>,
) {
  const [importing, setImporting] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null); // the playlist whose ⇄ resync is in flight (per-row spinner, not a global one)
  const [importMsg, setImportMsg] = useState<string | null>(null);
  // Which row the status belongs to (a source list id), so it is shown under the row you clicked
  // rather than at the foot of the sidebar.
  const [msgFor, setMsgFor] = useState<string | null>(null);
  // A one-click import that left songs unmatched offers its review (the Sync tab, on that list).
  const [reviewOffer, setReviewOffer] = useState<{ service: "spotify" | "tidal"; list: ServicePlaylist } | null>(null);
  const msgTimer = useRef<number | null>(null);
  // In-flight guard that a loop can see (the `importing` state is a stale closure inside resyncAll).
  const busy = useRef(false);

  // Set the status line. `ttl` (ms) auto-clears it — but only if it's STILL the same message, so a
  // newer status started meanwhile is never clobbered; any prior auto-clear timer is cancelled first.
  // Terminal messages (success / "kept local" / failures) pass a ttl; in-flight ones don't (they're
  // replaced by the next flash).
  const flash = useCallback((msg: string, ttl?: number) => {
    if (msgTimer.current != null) {
      clearTimeout(msgTimer.current);
      msgTimer.current = null;
    }
    setImportMsg(msg);
    if (ttl) {
      msgTimer.current = window.setTimeout(() => {
        msgTimer.current = null;
        setImportMsg((m) => (m === msg ? null : m));
      }, ttl);
    }
  }, []);

  // Match provider source-tracks to playable YouTube videos (paged to stay under the Worker
  // subrequest cap). Returns each match paired with its SOURCE row so callers can key the
  // sourceMatch map. Shared by import + re-sync.
  async function matchTracksToYouTube(
    tracks: SourceTrack[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ track: TrackMeta; source: SourceTrack }[]> {
    const matched: { track: TrackMeta; source: SourceTrack }[] = [];
    const SLICE = 15;
    for (let i = 0; i < tracks.length; i += SLICE) {
      const rows = await syncMatch("youtube", tracks.slice(i, i + SLICE), i);
      for (const r of rows) {
        // ★ NOT A "none" MATCH (2026-12-08). The Sync tab leaves those unticked — the matcher's own
        // verdict is that the best candidate is probably a different song — but this path filed them
        // anyway, so a one-click import quietly added wrong videos. They count as missing now, and
        // the shortfall offers the review where a person can pick one.
        if (r.best && r.best.kind === "video" && r.confidence !== "none") {
          matched.push({
            track: { videoId: r.best.id, title: r.best.title, artist: r.best.artist, duration: r.best.duration, thumbnail: r.best.thumbnail, views: null },
            source: r.source,
          });
        }
      }
      onProgress?.(Math.min(i + SLICE, tracks.length), tracks.length);
    }
    return matched;
  }

  // ★ ONE WAY INTO THE LIBRARY. Every import — the sidebar's one-click rows, the Sync tab's reviewed
  // import, a pasted YouTube list — files its result here, so they all link the same way, name the
  // same way and keep the same source map (operator, 2026-11-26: "clean up the sync playlist and its
  // interactions/tabs"). The map is what lets ⇄ re-sync follow each song by its SOURCE identity; the
  // Sync tab used to keep none, so the first re-sync after a reviewed import re-matched everything
  // and could add a second video beside each song fixed by hand.
  //
  // Reuses a playlist ONLY if it's the same source list, or an UNLINKED local playlist of this
  // service with the same name (the "link my local copy to its source" case). Never folds into a
  // playlist already linked to a DIFFERENT source — otherwise two distinct source playlists that
  // share a generic name ("Playlist", ".", "Untitled") collapse into one.
  function fileImport(
    service: "youtube" | "spotify" | "tidal",
    sourceListId: string,
    title: string,
    pairs: { track: TrackMeta; source: SourceLike }[],
    missing = 0,
  ): string {
    const cleanTitle = cleanPlaylistName(title);
    const sameService = (p: Playlist) => (service === "youtube" ? !p.sourceService || p.sourceService === "youtube" : p.sourceService === service);
    const existing =
      library.playlists.find((p) => p.sourceListId === sourceListId) ??
      library.playlists.find((p) => !p.sourceListId && sameService(p) && cleanPlaylistName(p.name) === cleanTitle);
    const id = existing?.id ?? library.createPlaylist(cleanTitle, sourceListId, service);
    if (existing && !existing.sourceListId) library.linkSource(existing.id, sourceListId, service);
    const map = normalizeSourceMatch(existing?.sourceMatch);
    for (const { track, source } of pairs) {
      const sk = sourceTrackKey(source);
      const k = trackKey(track); // membership id space (yt:ID), as re-sync compares
      // Re-importing a song as a DIFFERENT video (a fix made in review) replaces the one it brought
      // in before, rather than leaving both. A video the song never brought in is not touched.
      const prev = map[sk];
      if (prev && prev !== k && existing?.trackKeys.includes(prev)) library.removeFromPlaylist(id, prev);
      library.addToPlaylist(id, track);
      map[sk] = k;
    }
    library.setSourceMatch(id, map);
    library.markSynced(id, Date.now(), missing);
    return id;
  }

  // Import a streaming-service playlist INTO the library: read its tracks, match each to a
  // playable YouTube video (paged), then file the best matches into a local playlist tagged
  // with the source service so it lives under MY SPOTIFY / MY TIDAL. Auto-picks the top
  // match (use Sync for review/fixups). Provider-agnostic — Spotify and TIDAL share it.
  async function importServicePlaylist(service: "spotify" | "tidal", sp: ServicePlaylist) {
    const label = service === "tidal" ? "TIDAL" : "Spotify";
    setImporting(true);
    setMsgFor(sp.id);
    setReviewOffer(null);
    setImportMsg(`Reading “${sp.title}” from ${label}…`);
    try {
      const { name, tracks } = await syncReadSource(service, sp.id);
      if (!tracks.length) throw new Error("empty playlist");
      const matched = await matchTracksToYouTube(tracks, (done, total) =>
        setImportMsg(`Matching ${done}/${total} from ${label}…`),
      );
      if (!matched.length) throw new Error("no YouTube matches found");
      const id = fileImport(service, sp.id, name || sp.title, matched, tracks.length - matched.length);
      setView({ playlistId: id });
      // Unmatched source tracks are dropped silently otherwise — surface the shortfall so a partial
      // import (and any resulting under-count) is visible, not a mystery.
      const dropped = tracks.length - matched.length;
      if (dropped > 0) {
        setReviewOffer({ service, list: sp });
        flash(`Imported ${matched.length} of ${tracks.length} from ${label} — ${dropped} had no good YouTube match.`, 12000);
      } else setImportMsg(null);
    } catch (e) {
      flash(`${label} import failed — ${friendlySyncError((e as Error).message)}`, 6000);
    } finally {
      setImporting(false);
    }
  }

  // "and N are missing" — said once, the same way, wherever a re-sync reports its result.
  const missing = (n: number) => (n ? ` · ${n} had no good YouTube match` : "");

  // Re-sync an already-imported playlist: re-read the provider's CURRENT tracks and merge
  // any new ones into the local copy (provider playlists have no change hooks). Tracks the
  // source dropped are removed only through `settleRemovals` below, for every service (matched
  // Spotify/TIDAL ones by source key, so a re-match to another video is not a removal), and
  // never on a truncated read.
  // ★ NOTHING LEAVES A PLAYLIST WITHOUT BEING SHOWN (operator, 2026-11-26: sync cleanup). A manual ⇄
  // lists what the source dropped and asks; declined, those tracks stay as the user's own (out of the
  // source map, so they are not offered again). An automatic refresh never removes: it keeps the
  // map entries, so the next manual ⇄ asks about them.
  async function settleRemovals(
    pl: Playlist,
    removeIds: string[],
    newMap: Record<string, string>,
    oldMap: Record<string, string>,
    auto: boolean,
  ): Promise<{ remove: string[]; map: Record<string, string>; held: number; kept: number }> {
    if (!removeIds.length) return { remove: [], map: newMap, held: 0, kept: 0 };
    if (auto) return { remove: [], map: holdRemovals(newMap, oldMap, removeIds), held: removeIds.length, kept: 0 };
    const ok = confirmRemoval ? await confirmRemoval(pl, removeIds) : true;
    return ok ? { remove: removeIds, map: newMap, held: 0, kept: 0 } : { remove: [], map: newMap, held: 0, kept: removeIds.length };
  }

  /** Resolves true when the re-sync finished (changed or not), false when it failed or did not run. */
  async function resyncPlaylist(pl: Playlist, opts: { auto?: boolean } = {}): Promise<boolean> {
    const auto = !!opts.auto;
    if (!pl.sourceListId || !pl.sourceService) return false;
    if (importing || busy.current) {
      if (!auto) flash("Hang on — a sync is already running.", 2500); // don't silently swallow the click
      return false;
    }
    let ok = false;
    busy.current = true;
    const service = pl.sourceService;
    setImporting(true);
    setSyncingId(pl.id);
    setMsgFor(pl.sourceListId);
    setReviewOffer(null);
    setImportMsg(`Re-syncing “${cleanPlaylistName(pl.name)}”…`);
    try {
      // An EMPTY source read — private / deleted / region-blocked, or a transient 200 with no
      // tracks — must NEVER be read as "the playlist is now empty": that would prune a curated copy
      // to nothing. Keep what we have; a genuinely-emptied source is indistinguishable from a failed
      // read here, and not destroying local data is the safe default.
      const keptLocal = () => flash(`Couldn’t read “${cleanPlaylistName(pl.name)}” — kept your local copy.`, 4000);
      // ONE id space for the whole reconcile: membership, freshness and the sourceMatch values are
      // all trackKeys now. Mixing spaces here is what let a re-match drift to a different video and
      // accrete a duplicate — the reconciler compares strings, so it cannot notice the mismatch.
      const have = new Set(pl.trackKeys);
      let added = 0;
      let removed = 0;
      // Songs the source has that we could not find on YouTube. The IMPORT path discloses these
      // ("Imported 97 of 120 — 23 had no YouTube match"); the re-sync path used to drop them in
      // silence, so a playlist that came back "+3" was really "+3, and two you added are missing
      // and always will be" — the same silence, on the path a user repeats every week.
      let unmatched = 0;
      let held = 0; // dropped by the source, left in place by an automatic refresh
      let kept = 0; // dropped by the source, kept by the user when asked

      if (service === "youtube") {
        // Exact-id source. The fetch is BUDGETED on both server paths (signed in: 12 pages or 9 s,
        // ~600 items; public: 12 continuations or 8 s, ~1200 items — docs/sync.md), so a big
        // playlist can come back SHORT, and says so (`truncated`). Pruning against a short read would
        // delete every track past the cap — so prune ONLY when the server confirms it read the whole
        // thing. A complete read still prunes (the user may well have cleared it out) — disclosed below.
        const { tracks: fresh, truncated } = await fetchPlaylist(pl.sourceListId);
        if (!fresh.length) { keptLocal(); return false; }
        // Membership is trackKeys (yt:ID): compared against bare videoIds, as it was, nothing ever
        // matched and every re-sync reported the whole list as new ("+120" on an unchanged list).
        // And only what the SOURCE brought in is pruned — a track you added here by hand stays,
        // the same rule Spotify / TIDAL re-sync has always kept.
        const ytMap = normalizeSourceMatch(pl.sourceMatch);
        const byKey = new Map(withoutSkipped(fresh, (t) => trackKey(t), ytMap).map((t) => [trackKey(t), t] as const));
        const { newMap, addIds, removeIds } = reconcileYouTubeResync({
          oldMap: ytMap,
          currentIds: have,
          freshKeys: [...byKey.keys()],
          truncated: !!truncated,
        });
        for (const k of addIds) {
          const t = byKey.get(k);
          if (t) { library.addToPlaylist(pl.id, t); added++; }
        }
        const r = await settleRemovals(pl, removeIds, newMap, ytMap, auto);
        for (const k of r.remove) { library.removeFromPlaylist(pl.id, k); removed++; }
        held = r.held;
        kept = r.kept;
        library.setSourceMatch(pl.id, keepSkips(r.map, ytMap));
        if (truncated) {
          library.markSynced(pl.id, Date.now());
          flash(`Synced “${cleanPlaylistName(pl.name)}”: +${added} · playlist too large to read fully — nothing removed.`, 6000);
          return true; // synced, if not in full
        }
      } else if (service === "spotify" || service === "tidal") {
        // Spotify / TIDAL: fuzzy-matched. Follow each song by SOURCE identity (the sourceMatch map),
        // so a re-match that drifts to a different video keeps the song once instead of accreting a
        // duplicate, and only a song actually gone from the source is pruned.
        const { tracks: read, truncated } = await syncReadSource(service, pl.sourceListId);
        if (!read.length) { keptLocal(); return false; }
        const oldMap = normalizeSourceMatch(pl.sourceMatch); // imports before 2026-11-26 stored bare videoIds
        const sources = withoutSkipped(read, sourceTrackKey, oldMap); // songs the user took out stay out
        // Only (re)match songs we don't already carry a live video for — a carried song keeps its
        // exact video, so nothing drifts or churns. Every identity/prune DECISION below is pure and
        // unit-tested (src/htl/library/resync.ts); this just does the network and applies the result.
        const toMatch = resyncNeedsMatch(sources, sourceTrackKey, oldMap, have);
        const pairs = await matchTracksToYouTube(toMatch, (d, n) => setImportMsg(`Matching ${d}/${n}…`));
        const matched: Record<string, string> = {};
        const trackByKey = new Map<string, TrackMeta>();
        for (const { track, source } of pairs) {
          const k = trackKey(track);
          matched[sourceTrackKey(source)] = k;
          trackByKey.set(k, track);
        }
        unmatched = toMatch.length - Object.keys(matched).length;
        const { newMap, addIds, removeIds } = reconcileResync({
          oldMap,
          currentIds: have,
          sourceKeys: sources.map(sourceTrackKey),
          matched,
          truncated: !!truncated,
        });
        for (const k of addIds) {
          const t = trackByKey.get(k);
          if (t) { library.addToPlaylist(pl.id, t); added++; }
        }
        const r = await settleRemovals(pl, removeIds, newMap, oldMap, auto); // removeIds is [] on a truncated read
        for (const k of r.remove) { library.removeFromPlaylist(pl.id, k); removed++; }
        held = r.held;
        kept = r.kept;
        library.setSourceMatch(pl.id, keepSkips(r.map, oldMap));
        if (truncated) {
          // The source was too large to read in full (provider page guard) — this is NOT the whole
          // playlist, so NOTHING was pruned (a prune would delete tracks the user never removed).
          library.markSynced(pl.id, Date.now(), unmatched);
          flash(`Synced “${cleanPlaylistName(pl.name)}”: +${added}${missing(unmatched)} · playlist too large to read fully — nothing removed.`, 6000);
          return true; // synced, if not in full
        }
      } else {
        return false; // unknown service — nothing to re-sync
      }

      library.markSynced(pl.id, Date.now(), service === "youtube" ? 0 : unmatched);
      // Make removals EXPLICIT and give them time to read — a re-sync can legitimately nuke a
      // playlist (the source was emptied) and that must never be a silent surprise.
      const changed = added || removed || unmatched || held || kept;
      const summary = changed
        ? `Synced “${cleanPlaylistName(pl.name)}”: +${added}${removed ? ` · removed ${removed} no longer in the source` : ""}` +
          `${held ? ` · ${held} no longer in the source — ⇄ to review` : ""}${kept ? ` · kept ${kept} the source dropped` : ""}${missing(unmatched)}`
        : "Already up to date";
      ok = true;
      if (auto && !changed) setImportMsg(null); // a quiet refresh says nothing when nothing changed
      else flash(summary, removed || unmatched || held ? 6000 : 2500);
    } catch (e) {
      if (auto) setImportMsg(null); // a background refresh failing is not worth a red line; ⇄ says why
      else flash(`Re-sync failed — ${friendlySyncError((e as Error).message)}`, 6000);
    } finally {
      busy.current = false;
      setImporting(false);
      setSyncingId(null);
    }
    return ok;
  }

  // ★ SYNC ALL, and the daily refresh (operator, 2026-11-26: sync cleanup). One playlist at a time —
  // matching spends a shared search quota, and the status line follows each row in turn.
  // The automatic run stops at the first failure: a throttling or signed-out provider fails every
  // playlist the same way, and pressing on only digs the rate limit deeper.
  async function resyncAll(pls: Playlist[], opts: { auto?: boolean } = {}) {
    for (const pl of pls) {
      const ok = await resyncPlaylist(pl, opts);
      if (!ok && opts.auto) return;
    }
  }

  // Pull a YouTube playlist into the library. Re-importing the same source list does NOT
  // duplicate it: we reuse the existing playlist (matched by its sourceListId OR by
  // normalized name) and merge in any new tracks (addToPlaylist already dedups). The
  // "· via htl" suffix htl stamps onto playlists it syncs OUT to a service is stripped
  // here, so a playlist synced out as "X · via htl" merges back into the local "X" instead
  // of forking a copy — and that local playlist gets linked to the source so subsequent
  // clicks match directly. Throws on failure so callers can surface it (Search modal
  // inline; MY YOUTUBE sidebar toast).
  async function ingestPlaylist(listId: string, fallbackTitle: string): Promise<void> {
    const { title, tracks } = await fetchPlaylist(listId);
    if (tracks.length === 0) throw new Error("no tracks found");
    // Each video is its own source track, so the map records what the SOURCE brought in — which is
    // what lets re-sync keep a track you add to this playlist by hand.
    const id = fileImport("youtube", listId, title || fallbackTitle, tracks.map((t) => ({ track: t, source: youTubeSource(t) })));
    setView({ playlistId: id });
  }

  async function importPlaylistId(listId: string, fallbackTitle: string) {
    setImporting(true);
    setMsgFor(listId);
    setReviewOffer(null);
    setImportMsg(`Importing “${fallbackTitle}”…`);
    try {
      await ingestPlaylist(listId, fallbackTitle);
      setImportMsg(null);
    } catch (e) {
      flash(`Import failed: ${(e as Error).message}`, 6000);
    } finally {
      setImporting(false);
    }
  }

  // The status line has cleared: the review offer goes with it.
  const reviewShown = importMsg ? reviewOffer : null;
  return {
    importing,
    syncingId,
    importMsg,
    msgFor,
    reviewOffer: reviewShown,
    importServicePlaylist,
    resyncPlaylist,
    resyncAll,
    ingestPlaylist,
    importPlaylistId,
    fileImport,
  };
}
