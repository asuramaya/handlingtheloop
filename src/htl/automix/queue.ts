import { useCallback, useRef, useState } from "react";
import type { TrackMeta } from "../library/types";
import { fetchRecommendations } from "../media/recommend";
import { fetchFeaturesByIsrcRows } from "../media/api";
import { analysisState, lookupAnalysis } from "../media/analysisStatus";
import { d1EnrichTargets, isrcEnrichTargets, patchPool } from "./poolEnrich";
import { smartSortChain, songCore } from "./mixability";
import { type Candidate, isEligible, sameSong, pickBest, preferVersions, radioSeeds, targetEnergy } from "./selector";
import type { EnergyArc, MixMode, QueueItem, QueueSource, RadioContext } from "./types";
import { trace } from "../debug/trace";

// The auto-mix queue: the ordered list of tracks the AutoMixer will play next.
//
// Fill sources:
//   - playlist: a fixed track list (optionally smart-sorted, optionally AUGMENTED
//     with provider radio when it runs low).
//   - radio: drawn from a standing POOL of candidates that the provider graph keeps stocked.
//
// The provider graph (YouTube/Tidal/YT-Music radio) is genre/vibe aware — it won't suggest
// Jeezy after Fishmans — so it is the BACKBONE of ranking; key/BPM/energy analysis refines it.
// The actual pick is `selector.ts`, which is where the weights and the reasoning live.
//
// ★ THE POOL, AND WHY THE QUEUE USED TO CHURN. The old fill fetched radio, ranked it, took eight,
// and — because a "seed change" was true every time a track started — REPLACED the entire upcoming
// tail every single song. Three network round-trips plus an analysis batch per song; the list you
// were reading rebuilt itself under you; and the AutoMixer's eager preload could be evicted
// mid-flight by a tail it no longer appeared in. It read as "the suggestions are random" even when
// each individual pick was defensible, because nothing ever stayed still long enough to be judged.
//
// Now a fill stocks a POOL of ~60 scored candidates, and the visible queue DRAWS from it, one
// track at a time, only when it runs short. Fills happen when the pool runs low — every several
// songs, not every song. The queue becomes append-mostly and stable; a candidate that sits in the
// pool keeps picking up analysis from the shared D1 cache on later fills, which is what finally
// makes the harmonic term carry real weight instead of cancelling out across the whole pool.

export interface MixQueue {
  mode: MixMode;
  current: TrackMeta | null;
  /** Upcoming tracks, each tagged with who put it there (see QueueSource). */
  upcoming: QueueItem[];
  smartSort: boolean;
  /** A loaded playlist ran out and the queue fell back to radio (seeded from what was playing).
   *  Cleared by loading a playlist, choosing Radio, or clearing. */
  playlistEnded: boolean;
  /** A radio fetch is in flight right now. */
  isFilling: () => boolean;
  augment: boolean; // playlist mode: top up with provider radio when it runs low
  setMode: (m: MixMode) => void;
  setSmartSort: (on: boolean) => void;
  setAugment: (on: boolean) => void;
  loadTracks: (tracks: TrackMeta[], opts?: { smartSort?: boolean; mode?: MixMode }) => void;
  /** Returns true when `t` was waiting in the list (it is taken out of it) — the caller then knows
   *  the set moved ALONG the suggestions rather than away from them, and keeps the rest. */
  setCurrent: (t: TrackMeta | null) => boolean | void;
  /** Fill the CURRENT track's blank title / artist / cover / duration (same song only). The live
   *  track is copied off the deck once, when it changes; a deck that learns its name later must
   *  not leave the NOW card showing the bare id. */
  fillCurrent?: (t: TrackMeta) => void;
  getCurrent: () => TrackMeta | null;
  advance: () => QueueItem | null;
  peekNext: () => QueueItem | null;
  /** Ensure the queue is topped up, given what the radio should sound like right now.
   *  Returns the next track. Passing null skips the radio entirely (playlist mode). */
  ensureNext: (ctx: RadioContext | null) => Promise<QueueItem | null>;
  /** The energy shape the radio aims for. */
  arc: EnergyArc;
  setArc: (a: EnergyArc) => void;
  /** Patch known BPM/key/ISRC onto a queued/current track (from background precompute
   *  + fingerprint identification). */
  patchAnalysis: (videoId: string, a: { bpm?: number | null; key?: string | null; isrc?: string | null; energy?: number | null }) => void;
  /** Radio mode: drop the upcoming RADIO suggestions (they were for the OLD seed) so the queue
   *  re-fills from the now-current track. Rows the user (or a playlist) put there stay. No-op in
   *  playlist mode. */
  reseedRadio: () => void;
  enqueue: (t: TrackMeta) => void;
  enqueueNext: (t: TrackMeta) => void;
  remove: (videoId: string) => void;
  reorder: (from: number, to: number) => void;
  /** Move the track with `videoId` to slot `to` — id-based so a remote's reorder lands on the
   *  RIGHT track even though its from-index was stale against the live queue. No-op if absent. */
  moveById: (videoId: string, to: number) => void;
  /** Take over an in-flight queue when this device becomes the session anchor, so the
   *  host→guest stream continues 1:1 instead of resetting to empty on handover. Preserves
   *  mode (radio keeps refilling; a fixed playlist stays fixed) and the now-playing track. */
  adopt: (tracks: TrackMeta[], cur: TrackMeta | null, m: MixMode) => void;
  clear: () => void;
}

// Ten ahead (was four): the operator performs FROM this list — "longer list maybe up to 10 ...
// its kind of a superpower when performing". The pool (60, refilled below 20) covers it.
const RADIO_MIN_AHEAD = 10; // keep at least this many tracks queued
const FILL_COOLDOWN_MS = 12_000; // don't refetch the graph more often than this
const MAX_QUEUE = 14; // cap the radio queue so it never grows unbounded
const PLAYED_CAP = 100; // remember only the last N plays — older ones can resurface
const SEED_HISTORY = 8; // recent plays kept for the artist-cooldown / repeat window
const POOL_MAX = 60; // standing candidates; a fill tops up to here
const POOL_LOW = 20; // refill when the pool drops below this — NOT every song
// Per fill, how many ISRC-carrying candidates get the free-DB lookup. Small on purpose: one
// request each, against public infrastructure, for tracks that may never play. The operator's
// framing — "if radio is suggesting 4 songs, analyze them ahead of time" — is the size of this.
const ISRC_ENRICH = 4;

/** The rows a radio refresh may NOT drop: everything except radio-drawn suggestions. A row with no
 *  source (from an older peer) is treated as the user's — losing a user's pick is the worse error. */
export function keepNonRadio(items: readonly QueueItem[]): QueueItem[] {
  return items.filter((t) => t.source !== "radio");
}

/** Tag a track with its provenance (a copy — never mutate a caller's TrackMeta). */
export function tagged(t: TrackMeta, source: QueueSource): QueueItem {
  return { ...t, source };
}

export function dedupeByVideoId(list: TrackMeta[]): TrackMeta[] {
  const seen = new Set<string>();
  const out: TrackMeta[] = [];
  for (const t of list) {
    if (!t.videoId || seen.has(t.videoId)) continue;
    seen.add(t.videoId);
    out.push(t);
  }
  return out;
}

export function useMixQueue(): MixQueue {
  // ★ RADIO IS THE DEFAULT, and "playlist" is what you opt INTO by choosing one. The old default
  // was "playlist" with an empty list, which is a contradiction the UI could not express: AUTO with
  // nothing loaded sat on a fixed, empty, never-refilling source and simply had no next track. You
  // had to know to pick "Radio" from a dropdown to get the behaviour the feature is named after.
  const [mode, setModeState] = useState<MixMode>("radio");
  const [smartSort, setSmartSortState] = useState(false);
  const [augment, setAugmentState] = useState(true); // on by default — "super smart" blend
  const [items, setItems] = useState<QueueItem[]>([]);
  const [playlistEnded, setPlaylistEndedState] = useState(false);
  const [current, setCurrentState] = useState<TrackMeta | null>(null);

  const [arc, setArcState] = useState<EnergyArc>("ride");

  const played = useRef<Set<string>>(new Set());
  // PLAY HISTORY, most-recent first. No longer the radio SEED (that is the anchor + current track
  // now — see selector.radioSeeds); this is the NEGATIVE signal: the artist-cooldown window and
  // the resurfacing penalty. A staged/preloaded deck track is never in here, so the queue still
  // cannot feed its own next pick back into its own reasoning.
  const history = useRef<TrackMeta[]>([]);
  // THE CANDIDATE POOL — standing, scored, drawn from one track at a time. See the header note.
  const poolRef = useRef<Candidate[]>([]);
  // Pool entries from BEFORE the last reseed (see reseedRadio): they must re-earn their place.
  const staleIds = useRef<Set<string> | null>(null);
  // The suggestions as they stood when the user switched to a playlist — restored, not refetched,
  // when they switch back (operator, 2026-11-05: "flipping back and forth the suggestions takes a
  // long time to load like its not caching the list properly").
  const radioStash = useRef<{ rows: QueueItem[]; pool: Candidate[]; seed: string | null } | null>(null);
  // ISRC lookups already made this session (hit or miss). The public DBs behind /api/features do not
  // grow minute to minute, and a hit is written into D1, where the pooled lookup finds it.
  const isrcTried = useRef(new Set<string>());
  // The last fill's D1 ask, for the fill trace: `unknown` = targets with no known row going in (a
  // request, or a miss still inside its TTL); `gained` = candidates that actually got a field.
  const enrichStats = useRef({ unknown: 0, gained: 0 });
  const filling = useRef(false);
  const lastFill = useRef(0);
  const lastSeed = useRef<string | null>(null); // signature of the seed SET the queue was last filled from
  const manualSeed = useRef<TrackMeta | null>(null); // a user-queued "play next" pick — the freshest seed until it plays
  const playlistLoaded = useRef(false); // a fixed playlist is the source (don't auto-refresh it)
  const itemsRef = useRef<QueueItem[]>(items);
  itemsRef.current = items;
  // EVERY write goes through here, and updates the ref SYNCHRONOUSLY. The AutoMixer reads the queue
  // through refs between renders (peekNext right after remove/advance); a functional setItems left
  // the ref stale until React re-rendered, so two calls inside one tick saw the old head.
  const write = (fn: (cur: QueueItem[]) => QueueItem[]): void => {
    const next = fn(itemsRef.current);
    if (next === itemsRef.current) return;
    itemsRef.current = next;
    setItems(next);
  };
  const playlistEndedRef = useRef(false);
  const setPlaylistEnded = (v: boolean) => {
    playlistEndedRef.current = v;
    setPlaylistEndedState(v);
  };
  // Does the radio top this queue up? Radio mode always; playlist mode only once the playlist is
  // not a fixed list any more (augment over an empty load, or the playlist ran out).
  const isDynamic = (): boolean =>
    modeRef.current === "radio" || ((augmentRef.current || playlistEndedRef.current) && !playlistLoaded.current);
  const currentRef = useRef(current);
  currentRef.current = current;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const augmentRef = useRef(augment);
  augmentRef.current = augment;
  const arcRef = useRef(arc);
  arcRef.current = arc;

  const setMode = useCallback((m: MixMode) => setModeState(m), []);
  const setAugment = useCallback((on: boolean) => setAugmentState(on), []);
  // Changing the arc changes what "fits" — drop the queued tail so the new shape takes effect on
  // the next track rather than after the four already-chosen ones have played out. The pool is
  // kept: those candidates are still valid, they just need re-scoring against the new target.
  const setArc = useCallback((a: EnergyArc) => {
    setArcState(a);
    // Only the RADIO rows go — a track the user queued is not the arc's to drop.
    if (isDynamic()) write(keepNonRadio);
  }, []);

  const setSmartSort = useCallback((on: boolean) => {
    setSmartSortState(on);
    if (on) write((cur) => smartSortChain(cur));
  }, []);

  // Patch known BPM/key onto queued/current tracks (best-effort) so the UI badges
  // and transition choices reflect real analysis instead of a neutral guess.
  const enrichAnalysis = useCallback(async (ids: string[]) => {
    const missing = ids.filter((id) => /^[\w-]{11}$/.test(id));
    if (!missing.length) return;
    const ana = await lookupAnalysis(missing);
    if (!Object.keys(ana).length) return;
    const patch = (t: TrackMeta): TrackMeta => {
      const a = ana[t.videoId];
      if (!a) return t;
      // `||`, not `??`: a key of "" is no key, and it used to survive the patch (the table shows "" as —
      // too, but the table's row comes from the library, which had the key).
      return { ...t, bpm: t.bpm || a.bpm, key: t.key || a.key, energy: t.energy ?? a.energy ?? null };
    };
    write((cur) => cur.map(patch));
    setCurrentState((c) => (c ? patch(c) : c));
  }, []);

  const loadTracks = useCallback(
    (tracks: TrackMeta[], opts?: { smartSort?: boolean; mode?: MixMode }) => {
      const sort = opts?.smartSort ?? false;
      // Leaving the suggestions for a playlist: keep them, rows and pool, to come back to.
      if (modeRef.current === "radio" && tracks.length > 0) {
        radioStash.current = { rows: itemsRef.current.filter((t) => t.source === "radio"), pool: poolRef.current, seed: lastSeed.current };
      }
      // Coming back to them: put them back as they were. The seed signature comes back too, so the
      // next ensureNext refetches only if what is playing has changed in the meantime.
      const back = tracks.length === 0 ? radioStash.current : null;
      if (tracks.length === 0) radioStash.current = null;
      played.current = new Set();
      lastFill.current = 0;
      lastSeed.current = back?.seed ?? null;
      manualSeed.current = null;
      history.current = [];
      poolRef.current = back?.pool ?? []; // a new source → the old candidates were for a different set
      playlistLoaded.current = tracks.length > 0; // a fixed playlist → don't auto-refresh it
      setSmartSortState(sort);
      // An EMPTY load is not a playlist, whatever the caller asked for — a playlist whose tracks
      // all failed to resolve, or a cleared queue, must fall back to radio rather than strand AUTO
      // on a source that can never produce a track.
      if (opts?.mode) setModeState(tracks.length === 0 ? "radio" : opts.mode);
      setPlaylistEnded(false);
      // (The playing track stays the current one: what is on the decks does not change with the
      // source, and clearing it left "Now" empty until the next track change.)
      // The user's own picks survive a source change: "Radio" from the menu (an empty load) used to
      // wipe them along with the suggestions. They stay at the front; the new source follows.
      const keep = itemsRef.current.filter((t) => t.source === "user");
      const keepIds = new Set(keep.map((t) => t.videoId));
      const rows = back
        ? back.rows.filter((t) => !keepIds.has(t.videoId) && !sameSong(t, currentRef.current))
        : (sort ? smartSortChain(tracks) : tracks.slice()).filter((t) => !keepIds.has(t.videoId)).map((t) => tagged(t, "playlist"));
      write(() => [...keep, ...rows]);
      // Fill in any missing key/BPM so smart-sort + badges are meaningful.
      void enrichAnalysis(tracks.filter((t) => t.bpm == null || t.key == null).map((t) => t.videoId));
    },
    [enrichAnalysis],
  );

  // Remember a play: it joins the dedup set (capped so an exhausted seed can refill later — an
  // unbounded played-set is what froze the queue after the first sequence) AND becomes the freshest
  // RADIO SEED at the head of `history`. A user's "play next" pick is consumed once anything plays,
  // so the seed hands back to history.
  const markPlayed = (track: TrackMeta) => {
    const id = track.videoId;
    if (!id) return;
    played.current.add(id);
    while (played.current.size > PLAYED_CAP) {
      const oldest = played.current.values().next().value as string | undefined;
      if (oldest === undefined) break;
      played.current.delete(oldest);
    }
    history.current = [track, ...history.current.filter((t) => t.videoId !== id)].slice(0, SEED_HISTORY);
    manualSeed.current = null;
  };

  // ★ WHAT IS PLAYING IS NEVER "NEXT". Loading the queue's head by hand (or another upload of
  // it) made it the live track while it stayed at the top of Up next, and AUTO then mixed S&M into
  // S&M. The moment a track goes live, every row that is the same song leaves the queue.
  const setCurrent = useCallback((t: TrackMeta | null): boolean => {
    let queued = false;
    if (t) {
      markPlayed(t);
      // Only a SUGGESTION taken from the list counts as following it. A track the user queued
      // themselves is their choice of direction: the suggestions should re-centre on it.
      queued = itemsRef.current.some((x) => sameSong(x, t) && x.source === "radio");
      write((cur) => (cur.some((x) => sameSong(x, t)) ? cur.filter((x) => !sameSong(x, t)) : cur));
    }
    setCurrentState(t);
    // ★ THE PLAYING TRACK GETS ITS KEY TOO (operator, 2026-11-24: "some songs have missing key indicator
    // but it shows up on playlist"). Only QUEUED rows were ever looked up, so a track loaded straight
    // from the library or a deck kept whatever its snapshot carried, and NOW showed — for a key the
    // server had all along. The transition preview reads the same object, so it planned without a key.
    if (t && (!t.bpm || !t.key)) void enrichAnalysis([t.videoId]);
    return queued;
  }, []);

  const fillCurrent = useCallback((t: TrackMeta) => {
    setCurrentState((c) => {
      if (!c || c.videoId !== t.videoId) return c;
      const next = {
        ...c,
        title: c.title?.trim() ? c.title : t.title,
        artist: c.artist?.trim() ? c.artist : t.artist,
        thumbnail: c.thumbnail || t.thumbnail || null,
        duration: c.duration || t.duration,
      };
      return next.title === c.title && next.artist === c.artist && next.thumbnail === c.thumbnail && next.duration === c.duration ? c : next;
    });
  }, []);
  const getCurrent = useCallback((): TrackMeta | null => currentRef.current, []);
  const isFilling = useCallback((): boolean => filling.current, []);

  const advance = useCallback((): QueueItem | null => {
    const next = itemsRef.current[0] ?? null;
    if (!next) return null;
    markPlayed(next);
    write((cur) => cur.slice(1));
    setCurrentState(next);
    return next;
  }, []);

  const peekNext = useCallback((): QueueItem | null => itemsRef.current[0] ?? null, []);

  // Merge freshly-fetched radio results into the standing pool. Relatedness is taken as a MAX
  // across seeds, never a sum: summing rewarded tracks that appear in several seeds' radios, which
  // sounds like "it fits the whole context" and is in practice "it is the popular one everyone
  // links to" — the mechanism that made the radio circle the same dozen tracks.
  const mergePool = (lists: { track: TrackMeta; rel: number; from: string }[][]): void => {
    const now = Date.now();
    const byId = new Map<string, Candidate>();
    // ★ AFTER A RESEED THE OLD POOL RE-EARNS ITS PLACE (operator, 2026-11-05: "when changing genre
    // or replacing the next song ... the suggestion engine gets stuck on the song that was
    // replaced, for example under your spell to genesis but it still wants to suggest the game and
    // 50 cent"). Each candidate carries the relatedness it had to the seed that fetched it, and the
    // pool survived reseeds, so a hip-hop pool kept outscoring a synth-pop seed's own radio. On the
    // first fill after a reseed: an old candidate the NEW seeds also returned takes the new score
    // (not the max with its old one), and one they did not return is dropped. If that fill brought
    // nothing back (offline, a failed fetch), the old pool stays, at a quarter of its weight, so a
    // change of records never empties the list.
    const stale = staleIds.current;
    const fetched = lists.reduce((n, l) => n + l.length, 0);
    if (stale) {
      staleIds.current = null;
      const seen = new Set<string>();
      for (const list of lists) for (const { track } of list) seen.add(track.videoId);
      for (const c of poolRef.current) {
        if (!stale.has(c.track.videoId)) byId.set(c.track.videoId, c);
        else if (fetched === 0) byId.set(c.track.videoId, { ...c, rel: c.rel * 0.25 });
        else if (seen.has(c.track.videoId)) byId.set(c.track.videoId, { ...c, rel: 0 }); // re-scored below
      }
    } else {
      for (const c of poolRef.current) byId.set(c.track.videoId, c);
    }
    for (const list of lists) {
      for (const { track, rel, from } of list) {
        const ex = byId.get(track.videoId);
        if (ex) {
          ex.rel = Math.max(ex.rel, rel);
          // Keep whichever copy carries more metadata (a later fill may arrive analysed).
          if (ex.track.bpm == null && track.bpm != null) ex.track = { ...ex.track, bpm: track.bpm };
          if (ex.track.key == null && track.key != null) ex.track = { ...ex.track, key: track.key };
          if (ex.track.energy == null && track.energy != null) ex.track = { ...ex.track, energy: track.energy };
        } else {
          byId.set(track.videoId, { track, rel, from, at: now });
        }
      }
    }
    // Over capacity → keep the strongest provider signals. Ties keep the OLDER entry, which has
    // had the most chances to pick up analysis.
    let out = Array.from(byId.values());
    if (out.length > POOL_MAX) {
      out = out.sort((a, b) => b.rel - a.rel || a.at - b.at).slice(0, POOL_MAX);
    }
    poolRef.current = out;
  };

  // Top the pool up with analysis the shared D1 cache already knows. Runs on every fill, over
  // candidates still missing key/BPM — the cache grows as other sessions analyse tracks, so a
  // candidate that sat in the pool unanalysed can become a fully-scoreable one later for free.
  // Asks for EVERY un-analysed candidate (see poolEnrich.ts for why there is no slice); the pooled
  // lookup answers already-answered ids without a request. The ISRC source runs whatever D1 said:
  // it used to sit behind `if no D1 hits, return`, which skipped it on exactly the fills it exists
  // for. `enrichStats` feeds the fill trace, so the D1 hit rate can be read off a live session:
  // gained / unknown. Not rows returned / ids asked, which re-counts a known row that has no energy
  // on every fill (it stays a target, is answered from the pool, and patches nothing).
  const enrichPool = async (): Promise<void> => {
    const missing = d1EnrichTargets(poolRef.current);
    const unknown = missing.filter((id) => analysisState(id) == null).length;
    const ana = missing.length ? await lookupAnalysis(missing) : {};
    enrichStats.current = { unknown, gained: patchPool(poolRef.current, ana) };
    await enrichPoolByIsrc();
  };

  // ★ THE SECOND FREE SOURCE, and the pool never asked it. D1 covers ~5% of real radio candidates
  // (measured over 8 captured pools, decision 10473743) — which is what leaves the selector's
  // key/bpm/energy weights inert on the overwhelming majority of picks. The other terms are not
  // too timid; they are IDLE.
  //
  // /api/features resolves key/BPM from the free public DBs (MusicBrainz → AcousticBrainz) for a
  // track that carries an ISRC, and it does so WITHOUT A DECODE — which is the whole reason it can
  // run speculatively over a pool. Passing `v` also makes the server write the hit into the shared
  // D1 dataset, so a miss converted here is a hit for every future session, on every device.
  //
  // Operator's rule (39dc683e): analysis is cheap and runs eagerly; STEMS are heavy and wait for a
  // load. This is the cheap half taken at its word. Note what is deliberately NOT done: the
  // decode-and-fingerprint path (useQueuePrefetch) stays pointed at the QUEUE, because that one
  // costs a full audio fetch per track and must not be spent on candidates that may never play.
  //
  // Only candidates the provider already ISRC-tagged qualify — TIDAL track radio supplies them,
  // YouTube's does not — so this is bounded by what arrives, and small.
  const enrichPoolByIsrc = async (): Promise<void> => {
    const targets = isrcEnrichTargets(poolRef.current, isrcTried.current, ISRC_ENRICH);
    if (!targets.length) return;
    // Sequential, not Promise.all: these hit third-party DBs through our own worker, and a burst
    // of parallel lookups on every fill is exactly how a free API starts refusing us.
    for (const c of targets) {
      // Marked tried only on an ANSWER. A failure (an outage, a 429 from the public DBs) is not
      // evidence these DBs have nothing, so the candidate stays eligible for a later fill.
      let f: Awaited<ReturnType<typeof fetchFeaturesByIsrcRows>>;
      try {
        f = await fetchFeaturesByIsrcRows(c.track.isrc!, c.track.videoId);
      } catch {
        continue;
      }
      isrcTried.current.add(c.track.videoId);
      if (!f || (f.bpm == null && f.key == null)) continue;
      c.track = { ...c.track, bpm: c.track.bpm ?? f.bpm, key: c.track.key ?? f.key };
    }
  };

  // Draw from the pool into the visible queue until it is RADIO_MIN_AHEAD deep. Each draw is
  // scored against the track it would actually follow — the tail of the queue, not the currently
  // playing track — so the queue is a CHAIN, and the artist/repeat window is measured backwards
  // from the insertion point rather than from now.
  const drawFromPool = (ctx: RadioContext): number => {
    let drawn = 0;
    for (let guard = 0; guard < MAX_QUEUE; guard++) {
      const items = itemsRef.current;
      if (items.length >= RADIO_MIN_AHEAD || items.length >= MAX_QUEUE) break;

      const bans = {
        played: played.current,
        ids: new Set<string>([...items.map((t) => t.videoId), currentRef.current?.videoId ?? ""]),
        cores: new Set<string>(
          [...items, currentRef.current, ctx.anchor].filter((t): t is TrackMeta => !!t).map((t) => songCore(t.title)),
        ),
        // …and no song from the queue, the decks or the recent history under ANOTHER upload.
        songs: [...items, ...(currentRef.current ? [currentRef.current] : []), ...history.current],
      };
      // One candidate per recording, the uncensored / album-audio version (selector.preferVersions).
      const eligible = preferVersions(poolRef.current.filter((c) => isEligible(c.track, bans)));
      if (!eligible.length) break;

      // Everything that will play between now and the slot being filled, nearest first.
      const nearby: TrackMeta[] = [
        ...items.slice().reverse(),
        ...(currentRef.current ? [currentRef.current] : []),
        ...history.current,
      ];
      const prev = items.length ? items[items.length - 1] : currentRef.current;
      const target = targetEnergy(ctx.arc, prev?.energy ?? 0.5, ctx.played);
      const best = pickBest(eligible, prev, {
        nearby,
        playedRecently: Array.from(played.current).reverse(),
        target,
      });
      if (!best) break;

      poolRef.current = poolRef.current.filter((c) => c.track.videoId !== best.candidate.track.videoId);
      const t = best.candidate.track;
      write((cur) => (cur.some((x) => x.videoId === t.videoId) ? cur : [...cur, tagged(t, "radio")]));
      drawn++;
      trace("automix.pick", {
        id: t.videoId,
        title: t.title.slice(0, 48),
        artist: t.artist.slice(0, 24),
        after: prev?.videoId ?? null,
        pool: poolRef.current.length,
        target: Math.round(target * 100) / 100,
        ...Object.fromEntries(Object.entries(best.parts).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
      });
    }
    return drawn;
  };

  const ensureNext = useCallback(async (ctx?: RadioContext | null): Promise<QueueItem | null> => {
    // A PLAYLIST THAT RAN OUT falls back to radio, seeded from what is playing (its last track),
    // instead of leaving AUTO with no next track and the music stopping at the end of the set.
    if (ctx && modeRef.current === "playlist" && playlistLoaded.current && itemsRef.current.length === 0) {
      playlistLoaded.current = false;
      setPlaylistEnded(true);
      lastSeed.current = null;
      trace("automix.playlistEnded", { current: ctx.current?.videoId ?? null });
    }
    if (!isDynamic() || !ctx) return itemsRef.current[0] ?? null; // a fixed playlist plays itself

    // TWO STABLE SEEDS, not a sliding window over the last three plays: the vibe anchor (decaying)
    // and what is playing. See selector.radioSeeds for why the old scheme amplified its own
    // repetition. A user's explicit "play next" pick outranks both until it plays.
    const effCtx: RadioContext = { ...ctx, arc: ctx.arc ?? arcRef.current };
    const seeds = radioSeeds(effCtx, manualSeed.current);
    if (!seeds.length) return itemsRef.current[0] ?? null;

    // The pool is refilled when it runs LOW or when the vibe genuinely moved — not once a song.
    const seedSig = seeds.map((s) => `${s.track.videoId}:${s.weight.toFixed(2)}`).join(",");
    const seedChanged = seedSig !== lastSeed.current;
    const poolLow = poolRef.current.length < POOL_LOW;
    const now = Date.now();
    if ((poolLow || seedChanged) && !filling.current && (seedChanged || now - lastFill.current >= FILL_COOLDOWN_MS)) {
      filling.current = true;
      lastFill.current = now;
      lastSeed.current = seedSig;
      try {
        const lists = await Promise.all(
          seeds.map(({ track: s, weight }) =>
            fetchRecommendations(s.videoId, {
              provider: s.provider ?? null,
              isrc: s.isrc ?? null,
              title: s.title ?? null,
              artist: s.artist ?? null,
              limit: 40, // breadth: the pool wants candidates, and one request is one round trip
            })
              // Rank within a seed's own list → relatedness, then scaled by how much that seed
              // still counts (the anchor's vote fades as the set moves on).
              .then((r) => r.map((t, i) => ({ track: t, rel: (1 - i / Math.max(1, r.length)) * weight, from: s.videoId })))
              .catch(() => [] as { track: TrackMeta; rel: number; from: string }[]),
          ),
        );
        mergePool(lists);
        await enrichPool();
        trace("automix.fill", {
          seeds: seeds.map((s) => `${s.track.videoId}@${s.weight.toFixed(2)}`).join(","),
          fetched: lists.reduce((n, l) => n + l.length, 0),
          pool: poolRef.current.length,
          analysed: poolRef.current.filter((c) => c.track.bpm != null && c.track.key != null).length,
          d1Unknown: enrichStats.current.unknown,
          d1Gained: enrichStats.current.gained,
          anchorAge: effCtx.anchorAge,
        });
      } catch {
        /* best-effort — the pool keeps whatever it had */
      } finally {
        filling.current = false;
      }
    }

    drawFromPool(effCtx);
    return itemsRef.current[0] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- all reads go through refs; the
    // helpers above close over those same refs, so this callback is genuinely stable.
  }, []);
  // Stable handle to ensureNext so a manual enqueue can trigger a refill without re-creating
  // callbacks or threading deck context through the UI (it reuses the last deck seeds).
  const ensureNextRef = useRef(ensureNext);
  ensureNextRef.current = ensureNext;

  const patchAnalysis = useCallback(
    (videoId: string, a: { bpm?: number | null; key?: string | null; isrc?: string | null; energy?: number | null }) => {
      const apply = (t: TrackMeta): TrackMeta =>
        t.videoId === videoId
          ? {
              ...t,
              bpm: t.bpm || a.bpm || null,
              key: t.key || a.key || null,
              isrc: t.isrc ?? a.isrc ?? null,
              energy: t.energy ?? a.energy ?? null,
            }
          : t;
      write((cur) => cur.map(apply));
      setCurrentState((c) => (c ? apply(c) : c));
      // The pool too: a candidate that gets analysed while it waits becomes fully scoreable, which
      // is the whole reason the pool is a standing structure rather than a per-song fetch.
      for (const c of poolRef.current) if (c.track.videoId === videoId) c.track = apply(c.track);
    },
    [],
  );

  const reseedRadio = useCallback(() => {
    // Only when dynamic — never nuke a curated playlist the user loaded.
    if (!isDynamic()) return;
    lastFill.current = 0;
    lastSeed.current = null; // force a fresh fill from the new seed on the next tick
    // The POOL survives a reseed on purpose. It is expensive to rebuild, and dropping it left a
    // dry spell every time the user changed records. Candidates from the new seed merge in and,
    // being scored against the new context, outrank the stale ones on their own merits; anything
    // that never wins is aged out by POOL_MAX.
    // Drop the manual pick as the radio SEED (suggestions re-anchor to the new deck), but KEEP
    // every row the user lined up — not just the last "play next" (the old rule), which silently
    // lost any track they had added or dragged in. Only radio suggestions are replaced.
    manualSeed.current = null;
    // The pool is kept (above), but every candidate in it now has to be fetched again by the new
    // seeds to keep its place — see mergePool.
    staleIds.current = new Set(poolRef.current.map((c) => c.track.videoId));
    write(keepNonRadio);
  }, []);

  const enqueue = useCallback((t: TrackMeta) => {
    if (sameSong(t, currentRef.current)) return; // it is playing — queueing it would mix it into itself
    // Already queued as a radio suggestion → the user just adopted it; mark it theirs.
    write((cur) =>
      cur.some((x) => x.videoId === t.videoId)
        ? cur.map((x) => (x.videoId === t.videoId ? { ...x, source: "user" as const } : x))
        : [...cur, tagged(t, "user")],
    );
  }, []);

  const enqueueNext = useCallback((t: TrackMeta) => {
    if (sameSong(t, currentRef.current)) return;
    // In dynamic radio, the manual pick becomes the FRESHEST seed: pin it at the front and
    // refill the tail to flow from it (option A — suggestions follow your pick until a deck
    // changes). In playlist mode it's just an insertion, no reseed.
    //
    // ★ …AND THE OLD SUGGESTIONS GO (operator, 2026-11-05: replacing the next song left the engine
    // "stuck on the song that was replaced"). The pick became a seed, but every suggestion drawn
    // for the old direction stayed under it, and the list only tops up when it runs short — so the
    // old direction stayed on screen. Now the radio rows are dropped (rows the user added stay) and
    // the pool has to re-earn its place from the new seeds (mergePool), exactly as on a reseed.
    write((cur) => [tagged(t, "user"), ...(isDynamic() ? keepNonRadio(cur) : cur).filter((x) => x.videoId !== t.videoId)]);
    if (isDynamic()) {
      staleIds.current = new Set(poolRef.current.map((c) => c.track.videoId));
      manualSeed.current = t;
      lastSeed.current = null; // force the refill below to reseed from the new pick
      void ensureNextRef.current();
    }
  }, []);

  const remove = useCallback((videoId: string) => {
    write((cur) => (cur.some((t) => t.videoId === videoId) ? cur.filter((t) => t.videoId !== videoId) : cur));
  }, []);

  const reorder = useCallback((from: number, to: number) => {
    write((cur) => {
      if (from < 0 || from >= cur.length || to < 0 || to >= cur.length || from === to) return cur;
      const next = cur.slice();
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }, []);

  const moveById = useCallback((videoId: string, to: number) => {
    write((cur) => {
      const from = cur.findIndex((t) => t.videoId === videoId);
      if (from < 0) return cur; // already advanced/removed under us → drop the stale move
      const dest = Math.max(0, Math.min(to, cur.length - 1));
      if (from === dest) return cur;
      const next = cur.slice();
      const [moved] = next.splice(from, 1);
      next.splice(dest, 0, moved);
      return next;
    });
  }, []);

  const adopt = useCallback((tracks: TrackMeta[], cur: TrackMeta | null, m: MixMode) => {
    played.current = new Set();
    if (cur) played.current.add(cur.videoId);
    history.current = cur ? [cur] : []; // the cooldown window restarts from the now-playing track
    poolRef.current = []; // the previous anchor's pool did not come across the handover
    lastFill.current = 0;
    lastSeed.current = null;
    manualSeed.current = null;
    // Radio keeps topping itself up from the decks; only a real fixed playlist freezes
    // auto-refresh — otherwise the adopted radio queue would never refill again.
    playlistLoaded.current = m === "playlist" && tracks.length > 0;
    setPlaylistEnded(false);
    setModeState(m);
    write(() => tracks.slice()); // rows keep whatever `source` the host's mirror carried
    setCurrentState(cur);
  }, []);

  const clear = useCallback(() => {
    setModeState("radio"); // clearing removes the playlist, so the source returns to the default
    played.current = new Set();
    history.current = [];
    poolRef.current = [];
    lastFill.current = 0;
    lastSeed.current = null;
    manualSeed.current = null;
    playlistLoaded.current = false;
    setPlaylistEnded(false);
    write(() => []);
    setCurrentState(null);
  }, []);

  return {
    mode,
    current,
    upcoming: items,
    smartSort,
    playlistEnded,
    isFilling,
    augment,
    arc,
    setArc,
    setMode,
    setSmartSort,
    setAugment,
    loadTracks,
    setCurrent,
    fillCurrent,
    getCurrent,
    advance,
    peekNext,
    ensureNext,
    patchAnalysis,
    reseedRadio,
    enqueue,
    enqueueNext,
    remove,
    reorder,
    moveById,
    adopt,
    clear,
  };
}
