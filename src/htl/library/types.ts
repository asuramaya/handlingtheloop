// A track is identified by its YouTube videoId everywhere in the app. Tracks that
// originate from another catalog (Spotify, Tidal, …) carry their provenance
// anchors instead and are resolved to a playable videoId on load (see
// @htl/media resolvePlayable) — videoId may be empty until then.
export interface TrackMeta {
  videoId: string;
  title: string;
  artist: string; // uploader / channel / artist
  duration: number; // seconds
  thumbnail: string | null;
  views: number | null;
  bpm?: number | null; // filled in once analyzed on load
  key?: string | null; // Camelot code (e.g. "8B"), filled in once analyzed
  // Perceptual ENERGY, 0..1 — how hard the track hits, not how loud the file is. Derived in
  // analyze.ts from integrated loudness, high-band share and tempo, and cached in D1 alongside
  // bpm/key. This is what lets the auto-mix radio hold or shape an energy arc across a set
  // instead of walking greedily from one nearest-neighbour to the next. Absent = unanalyzed.
  energy?: number | null;
  addedAt?: number; // epoch ms, set when added to the collection
  // Cross-service anchors (present on tracks sourced from another catalog).
  isrc?: string | null; // universal recording id, used to match across services
  provider?: string; // "youtube" | "spotify" | "tidal" | "htl"
  providerId?: string | null; // the track's id within that provider
  // YouTube Music's explicit badge, carried from search (server/innertube.ts). Only ever TRUE when
  // present — no badge is not evidence of a clean cut. Ranks versions (library/songIdentity.ts).
  explicit?: boolean | null;
}

// SOFT length backstop: keeps hour-long mixes/livestreams/loops off a deck. Mirrors
// server/innertube.ts MAX_TRACK_SECONDS. No longer the "is this a song" filter — that's
// YouTube Music's typed `song` shelf now (server searchYouTube), so legit long songs load.
export const MAX_TRACK_SECONDS = 30 * 60;

export interface Playlist {
  id: string;
  name: string;
  // Membership as `trackKey`s (identity.ts), in order — the SAME identity the collection
  // dedupes on. Was raw videoIds, which meant the two layers disagreed about what "the same
  // track" is; playlistKeys.ts migrates legacy rows at every ingest boundary. The name says
  // trackKeys so a stale call site is a compile error rather than a silent id-space mismatch.
  trackKeys: string[];
  sourceListId?: string; // YouTube/Spotify playlist id this was imported from (dedup re-imports)
  sourceService?: string; // "youtube" | "spotify" | … — which service section it belongs to
  lastSynced?: number; // epoch ms of the last re-sync from the source provider
  missing?: number; // source songs with no YouTube match at the last import / re-sync (Spotify / TIDAL)
  // Spotify/TIDAL only: stable SOURCE-track key (isrc / spotifyId / artist|title) → the matched
  // track's `trackKey` (was the raw videoId; migrated with membership, and it must stay in the
  // same id space as trackKeys or re-sync dedup compares across two spaces and never matches). Lets re-sync dedup by SOURCE identity instead of the fuzzy match (which drifts
  // to a different video for the same song across runs and used to accrete duplicates forever), and
  // prune only tracks whose source row is actually gone — never manual additions. YouTube imports
  // keep one too since 2026-11-26 (each video its own match), so their re-sync spares manual adds;
  // a playlist without one prunes nothing on its next re-sync and is mapped from then on.
  sourceMatch?: Record<string, string>;
  /** Where this playlist has been SENT (Sync tab, Library → a service), per service: so sending it
   *  again adds only what is new, to the same playlist, instead of creating another. */
  pushedTo?: Partial<Record<PushService, PushTarget>>;
}

export type PushService = "youtube" | "spotify" | "tidal";
export interface PushTarget {
  playlistId: string;
  url: string;
  name: string;
  /** trackKeys already on the service playlist (also the resume point after a quota stop). */
  sent: string[];
  at: number;
}
