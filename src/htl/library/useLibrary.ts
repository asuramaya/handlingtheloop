import { useCallback, useEffect, useState } from "react";
import { Store, migrateLegacyKey } from "../persistence";
import { canonicalizeTrack, trackKey } from "./identity";
import { migratePlaylists, type StoredPlaylist } from "./playlistKeys";
import { markSkipped, normalizeSourceMatch, SKIP_MATCH } from "./resync";
import type { Playlist, PushService, PushTarget, TrackMeta } from "./types";

// Persistent library: the collection (every track you've saved) plus playlists
// (ordered lists of videoIds). Only metadata is persisted (localStorage) —
// audio lives in the IndexedDB cache. Mirrors rekordbox's Collection +
// Playlists model.

export interface LibraryData {
  collection: TrackMeta[];
  playlists: Playlist[];
}

const store = new Store<LibraryData>("library", { collection: [], playlists: [] }, 1);
migrateLegacyKey("xxit.library.v1", store);

// THE ONE DOOR every library blob comes through, local or remote. Playlist membership used to
// be raw videoIds; migratePlaylists translates that shape to trackKeys and is idempotent, so it
// costs nothing on an already-migrated blob. It must run on BOTH ingest paths — a device still
// on the old build keeps pushing legacy-shaped playlists into the cross-device sync blob, so a
// migration wired only at load() would look correct locally and do nothing for that device.
function ingest(d: { collection?: unknown; playlists?: unknown }): LibraryData {
  const collection = Array.isArray(d.collection) ? (d.collection as TrackMeta[]) : [];
  const playlists = Array.isArray(d.playlists) ? (d.playlists as StoredPlaylist[]) : [];
  return { collection, playlists: migratePlaylists(playlists, collection) };
}

function load(): LibraryData {
  return ingest(store.get());
}

let idCounter = 0;
function newId(): string {
  idCounter += 1;
  return `pl_${Date.now().toString(36)}_${idCounter}`;
}

export interface Library {
  collection: TrackMeta[];
  playlists: Playlist[];
  addTrack: (track: TrackMeta) => void;
  removeTrack: (track: TrackMeta) => void;
  setBpm: (videoId: string, bpm: number) => void;
  setKey: (videoId: string, key: string) => void;
  createPlaylist: (name: string, sourceListId?: string, sourceService?: string) => string;
  renamePlaylist: (id: string, name: string) => void;
  deletePlaylist: (id: string) => void;
  linkSource: (id: string, sourceListId: string, sourceService?: string) => void;
  /** Keep a synced playlist as a plain local one: forget its source list (no re-sync, no service). */
  unlinkSource: (id: string) => void;
  addToPlaylist: (playlistId: string, track: TrackMeta) => void;
  /** `key` is a trackKey (identity.ts), NOT a videoId. */
  removeFromPlaylist: (playlistId: string, key: string, opts?: { byUser?: boolean }) => void;
  /** Stamp a successful sync; `missing` = source songs left without a YouTube match (omit to keep). */
  markSynced: (id: string, ts: number, missing?: number) => void;
  setSourceMatch: (id: string, sourceMatch: Record<string, string>) => void;
  /** Remember (or forget, with null) the service playlist this one was sent to. */
  setPushTarget: (id: string, service: PushService, target: PushTarget | null) => void;
  /** Replace the whole library wholesale — used by cross-device sync when it adopts a
   *  newer remote blob. Bypasses the per-op dedupe (the blob is already canonical). */
  replaceAll: (next: LibraryData) => void;
}

export function useLibrary(): Library {
  const [data, setData] = useState<LibraryData>(load);

  useEffect(() => {
    store.set(data);
  }, [data]);

  const addTrack = useCallback((track: TrackMeta) => {
    const t = canonicalizeTrack(track);
    const key = trackKey(t);
    setData((d) => {
      if (d.collection.some((x) => trackKey(x) === key)) return d;
      return {
        ...d,
        collection: [{ ...t, addedAt: Date.now() }, ...d.collection],
      };
    });
  }, []);

  // Takes the TRACK and removes by IDENTITY. It used to take a videoId and filter on
  // `t.videoId !== videoId` — the same `videoId === videoId` bug identity.ts was written to kill,
  // since every unresolved catalog track carries an empty videoId and removing one removed ALL of
  // them. An intermediate version took the videoId and looked the track back up, which still had
  // to GUESS which of several empty-id rows was meant. Passing the track removes the guess.
  const removeTrack = useCallback((track: TrackMeta) => {
    const key = trackKey(track);
    setData((d) => {
      return {
        collection: d.collection.filter((t) => trackKey(t) !== key),
        playlists: d.playlists.map((p) => ({
          ...p,
          trackKeys: p.trackKeys.filter((k) => k !== key),
        })),
      };
    });
  }, []);

  const setBpm = useCallback((videoId: string, bpm: number) => {
    setData((d) => {
      if (!d.collection.some((t) => t.videoId === videoId && t.bpm == null)) return d;
      return {
        ...d,
        collection: d.collection.map((t) =>
          t.videoId === videoId ? { ...t, bpm } : t,
        ),
      };
    });
  }, []);

  const setKey = useCallback((videoId: string, key: string) => {
    setData((d) => {
      if (!d.collection.some((t) => t.videoId === videoId && t.key == null)) return d;
      return {
        ...d,
        collection: d.collection.map((t) =>
          t.videoId === videoId ? { ...t, key } : t,
        ),
      };
    });
  }, []);

  const createPlaylist = useCallback((name: string, sourceListId?: string, sourceService?: string) => {
    const id = newId();
    setData((d) => ({
      ...d,
      playlists: [...d.playlists, { id, name: name.trim() || "New playlist", trackKeys: [], sourceListId, sourceService }],
    }));
    return id;
  }, []);

  const renamePlaylist = useCallback((id: string, name: string) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) => (p.id === id ? { ...p, name } : p)),
    }));
  }, []);

  const deletePlaylist = useCallback((id: string) => {
    setData((d) => ({ ...d, playlists: d.playlists.filter((p) => p.id !== id) }));
  }, []);

  // Link a local playlist to its source list (YouTube/Spotify) so future imports of
  // that list merge into it instead of creating a duplicate. Only sets it if unset.
  const linkSource = useCallback((id: string, sourceListId: string, sourceService?: string) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) =>
        p.id === id && !p.sourceListId ? { ...p, sourceListId, sourceService: sourceService ?? p.sourceService } : p,
      ),
    }));
  }, []);

  // ★ A SYNCED PLAYLIST CAN BE KEPT AS YOUR OWN (operator, 2026-11-16: playlists "linger even after the
  // oauth connections to spotify and tidal have been severed … nothing warns degradation"). Its tracks
  // stay; the link to the service list, the re-sync stamp and the source-match map go, so it moves to
  // PLAYLISTS and nothing tries to re-sync it.
  const unlinkSource = useCallback((id: string) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) => {
        if (p.id !== id) return p;
        const { sourceListId: _l, sourceService: _s, lastSynced: _t, sourceMatch: _m, ...rest } = p;
        return rest;
      }),
    }));
  }, []);

  // Adding to a playlist also ensures the track exists in the collection.
  const addToPlaylist = useCallback((playlistId: string, track: TrackMeta) => {
    const t = canonicalizeTrack(track);
    const key = trackKey(t);
    setData((d) => {
      const collection = d.collection.some((x) => trackKey(x) === key)
        ? d.collection
        : [{ ...t, addedAt: Date.now() }, ...d.collection];
      // Membership is compared on `trackKey` — the SAME identity the collection dedupes on
      // above, so the two layers can no longer disagree about what "already in this list" means.
      const playlists = d.playlists.map((p) =>
        p.id === playlistId && !p.trackKeys.includes(key) ? { ...p, trackKeys: [...p.trackKeys, key] } : p,
      );
      return { collection, playlists };
    });
  }, []);

  // `key` is a trackKey, not a videoId — derive it with trackKey(track) at the call site.
  // `byUser`: the user took it out (not a re-sync pruning it). In a synced playlist the source song
  // that brought it in is then marked removed, so the next re-sync does not match it and put it back.
  const removeFromPlaylist = useCallback((playlistId: string, key: string, opts?: { byUser?: boolean }) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) => {
        if (p.id !== playlistId) return p;
        const trackKeys = p.trackKeys.filter((k) => k !== key);
        if (!opts?.byUser || !p.sourceListId) return { ...p, trackKeys };
        const sourceMatch = markSkipped(normalizeSourceMatch(p.sourceMatch), key);
        // A YouTube source track IS its video, so it can be marked even where no map entry names it
        // yet (a list imported before YouTube imports kept one).
        if (p.sourceService !== "spotify" && p.sourceService !== "tidal") sourceMatch[key] = SKIP_MATCH;
        return { ...p, trackKeys, sourceMatch };
      }),
    }));
  }, []);

  // Stamp the last successful re-sync from the source provider.
  const markSynced = useCallback((id: string, ts: number, missing?: number) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) => (p.id === id ? { ...p, lastSynced: ts, ...(missing != null ? { missing } : {}) } : p)),
    }));
  }, []);

  // Record the source-track → matched-trackKey map for a synced (Spotify/TIDAL) playlist, so the
  // next re-sync dedups/prunes by SOURCE identity instead of the drifting fuzzy match.
  const setSourceMatch = useCallback((id: string, sourceMatch: Record<string, string>) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) => (p.id === id ? { ...p, sourceMatch } : p)),
    }));
  }, []);

  const setPushTarget = useCallback((id: string, service: PushService, target: PushTarget | null) => {
    setData((d) => ({
      ...d,
      playlists: d.playlists.map((p) => {
        if (p.id !== id) return p;
        const pushedTo = { ...(p.pushedTo ?? {}) };
        if (target) pushedTo[service] = target;
        else delete pushedTo[service];
        return { ...p, pushedTo };
      }),
    }));
  }, []);

  const replaceAll = useCallback((next: LibraryData) => {
    setData(ingest(next));
  }, []);

  return {
    collection: data.collection,
    playlists: data.playlists,
    addTrack,
    removeTrack,
    setBpm,
    setKey,
    createPlaylist,
    renamePlaylist,
    deletePlaylist,
    linkSource,
    unlinkSource,
    addToPlaylist,
    removeFromPlaylist,
    markSynced,
    setSourceMatch,
    setPushTarget,
    replaceAll,
  };
}
