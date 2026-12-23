import type { StemAckState } from "../htl/room/protocol";
// useSessionSync — the inbound session-sync engine: applies a host's snapshot / control intents /
// playhead ticks to THIS device's local engine (the follower side of a shared room). Lifted out of
// App.tsx so a session agent owns this file instead of contending on App. PURE RELOCATION: the
// function bodies below are sed-verbatim from App; the spine (engine/refresh) is pulled via
// useSpine, everything else arrives via `deps` destructured to the original names so the closures +
// their useCallback dep arrays are byte-identical. The 4 auto-mix bridge refs are declared in App
// (assigned by the far-below mixer) and passed in. The type-only `../App` import is erased at build
// (no runtime cycle). See htl-refactor-monoliths.
import { useCallback, useEffect, useRef } from "react";
import { fxDiffers, reconcileDeck } from "./deckApply";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { applyBoardAction } from "@htl/board/boardActions";
import { isMobileDevice, type Deck, type TrackMeta, type DeckSnapshot, type SessionSnapshot, type MixQueue } from "@htl";
import type { PadsSnapshot } from "@htl/state/session";
import { decideOwnLoad, deckStateMoved, drainAudible, fieldHeld, queueAudible, snapshotOrder, type OwnLoad, type PendingAudible, type SnapField, type TouchMap } from "@htl/room/snapshotRepair";
import type { DeckId } from "@htl/audio";
import type { Intent, TickDecks } from "@htl/room";
import {
  decideFollowTick,
  decideLoopHeal,
  decideTimedFollow,
  decideSnapshotDeck,
  decideStemConverge,
  decideTickResync,
  decideEmptyEject,
  followTrimFor,
  foldIntoLoop,
  holdsForeignTrack,
  inFlightAgeMs,
  inLocalTransportGrace,
  isAudibleDeckIntent,
  loopDelta,
  sameActiveLoop,
  shouldStartOnDecode,
  smoothFollowErr,
  timedFollowError,
  timedTickAge,
  type FollowErrState,
} from "@htl/room/sessionFollow";
import { checkScrub, scrubBegin, scrubEnd, scrubMove, scrubTailDone, SCRUB_TAIL_MS, type ScrubFlag } from "@htl/room/scrubGuard";
import { lastLocalClockAt, lastLocalMoveAt, sinceLocalLoopMs, sinceLocalTransportMs, withRemoteLoopApply } from "@htl/room/localGestures";
import { applyIntent as applyIntentTo, type ApplyOpts, type IntentEngine } from "@htl/room/applyIntent";
import { PendingDeckState, deckStateKey, pendingTarget } from "@htl/room/pendingDeckState";
import type { Settings } from "@htl/state";
import { applyDeckFxSnapshot } from "./deckFxSnapshot";
import { STEM_KEYS } from "./useStemPipeline";
import { useSpine } from "./spine";
import { event } from "@htl/debug/trace";
import { PRESS_BOARD_ID, pressLight } from "../components/hwPress";
import type { StemStatus } from "../App";
import { applyQueueIntent, type QueueTarget } from "../htl/room/queueIntent";

export interface SessionSyncDeps {
  /** Every LIVE intent from the room, before it is applied: the listener's follow-the-host view
   *  reads the host's attention from it (App/listenerFocus.ts). */
  remoteIntentRef?: { current: ((i: Intent) => void) | null };
  setStatusFor: (id: DeckId, st: StemStatus | null) => void;
  // Fill in a deck's name/artist/bpm/duration from the authoritative snapshot when ours are blank.
  // A deck can arrive on a track with no name at all (the tick-resync loads from a videoId), and
  // reconcile is the only moment that can put it right. See App/deckNameBackfill.ts.
  nameDeckFromSnapshot: (id: DeckId, d: DeckSnapshot) => void;
  loadTrackToDeck: (id: DeckId, track: TrackMeta, restore?: DeckSnapshot) => Promise<unknown>;
  loaded: Record<DeckId, string | null>;
  setCrossfade: Dispatch<SetStateAction<number>>;
  setSettings: Dispatch<SetStateAction<Settings>>;
  applyDeckStems: (deck: Deck, s: DeckSnapshot) => void;
  // Read-narrowed view of App's `latest` ref (covariant `current` → only `.loaded` is touched here).
  latest: { readonly current: { loaded: Record<DeckId, string | null> } };
  stemViewWaitTimers: MutableRefObject<Partial<Record<DeckId, ReturnType<typeof setTimeout>>>>;
  roomLoadTarget: MutableRefObject<Record<DeckId, string | null>>;
  reconciledTarget: MutableRefObject<Record<DeckId, string | null>>;
  deferDecodeRef: MutableRefObject<boolean>;
  pendingRoomLoad: MutableRefObject<Record<DeckId, { videoId: string; track: TrackMeta; restore?: DeckSnapshot } | null>>;
  loadingVid: MutableRefObject<Record<DeckId, string>>;
  homeAdoptAt: MutableRefObject<number>;
  lastSnapshotRef: MutableRefObject<SessionSnapshot | null>;
  lastTickAt: MutableRefObject<Record<DeckId, number>>;
  followSeekAt: MutableRefObject<Record<DeckId, number>>;
  resyncAt: MutableRefObject<Record<DeckId, number | null>>; // last divergence-reload attempt per deck; null = never
  resyncTries: MutableRefObject<Record<DeckId, number>>; //    consecutive attempts since this deck last landed
  loadingSince: MutableRefObject<Record<DeckId, number>>; //   the in-flight load's last sign of life (claim, chunk, decode, analysis)
  scrubbing: MutableRefObject<Record<DeckId, ScrubFlag>>; // see htl/room/scrubGuard (watchdog + cancel-safe tail)
  stemTouch: MutableRefObject<Record<DeckId, Record<string, number>>>;
  snapFollowRef: MutableRefObject<boolean>;
  followRef: MutableRefObject<boolean>;
  ensureGuestStemsRef: MutableRefObject<(id: DeckId) => void>;
  stemReqRef: MutableRefObject<(id: DeckId, model: string) => void>;
  /** The host's answer to a reqStems we sent — replaces the requester's fixed timeout with a fact.
   *  OPTIONAL deliberately: the wire half (host emits, receiver routes) lands independently of the
   *  requester-side UI wiring in App.tsx, which is being edited concurrently for the host-only
   *  separation ruling. Without it the ack is received and ignored — no regression, just the old
   *  timeout behaviour until the consumer is wired. Two agents in one file is how FxStrip.tsx lost
   *  its hunks; an optional dep is the cheap way not to need the same file at the same moment. */
  stemAckRef?: MutableRefObject<(id: DeckId, state: StemAckState, reason?: string, pct?: number) => void>;
  autoMixerControlRef: MutableRefObject<(action: "toggle" | "skip" | "mixnow" | "hold") => void>;
  /** Empty a deck (Deck.eject + App's bookkeeping): what a follower does once the anchor's deck has
   *  been empty long enough (sessionFollow.decideEmptyEject). Optional: without it a follower only pauses. */
  ejectDeck?: (id: DeckId) => void;
  mixQueueRef: MutableRefObject<MixQueue | null>;
  autoIsRemoteRef: MutableRefObject<boolean>;
  samplerApplyRef: MutableRefObject<((intent: Extract<Intent, { kind: "sample" }>, from?: string) => void) | null>;
  // ★ The snapshot-repair bridges (operator, 2026-11-11: session sync audit). OPTIONAL so this hook
  // still builds against an App that has not wired them; without them the repair runs with no
  // touch grace, no own-load exemption and no pad sync.
  /** When THIS device last changed each snapshot field (stamped by App's emit). */
  localTouch?: MutableRefObject<TouchMap>;
  /** A track this device shared (loadAndShare) that the anchor has not landed yet. */
  ownLoad?: MutableRefObject<Record<DeckId, OwnLoad | null>>;
  /** A recorded set replays its snapshots out of order (seek back) — ordering does not apply. */
  replayActiveRef?: MutableRefObject<boolean>;
  /** The sampler's pad-board bridge (assigned once useSampler exists). */
  samplerPadsRef?: MutableRefObject<{ apply: (p: PadsSnapshot | null) => void } | null>;
}

export interface SessionSync {
  runRoomLoad: (id: DeckId, videoId: string, track: TrackMeta, restore?: DeckSnapshot) => void;
  applyRoomSnapshot: (snapshot: unknown) => void;
  /** `from` = the sender (a room peer, or a presser of a recorded set): their pads are their own voices. */
  onRoomIntent: (intent: Intent, at?: number, from?: string) => void;
  onRoomTick: (decks: TickDecks) => void;
}

export function useSessionSync(deps: SessionSyncDeps): SessionSync {
  const { engine, refresh, roomRef } = useSpine();
  const {
    setStatusFor,
    nameDeckFromSnapshot,
    loadTrackToDeck,
    loaded,
    setCrossfade,
    setSettings,
    latest,
    stemViewWaitTimers,
    roomLoadTarget,
    reconciledTarget,
    deferDecodeRef,
    pendingRoomLoad,
    loadingVid,
    homeAdoptAt,
    lastSnapshotRef,
    lastTickAt,
    followSeekAt,
    resyncAt,
    resyncTries,
    loadingSince,
    scrubbing,
    stemTouch,
    snapFollowRef,
    followRef,
    ensureGuestStemsRef,
    stemReqRef,
    stemAckRef,
    autoMixerControlRef,
    mixQueueRef,
    autoIsRemoteRef,
    samplerApplyRef,
    localTouch,
    ownLoad,
    replayActiveRef,
    ejectDeck,
    samplerPadsRef,
    remoteIntentRef,
  } = deps;

  // May a snapshot overwrite `field` on deck `id` now? (our own recent edit / own shared load → no)
  const heldFor = (id: DeckId, snapVid: string | null) => {
    const now = performance.now();
    const touch = localTouch?.current[id] ?? {};
    const own = ownLoad?.current[id] ?? null;
    return (f: SnapField) => fieldHeld({ touchedAt: touch[f], now, own, snapVid, replay: !!replayActiveRef?.current });
  };

  // A received snapshot mirrors the master's set: (re)load decks whose track
  // changed (with all controls), and for an already-loaded deck mirror the master's
  // loop / cue / hot-cue STATE (absolute positions, so exact regardless of our own
  // playhead). Crossfade + zoom always track; faders + playhead arrive via intents
  // + ticks, so we don't reset them here.
  // Mirror a deck's full state from a snapshot — the initial alignment AND, since the audit of
  // 2026-11-11, the repair on every newer (rev-ordered) snapshot; an older anchor's unversioned
  // snapshot still reconciles once per videoId. Adopts CONTINUOUS controls too (tempo / pitch / levels / EQ / filter): a guest
  // must never keep a stale local tempo (e.g. +8%) that desyncs its own playback from the host
  // on join. Safe because applyRoomSnapshot only runs for non-driving followers, which have no
  // live drag of their own to fight; ongoing host changes still cross as intents. Playhead is
  // left to ticks/transport (no seek here — that would skip).
  // Per-deck token for the FX restore deferred until the worklets exist (see reconcileDeckState).
  const fxApplySeq = useRef<Partial<Record<DeckId, number>>>({});
  // The stamp of the newest snapshot applied (see snapshotOrder); meaningful only while
  // lastSnapshotRef holds one.
  const lastApplied = useRef<{ rev: number; by: string } | null>(null);
  // ANCHOR: audible intents addressed to a track still decoding here (see queueAudible).
  const pendingAudible = useRef<Record<DeckId, PendingAudible[]>>({ A: [], B: [] });
  const applyIntentRef = useRef<(intent: Intent) => void>(() => {}); // set once applyIntent exists (below)
  const reconcileDeckState = useCallback(
    (id: DeckId, d: DeckSnapshot) => {
      const deck = engine.deck(id);
      // ★ THE NAME IS PART OF THE STATE. This function applied every control field the snapshot
      // carries and walked past `name` and `artist` sitting beside them, so a deck that arrived
      // nameless — the tick-resync loads from a bare videoId — stayed nameless for the whole
      // session while its duration, BPM and key were all correct (thread 47468bb9).
      nameDeckFromSnapshot(id, d);
      // ★ FIELD BY FIELD, ONLY WHERE IT DIFFERS, NEVER OVER OUR OWN EDIT (operator, 2026-11-11:
      // session sync audit). This now runs on every NEWER snapshot, not once per videoId, so it is
      // the repair for any intent lost in a blip and for the auto-DJ's direct deck moves; see
      // reconcileDeck in App/deckApply.ts for the two rules that make that safe over a live deck.
      const held = heldFor(id, d.videoId);
      // Held: the snapshot carries the SYNC/KEY roles AND every deck's tempo/pitch, so a tempo or pitch
      // written here is the lock's own answer and must not release it (roles slice, audit 2026-11-11).
      const wrote = engine.withRolesHeld(() => reconcileDeck(deck, d, held));
      if (wrote.length) event("room.repair", { deck: id, fields: wrote.join(",") });
      // #3 self-heal: the snapshot may have lit this deck's stem cells (markRemoteStems)
      // without the host's 4-lane envelopes yet present. stemControlsReady already gates
      // the cells so they can't drive nothing, but don't leave them silently waiting —
      // arm a tell if the view still hasn't landed after a grace period (cleared in
      // onRoomStemView the instant it arrives, or once this device grows its own stems).
      if (isMobileDevice() && deck.remoteStems && !deck.stemPyramids) {
        if (stemViewWaitTimers.current[id]) clearTimeout(stemViewWaitTimers.current[id]);
        stemViewWaitTimers.current[id] = setTimeout(() => {
          stemViewWaitTimers.current[id] = undefined;
          const dk = engine.deck(id);
          if (dk.ownStems || dk.stemPyramids) return; // arrived / own stems → all good
          setStatusFor(id, { phase: "downloading", detail: "Waiting for the host's stems…" });
        }, 7000);
      }
      // The FX RACK (Delay/Reverb/Saturator…) — reconcile it too, so a track loaded via a `load`
      // intent (no restore snapshot) gets its backing effects. Without this the ECHO/VERB/SAT
      // throws fire into an empty rack (silent) on replay AND for a guest who loaded by intent.
      // Per-videoId dedupe (reconciledTarget) means this runs once per load, not over live edits.
      // BOTH halves — the master rack and the stem chains. See App/deckFxSnapshot.ts for why
      // applying only `fx` here left a late-joining listener without the host's stem chains.
      // ★ NOT BEFORE THE FX WORKLETS EXIST. At boot the stored snapshot lands before addModule()
      // has finished, so every reverb/comp in it was built as a pass-through and then rebuilt by the
      // repair — two warnings and a repair line per boot, and effects that were briefly not there.
      // Wait for the modules when they are not in yet; a per-deck token makes sure a NEWER snapshot
      // applied meanwhile is never overwritten by this older, delayed one.
      // Idempotent like the rest: an equal rack is not touched at all, and our own FX edit inside the
      // touch grace is not overwritten.
      if (held("fx") || !fxDiffers(deck, d)) return;
      const tok = (fxApplySeq.current[id] = (fxApplySeq.current[id] ?? 0) + 1);
      if (engine.fxWorkletsReady) applyDeckFxSnapshot(deck, d);
      else
        void engine
          .ensureWorklets()
          .catch(() => {}) // modules failed: apply anyway — the degrade + repair path is the fallback
          .then(() => {
            if (fxApplySeq.current[id] === tok) applyDeckFxSnapshot(engine.deck(id), d);
          });
    },
    [engine, setStatusFor, nameDeckFromSnapshot],
  );

  // Kick off a room-driven load with a SELF-HEALING dedupe guard. roomLoadTarget is set
  // optimistically (so a duplicate snapshot/intent doesn't load the same track twice), but
  // if the load fails / aborts / is superseded WITHOUT landing the track, we clear the guard
  // so the next snapshot or intent can retry — otherwise the deck stays stuck on the old
  // track and the session silently drifts out of sync.
  const runRoomLoad = useCallback(
    (id: DeckId, videoId: string, track: TrackMeta, snapRestore?: DeckSnapshot) => {
      // ★ THE SNAPSHOT'S TRANSPORT IS NOT RESTORED HERE. Its position is as old as the snapshot plus
      // the whole download and decode, and restoring it (applyDeckControls seeks it and plays) made a
      // guest joining mid-song PLAY seconds of the wrong part and then jump when the first tick
      // arrived (measured: started 2.03 s behind, seeked 84 ms later). The deck lands paused at
      // the snapshot's position; the tick follower starts it at the host's live position, and the
      // post-decode fallback below still starts it when nothing is ticking.
      const restore = snapRestore ? { ...snapRestore, playing: false } : undefined;
      roomLoadTarget.current[id] = videoId;
      reconciledTarget.current[id] = null; // re-arm the post-decode discrete-state reconcile
      // Muted passenger → don't build an audio graph (iOS OOM, bug #2). Stash the target;
      // the flush effect decodes it when this device starts rendering audio.
      if (deferDecodeRef.current) {
        pendingRoomLoad.current[id] = { videoId, track, restore };
        return;
      }
      pendingRoomLoad.current[id] = null;
      // ★ A sign of life for THIS load from the moment it is targeted (operator, 2026-11-11: session
      // sync audit): until loadTrackToDeck claims, the clock otherwise still held an older load's
      // stamp and the tick resync could read a brand-new load as stuck. See inFlightAgeMs.
      loadingSince.current[id] = performance.now();
      void loadTrackToDeck(id, track, restore)
        .catch(() => {})
        .finally(() => {
          if (roomLoadTarget.current[id] === videoId && latest.current.loaded[id] !== videoId) {
            roomLoadTarget.current[id] = null;
          }
        });
    },
    [loadTrackToDeck],
  );

  const applyRoomSnapshot = useCallback(
    (snapshot: unknown, opts?: { rebuild?: boolean }) => {
      // ★ WHY THIS IS RECORDED. "A listener does not adopt the host's board" (thread d4a56d30) cost a
      // night of guessing between three explanations — the room never held a board, the room held a
      // stale one, or the client was handed a good one and ignored it. The server now says which
      // side it was (room.ts logs every publish and catch-up with its content); this is the same
      // sentence from the client's end, so the two can be read against each other. Into the ring
      // (Settings ▸ Debug), not the console: a phone listener has no console, and that is exactly
      // the device this bug is reported on.
      if (!snapFollowRef.current) {
        event("room.snapshot", { applied: false, why: "not following" });
        return; // solo, OR a driver holding the live board → ignore catch-up snapshots
      }
      const snap = snapshot as SessionSnapshot | null;
      if (!snap || !snap.decks) {
        event("room.snapshot", { applied: false, why: snap ? "no decks" : "empty" });
        return;
      }
      // ★ NEVER AN OLDER BOARD OVER A NEWER ONE (operator, 2026-11-11: session sync audit). A
      // reconnect's request-state answers with the room's LAST STORED snapshot, and a cold room's is
      // the persisted copy from up to 10 s before; both used to re-apply crossfade, tempo range and
      // the SYNC/KEY display unconditionally. The anchor's rev orders them; a recorded set replays
      // out of order on purpose and is exempt. (lastSnapshotRef is cleared on leave, which also
      // forgets the ordering — a new session starts fresh.)
      const prevStamp = lastSnapshotRef.current ? lastApplied.current : null;
      const replaying = !!replayActiveRef?.current;
      // ★ A SEEK (or a set's first board) REBUILDS: this board replaces everything, whatever was touched
      // or loaded over it. Without this a seek inside one track left the deck's later EQ, cues and
      // chains in place, because an unversioned snapshot reconciles a track only once.
      const rebuild = replaying && !!opts?.rebuild;
      const prevSnap = replaying && !rebuild ? lastSnapshotRef.current : null;
      if (rebuild) {
        if (localTouch) localTouch.current = { A: {}, B: {}, board: {} };
        if (ownLoad) ownLoad.current = { A: null, B: null };
        placeExact.current = { A: true, B: true };
      }
      // In a replay a recorded piece is applied when the SET changed it since its last board, so a
      // heartbeat that repeats the same value never takes back what the viewer is playing with.
      const moved = (k: "song" | "takes" | "crossfade" | "tempoRange") => !prevSnap || JSON.stringify(prevSnap[k]) !== JSON.stringify(snap[k]);
      const order = replaying ? "unversioned" : snapshotOrder(snap, prevStamp);
      if (order === "stale") {
        event("room.snapshot", { applied: false, why: "stale", rev: snap.rev ?? null, lastRev: prevStamp?.rev ?? null });
        return;
      }
      if (order === "newer") lastApplied.current = { rev: snap.rev!, by: snap.by! };
      lastSnapshotRef.current = snap; // keep for the post-decode reconcile (effect below) — always the newest
      // "same" = the very board we already applied (a catch-up echo): only first-time per-deck work.
      if (order !== "same") {
        const bt = localTouch?.current.board ?? {};
        const now = performance.now();
        const heldB = (f: SnapField) => fieldHeld({ touchedAt: bt[f], now, own: null, snapVid: null, replay: replaying });
        if (!heldB("crossfade") && moved("crossfade")) {
          setCrossfade(snap.crossfade);
          engine.setCrossfade(snap.crossfade);
        }
        if (snap.tempoRange != null && !heldB("tempoRange") && moved("tempoRange")) setSettings((s) => (s.tempoRange === snap.tempoRange ? s : { ...s, tempoRange: snap.tempoRange! }));
        // ★ The SYNC/KEY roles, taken for REAL (was display-only, which inverted this device's next
        // press; operator, 2026-11-11: session sync audit). Tempo/pitch land held (reconcileDeck).
        if (snap.syncSlave !== undefined) engine.applySyncRole(snap.syncSlave);
        if (snap.keySlave !== undefined) engine.applyKeyRole(snap.keySlave);
        // The sampler pads (a joiner never got the ones assigned before it arrived).
        if (snap.pads && !replayActiveRef?.current && !heldB("pads")) samplerPadsRef?.current?.apply(snap.pads);
        // The take loops (a joiner hears the loop already playing). Held while we just touched one,
        // like the pads, so our own op in flight is not reverted by an older board.
        // The song merges by stamp (LWW): always safe to apply, nothing newer can be lost to it.
        // ★ IN A REPLAY the recorded board IS the board (docs/session-state.md): a recorded snapshot
        // REPLACES the song, so a seek back to an earlier snapshot can't keep a later one's changes
        // (a merge keeps the newest stamp). The board was set aside when the set opened.
        if (snap.song && replaying) {
          if (moved("song") && JSON.stringify(engine.studio.snapshot()) !== JSON.stringify(snap.song)) engine.studio.replaceSnapshot(snap.song);
        } else if (snap.song) engine.studio.applySnapshot(snap.song);
        if (snap.takes && !heldB("takes") && moved("takes")) {
          engine.takes.A.applySnapshot(snap.takes.A ?? null);
          engine.takes.B.applySnapshot(snap.takes.B ?? null);
        }
      }
      (["A", "B"] as DeckId[]).forEach((id) => {
        const d = snap.decks[id];
        if (!d) return;
        if (rebuild && !d.videoId && (latest.current.loaded[id] || loadingVid.current[id])) {
          ejectDeck?.(id); // the set has this deck empty here: whatever we put on it goes
          return;
        }
        // ★ OUR OWN SHARED TRACK IS NOT A DIVERGENCE. Until the anchor lands the track this device
        // shared, its board still names the old one; reading that as "load the old track" reverted
        // our own pick (see decideOwnLoad). Hold this deck until the anchor catches up.
        if (decideOwnLoad({ own: ownLoad?.current[id] ?? null, tickVid: d.videoId, loadedId: latest.current.loaded[id], now: performance.now() }) === "hold") {
          event("room.snapshot", { deck: id, action: "own-load-hold", snapVid: d.videoId ?? null });
          return;
        }
        // Load-once / reconcile-once / skip — the pure dedupe decision (see sessionFollow).
        const action = decideSnapshotDeck({
          snapVideoId: d.videoId,
          loadedId: latest.current.loaded[id],
          roomLoadTarget: roomLoadTarget.current[id],
          loadingVid: loadingVid.current[id],
          reconciledTarget: reconciledTarget.current[id],
          repair: order === "newer" || rebuild || (!!prevSnap && deckStateMoved(prevSnap.decks[id], d)),
        });
        event("room.snapshot", { deck: id, action, snapVid: d.videoId ?? null, loadedVid: latest.current.loaded[id] || null, rev: snap.rev ?? null });
        if (action === "load" && d.videoId) {
          // New track for this deck → load it ONCE (self-healing dedupe). Both decks load
          // concurrently so neither waits on the other; each is guarded so a failed decode
          // can't crash the tree. (Stem sets, not base decodes, are the iOS memory hog and
          // never run on phones — canSeparate — so concurrent base decodes are safe.) The
          // freshly-loaded track's discrete state lands via the post-decode effect.
          // Waveform zoom is LOCAL view state (not a synced control) — each device keeps its
          // own, so we don't apply snap.zoom here.
          const track: TrackMeta = {
            videoId: d.videoId,
            title: d.name,
            artist: d.artist,
            duration: d.duration,
            thumbnail: null,
            views: null,
            bpm: d.bpm,
          };
          runRoomLoad(id, d.videoId, track, d);
        } else if (action === "reconcile") {
          // Reconcile a loaded track's state: once per videoId for an unversioned snapshot, and again
          // on every newer one (the repair). Our own live edits are protected by the touch grace.
          reconcileDeckState(id, d);
          reconciledTarget.current[id] = d.videoId;
        }
      });
      homeAdoptAt.current = performance.now(); // P2: a real board was adopted (cancels a pending preVisit restore)
      refresh();
    },
    [engine, runRoomLoad, reconcileDeckState, refresh, ejectDeck],
  );

  // Once a remote-driven track finishes DECODING (loaded[id] catches up to the target),
  // apply that track's discrete state from the last snapshot — the snapshot that carried
  // it was skipped while the decode was mid-flight, so the cue/loop/hot-cues/stems/fx would
  // otherwise never land. Followers only; deduped per videoId so live intent edits after
  // aren't stomped.
  useEffect(() => {
    if (!snapFollowRef.current) return;
    const snap = lastSnapshotRef.current;
    if (!snap) return;
    let any = false;
    (["A", "B"] as DeckId[]).forEach((id) => {
      const d = snap.decks[id];
      if (d?.videoId && d.videoId === loaded[id] && reconciledTarget.current[id] !== d.videoId) {
        reconcileDeckState(id, d);
        reconciledTarget.current[id] = d.videoId;
        // Make a freshly-decoded follower actually SOUND: honor the snapshot transport.
        // Ticks also do this, but a late joiner can sit decoded-but-paused if no tick flips
        // it — so this is the FALLBACK. When the anchor IS ticking this deck, let onRoomTick
        // start playback at the LIVE position (its flip branch seeks fresh): starting here
        // from the now-stale snapshot position would get yanked forward an instant later —
        // the audible skip on join. Only start from the snapshot when no tick is driving.
        const deck = engine.deck(id);
        if (shouldStartOnDecode({ snapPlaying: d.playing, deckPlaying: deck.playing, sinceLastTickMs: performance.now() - (lastTickAt.current[id] ?? 0) })) {
          event("room.follow", { deck: id, kind: "decode-start", pos: +d.position.toFixed(2) });
          engine.resume();
          deck.seek(d.position, { exact: true }); // follow-driven: no SYNC phase snap (Deck.play)
          deck.play({ exact: true });
          followSeekAt.current[id] = performance.now();
        }
        any = true;
      }
    });
    if (any) {
      refresh();
      // ★ AND ASK FOR THE BOARD AS IT IS NOW (operator, 2026-11-11: session sync audit). Intents
      // that arrived during the decode were applied to the OLD buffer and then wiped by setBuffer's
      // loops.reset(); the snapshot used above is the newest we hold, but one may be in flight.
      // A newer answer repairs the deck; the same one is ignored (snapshotOrder "same").
      roomRef.current?.requestState();
    }
  }, [engine, loaded, reconcileDeckState, refresh]);

  // ANCHOR: the incoming track landed → apply the audible intents that were waiting for it.
  useEffect(() => {
    const now = performance.now();
    let any = false;
    (["A", "B"] as DeckId[]).forEach((id) => {
      if (!pendingAudible.current[id].length) return;
      const { apply, keep } = drainAudible(pendingAudible.current[id], loaded[id], now);
      pendingAudible.current[id] = keep;
      for (const intent of apply) {
        event("room.intent", { deck: id, kind: intent.kind, action: "action" in intent ? intent.action : null, applied: true, queued: true });
        applyIntentRef.current(intent);
        any = true;
      }
    });
    if (any) refresh();
  }, [loaded, refresh]);

  // Apply ONE control intent to the local engine — used for both inbound remote intents and our
  // own actions. Pure local effect, no network. The SWITCH lives in src/htl/room/applyIntent.ts
  // so a test can drive it: while it sat inline here, "does this gesture reach the other device
  // intact?" was a question the suite could not ask. This is the wiring, that is the behaviour.
  const applyIntent = useCallback(
    (intent: Intent, opts?: ApplyOpts, from?: string) => {
      applyIntentTo(intent, engine as unknown as IntentEngine, {
        automix: (action) => autoMixerControlRef.current(action),
        board: (deckId, id, phase, arg) => {
          // A button press on another screen: light our twin of it (hwPress.ts). Changes nothing.
          if (id === PRESS_BOARD_ID) {
            if (typeof arg === "string") pressLight(deckId, arg, phase !== "up");
            return;
          }
          applyBoardAction(engine.deck(deckId), id, phase, arg, from);
        },
        // The authority rule and the four actions live in htl/room/queueIntent.ts — pure, so the
        // "a mirroring remote must NOT apply" decision is testable instead of readable.
        queue: (q) => {
          applyQueueIntent(q, mixQueueRef.current as unknown as QueueTarget | null, { mirroring: autoIsRemoteRef.current });
        },
        sample: (s) => samplerApplyRef.current?.(s, from),
        crossfade: (v) => setCrossfade(v),
        tempoRange: (v) => setSettings((st) => (st.tempoRange === v ? st : { ...st, tempoRange: v })),
        load: (deckId, videoId, name, artist) => {
          // A co-DJ handed us a track → WE load/decode/play it (the master is the real audio
          // source). Minimal meta; loadTrackToDeck fetches + analyses by id. Dedupe vs the
          // snapshot path so we don't load it twice.
          if (videoId !== latest.current.loaded[deckId] && videoId !== roomLoadTarget.current[deckId]) {
            runRoomLoad(deckId, videoId, { videoId, title: name ?? "", artist: artist ?? "", duration: 0, thumbnail: null, views: null, bpm: null });
          }
        },
        // The 250 ms tail lives here, with the ref it guards: tick-follow must stay suppressed
        // just past the end of a remote scrub or the next tick yanks the platter back.
        // ★ Cancel-safe + watchdogged (operator, 2026-11-11: session sync audit): a tail only clears
        // the scrub it ended, and a scrub whose end is lost expires in onRoomTick. See scrubGuard.
        scrub: (deckId, active) => {
          const f = scrubbing.current[deckId];
          if (active) scrubBegin(f, performance.now(), false);
          else {
            const token = scrubEnd(f);
            setTimeout(() => scrubTailDone(f, token), SCRUB_TAIL_MS);
          }
        },
        ensureGuestStems: (deckId) => ensureGuestStemsRef.current(deckId),
        refresh,
      }, opts);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, runRoomLoad, refresh],
  );
  applyIntentRef.current = applyIntent;

  // The videoId the anchor last stamped on each deck's tick (null: none yet / an older anchor).
  const tickVid = useRef<Record<DeckId, string | null>>({ A: null, B: null });
  // When each deck's anchor tick started reading EMPTY (null = it isn't), for decideEmptyEject.
  const emptySince = useRef<Record<DeckId, number | null>>({ A: null, B: null });
  // Loop / cue / hot-cue results held for a track still loading (pendingDeckState.ts).
  const pendingDeckState = useRef(new PendingDeckState());
  // ...and applied once that track is on the deck, after the post-decode snapshot reconcile above
  // (effects run in order), so the newer intents win over the older snapshot.
  useEffect(() => {
    let any = false;
    (["A", "B"] as DeckId[]).forEach((id) => {
      for (const i of pendingDeckState.current.take(id, loaded[id])) {
        applyIntent(i, { exact: snapFollowRef.current });
        any = true;
      }
    });
    if (any) refresh();
  }, [loaded, applyIntent, refresh]);
  // Inbound control intent from a co-DJ → apply locally + repaint. Never re-emit.
  const onRoomIntent = useCallback(
    (intent: Intent, at?: number, from?: string) => {
      if (!followRef.current) return; // not following → ignore the controller's intents
      // A remote asked the audio host to make stems for a deck — handled specially (the
      // host separates + streams the view back); it's not a local control to apply.
      if (intent.kind === "reqStems") {
        stemReqRef.current(intent.deck, intent.model);
        return;
      }
      // The host's ANSWER to our reqStems. Intercepted like reqStems itself — it is a message about
      // a request's fate, not a control to apply to the board.
      if (intent.kind === "stemsAck") {
        stemAckRef?.current(intent.deck, intent.state, intent.reason, intent.pct);
        return;
      }
      // ★ Loop / cue / hot-cue RESULTS for a track this deck does not hold yet are kept for that track
      // and applied when it lands (pendingDeckState.ts); applied now they would land on the old buffer
      // and be wiped by the new one's reset (operator, 2026-11-11: session sync audit).
      if ("deck" in intent && deckStateKey(intent)) {
        const d = intent.deck;
        const target = pendingTarget({ loadedId: latest.current.loaded[d], tickVid: tickVid.current[d], roomLoadTarget: roomLoadTarget.current[d] });
        if (target && pendingDeckState.current.stash(target, intent)) {
          event("room.intent", { deck: d, kind: intent.kind, applied: false, pendingFor: target });
          return;
        }
      }
      if ("deck" in intent && isAudibleDeckIntent(intent.kind, "action" in intent ? String(intent.action) : undefined)) {
        const d = intent.deck;
        const foreign = holdsForeignTrack({ loadedId: latest.current.loaded[d], tickVid: tickVid.current[d], roomLoadTarget: roomLoadTarget.current[d] });
        event("room.intent", { deck: d, kind: intent.kind, action: "action" in intent ? intent.action : null, applied: !foreign });
        // The host's play/seek/hot-cue on a deck still holding another track would sound THAT track;
        // the tick follower starts the session's track at the live position once it lands.
        if (foreign) {
          // ★ BUT THE ANCHOR HAS NO TICK TO FOLLOW (operator, 2026-11-11: session sync audit): a
          // guest's play / seek / hot-cue press for the track the anchor is still decoding was
          // dropped here in silence. Queue it for that track; the drain effect applies it on landing.
          const target = roomLoadTarget.current[d];
          if (!snapFollowRef.current && target && target !== latest.current.loaded[d]) {
            pendingAudible.current[d] = queueAudible(pendingAudible.current[d], intent, target, performance.now());
            event("room.intent", { deck: d, kind: intent.kind, queued: true, vid: target });
          }
          return;
        }
      }
      // A peer's jog move is proof its scrub is alive (the watchdog's clock), and starts one whose
      // start was lost.
      if (intent.kind === "jog" && intent.phase === "move") scrubMove(scrubbing.current[intent.deck], performance.now(), false);
      // How long ago the sender did it (room clock), so a landed position is carried across the
      // transit (applyIntent.carried). Bounded: an outbox flush after a reconnect is old news, and the
      // tick corrects anything this does not.
      const sNow = roomRef.current?.serverNow() ?? null;
      const lateS = at != null && sNow != null ? (sNow - at) / 1000 : 0;
      remoteIntentRef?.current?.(intent);
      // A follower lands exactly where the sender did (ApplyOpts.exact); the anchor aligns a guest's press.
      applyIntent(intent, { late: lateS > 0 && lateS < 1.5 ? lateS : 0, exact: snapFollowRef.current }, from);
      if (intent.kind === "sync") setClock.current.slave = intent.slave;
      else if (intent.kind === "control" && intent.param === "tempo") setClock.current.tempo[intent.deck] = intent.value;
      refresh();
    },
    [applyIntent, refresh, remoteIntentRef],
  );

  // Inbound master playhead tick (we're a co-DJ): mirror play state + correct drift. A
  // LISTENING follower renders its own AUDIBLE stream, and a hard seek rebuilds the audio
  // source (an audible skip), so we must seek sparingly: a tick is a STALE snapshot of a
  // moving clock, so a playing follower naturally runs ~network-latency ahead of t.pos — a
  // tight threshold would seek every tick (the "skipping / drops" bug). So only correct a
  // LARGE desync while playing; align tightly only when paused (silent → no skip) and do a
  // clean catch-up seek on a play/pause flip.
  const followErr = useRef<Record<DeckId, FollowErrState | null>>({ A: null, B: null }); // smoothed timed-follow error
  // A replay's deck that must land exactly on the next tick that drives it: after a seek of the set, or
  // after the viewer moved it (see `recorded` below).
  const moveSeen = useRef<Record<DeckId, number>>({ A: 0, B: 0 }); // the viewer's last move already undone
  const loopSeen = useRef<Record<DeckId, number>>({ A: 0, B: 0 }); // …and their last loop
  const clockSeen = useRef(0); // …and their last tempo / SYNC change
  const setClock = useRef<{ tempo: Record<DeckId, number>; slave: DeckId | null }>({ tempo: { A: 0, B: 0 }, slave: null }); // the set's own
  const placeExact = useRef<Record<DeckId, boolean>>({ A: false, B: false });
  const onRoomTick = useCallback(
    (decks: TickDecks) => {
      if (!followRef.current) return; // not following → our playhead is our own
      let flipped = false;
      const now = performance.now();
      // ★ THE TRIM IS A PER-TICK OUTPUT (operator, 2026-11-11: session sync audit): only the timed
      // trim path sets one; every other path through this tick (untimed, hold, diverged, scrub, a
      // deck missing from the tick) leaves 0, applied after the loop. See sessionFollow.followTrimFor.
      const trimOut: Partial<Record<DeckId, number>> = {};
      // ★ IN A REPLAY THE SPEED IS THE SET'S TOO (see `recorded` below): a tempo or SYNC the viewer changed
      // goes back at the next tick, or the deck would drift and be pulled back every second. Not on a deck
      // they put their own track on, nor SYNC while there is one.
      if (replayActiveRef?.current) {
        const mine = (id: DeckId) => ownLoad?.current[id]?.over !== undefined && latest.current.loaded[id] === ownLoad.current[id]!.vid;
        const c = setClock.current;
        if (lastLocalClockAt() > clockSeen.current) {
          clockSeen.current = lastLocalClockAt();
          if (!mine("A") && !mine("B")) engine.applySyncRole(c.slave);
          for (const id of c.slave === "A" ? (["B", "A"] as const) : (["A", "B"] as const)) {
            if (mine(id)) continue;
            engine.applyRemoteTempo(id, c.tempo[id], c.slave === id);
            if (localTouch) delete localTouch.current[id].tempo;
          }
          flipped = true;
        } else {
          c.slave = engine.syncSlave;
          for (const id of ["A", "B"] as const) if (!mine(id)) c.tempo[id] = engine.deck(id).tempo;
        }
      }
      (["A", "B"] as DeckId[]).forEach((id) => {
        const t = decks[id];
        const deck = engine.deck(id);
        if (!t) return;
        lastTickAt.current[id] = now; // the anchor is ticking this deck (used by the join fallback)
        // Track-identity guard (the "shared board, wrong song" fix): the anchor stamps each tick
        // with the videoId it holds on this deck. If ours differs, a load was lost/failed on a
        // flaky link — DON'T drive the wrong buffer; freeze it and self-heal by reloading the
        // anchor's track (throttled; force-load defeats a stuck load-guard). Also pulls a fresh
        // snapshot so the new track's cue/loop/fx land. See sessionFollow.decideTickResync.
        const vid = t.vid;
        tickVid.current[id] = vid ?? null;
        // ★ OUR OWN SHARED LOAD FIRST (operator, 2026-11-11: session sync audit) — a separate early
        // clause, so decideTickResync's own rules are untouched. See decideOwnLoad.
        if (ownLoad) {
          const own = ownLoad.current[id];
          const ownDec = decideOwnLoad({ own, tickVid: vid, loadedId: latest.current.loaded[id], now });
          if (ownDec === "confirm" && own) {
            own.confirmedAt = now;
            event("room.resync", { deck: id, action: "own-load-confirmed", vid: own.vid });
          } else if (ownDec === "expire") {
            ownLoad.current[id] = null;
            event("room.resync", { deck: id, action: "own-load-expired", vid: own?.vid ?? null });
          } else if (ownDec === "hold") return; // our pick, not yet the anchor's → don't drive, don't reload
        }
        const loadingThis = vid != null && (roomLoadTarget.current[id] === vid || loadingVid.current[id] === vid);
        const lastResync = resyncAt.current[id];
        const resync = decideTickResync({
          tickVid: vid,
          loadedId: latest.current.loaded[id],
          // The age of the load itself, not of the last resync — "is THIS load stuck?" is a question
          // only the load can answer (ruling ab419a94). A load PARKED for a muted passenger is not in
          // flight at all (inFlightAgeMs: the 4 Hz resync storm).
          inFlightForMs: inFlightAgeMs({ loadingThis, deferred: vid != null && pendingRoomLoad.current[id]?.videoId === vid, now, since: loadingSince.current[id] }),
          sinceResyncMs: lastResync == null ? null : now - lastResync,
          attempts: resyncTries.current[id],
          roomLoadTarget: roomLoadTarget.current[id],
        });
        if (resync === "drive") resyncTries.current[id] = 0; // landed on the anchor's track → backoff resets
        else followErr.current[id] = null; // not driving → the next drive starts its smoothing over
        if (resync !== "empty") emptySince.current[id] = null;
        if (resync === "empty") {
          // …and once it has been empty long enough (at once in a replay), ours is emptied too.
          const since = (emptySince.current[id] ??= now);
          if (ejectDeck && decideEmptyEject({ loadedId: latest.current.loaded[id], emptyForMs: now - since, replay: !!replayActiveRef?.current })) {
            event("room.follow", { deck: id, kind: "eject-empty", loadedVid: latest.current.loaded[id] || null, emptyForMs: Math.round(now - since) });
            ejectDeck(id);
            flipped = true;
            return;
          }
          // The anchor's deck is EMPTY: nothing of ours should sound on it, and nothing drives it.
          if (deck.playing) {
            event("room.follow", { deck: id, kind: "silence-empty", loadedVid: latest.current.loaded[id] || null });
            deck.pause();
            flipped = true;
          }
          return;
        }
        if (resync !== "drive") {
          if (resync === "load" || resync === "force-load") {
            resyncAt.current[id] = now;
            resyncTries.current[id] += 1;
            if (resync === "force-load") {
              roomLoadTarget.current[id] = null; // defeat a stuck dedupe guard
              loadingVid.current[id] = "";
            }
            // ★ SAY THAT IT WAS THE RESYNC. This branch starts a load without emitting anything,
            // so the ring showed only `room.snapshot` lines and a reader could not tell a deck that
            // was never re-loaded from one whose snapshot load was ABORTED by a resync load here
            // (loadTrackToDeck aborts the previous load on the same deck). That ambiguity let a
            // wrong conclusion look supported twice tonight — once when I read an absence as
            // evidence, and once in Deckard's own reading of the same extract. "Which path started
            // this load" must be read, never inferred.
            event("room.resync", { deck: id, action: resync, vid: vid ?? null, loadedVid: latest.current.loaded[id] || null });
            // ★ AND LOAD IT WITH A NAME IF WE HAVE ONE. A tick carries only a videoId, so this
            // branch used to build a TrackMeta with an empty title and artist — correct audio under
            // a header reading "—" (thread 47468bb9). The last snapshot usually knows the name of
            // the very track the anchor is asking us to hold, so use it; reconcile still backfills
            // (App/deckNameBackfill.ts) for the case where no snapshot has arrived yet.
            const known = lastSnapshotRef.current?.decks[id];
            const named = known?.videoId === vid ? known : null;
            runRoomLoad(id, vid!, {
              videoId: vid!,
              title: named?.name ?? "",
              artist: named?.artist ?? "",
              duration: named?.duration ?? 0,
              thumbnail: null,
              views: null,
              bpm: named?.bpm ?? null,
            });
            roomRef.current?.requestState(); // pull the authoritative snapshot for the new track's discrete state
          }
          // …and never let it SOUND either: a track the session is not playing (see holdsForeignTrack).
          if (deck.playing && holdsForeignTrack({ loadedId: latest.current.loaded[id], tickVid: vid, roomLoadTarget: roomLoadTarget.current[id] })) {
            event("room.follow", { deck: id, kind: "silence-foreign", loadedVid: latest.current.loaded[id] || null, vid: vid ?? null });
            deck.pause();
            flipped = true;
          }
          return; // diverged → never drive this deck
        }
        // ★ "Can this deck play?", not "does it still hold the float32 mix". A phone RELEASES the mix
        // once its stems are in the worklet (releaseMixBuffer), and `!deck.buffer` then switched off
        // every follow tick for the rest of the track: a stemmed guest stopped starting, stopping and
        // catching up with the host the moment its stems landed.
        // The scrub flag expires when its end never came (scrubGuard watchdog); a peer's scrub that
        // expired also leaves our platter gripped, so let it go.
        const scrub = checkScrub(scrubbing.current[id], now, deck.grabbing);
        if (scrub === "expired") {
          event("room.follow", { deck: id, kind: "scrub-expired" });
          if (deck.grabbing) deck.scrubEnd();
        }
        if (!deck.hasLocalPcm || scrub === "active") {
          followErr.current[id] = null;
          return; // still loading, or don't fight a scrub
        }
        // ★ LOOP SELF-HEAL from the tick (decideLoopHeal): adopt the host's active loop region when
        // ours differs, leave a loop the host has left — never within a moment of our own loop gesture.
        // A REMOTE application: withRemoteLoopApply keeps any loop-edit broadcast hook silent.
        const heal = decideLoopHeal({ tickLoop: t.loop, local: deck.loopRegion(), sinceLocalLoopMs: sinceLocalLoopMs(id, now) });
        if (heal.kind !== "none") {
          event("room.follow", { deck: id, kind: "loop-heal", action: heal.kind });
          withRemoteLoopApply(() => (heal.kind === "apply" ? deck.applyLoopRegion(heal.s, heal.e, true) : deck.exitLoop()));
          followErr.current[id] = null;
          flipped = true;
        }
        // ★ A SET KEEPS ITS OWN TIME (operator, 2026-12-22: touching the board on a phone "causes problems
        // for the set playback"). Playing along may change the SOUND; where a deck is belongs to the set,
        // so a jump, drag, pause or loop of the viewer's is undone by the set's next tick.
        const recorded = !!replayActiveRef?.current;
        const movedAt = lastLocalMoveAt(id);
        if (recorded && movedAt > moveSeen.current[id]) {
          moveSeen.current[id] = movedAt;
          placeExact.current[id] = true;
        }
        // An older set's ticks don't say whether the deck loops: the viewer's own loop is left by hand.
        if (recorded && t.loop === undefined && (sinceLocalLoopMs(id, now) ?? Infinity) < now - loopSeen.current[id] && deck.loopRegion()?.active) {
          loopSeen.current[id] = now;
          withRemoteLoopApply(() => deck.exitLoop());
          flipped = true;
        }
        // …and while its recorded loop runs, compare the short way round it.
        const own = recorded && t.loop === undefined ? deck.loopRegion() : null;
        const tickLoop = t.loop ?? (own?.active ? { s: own.start, e: own.end } : null);
        const deckInLoop = sameActiveLoop(tickLoop, deck.loopRegion());
        // Our own play / pause / seek a moment ago: the anchor's tick may predate it, so no
        // start / stop / seek this tick (sessionFollow.inLocalTransportGrace).
        const graceHeld = inLocalTransportGrace(sinceLocalTransportMs(id, now), roomRef.current?.clockRtt() ?? null);
        // The drift-correction decision (see sessionFollow) → perform the named side effect.
        // A tick is a STALE snapshot of a moving clock and REAL rewinds arrive as seek INTENTS,
        // so a steady-playing follower is only ever pulled FORWARD (a lead is just latency, or a
        // momentarily-frozen suspended-mobile master clock; seeking BACK to it then replaying it
        // every grace window was the "loops a ~second forever, never catches up" bug).
        // ★ TIMED FOLLOW: a tick stamped with the room clock (DeckTick.at) and our own clock synced
        // → the host's AUDIBLE position now, our own latency, an error in both directions, glided
        // out with a speed trim or seeked when large. Otherwise (older host, clock not synced yet)
        // the untimed rules below.
        const sNow = roomRef.current?.serverNow() ?? null;
        // An age outside the sane window means OUR clock estimate is wrong (a sleep, a new route):
        // this tick is untimed rather than clamped and trusted (sessionFollow.timedTickAge).
        const age = timedTickAge(sNow, t.at);
        if (age != null) {
          const rate = t.rate && t.rate > 0 ? t.rate : deck.effectiveRate;
          const masterNow = t.playing ? t.pos + age * rate : t.pos;
          const lat = engine.audibleLatency() * rate;
          const timedIn = {
            masterPlaying: t.playing,
            deckPlaying: deck.playing,
            masterNow,
            deckPos: deck.position(),
            deckLatency: lat,
            sinceFollowSeekMs: now - followSeekAt.current[id],
            loop: tickLoop,
            deckInLoop,
          };
          // The trim acts on the error smoothed over ~1 s (TIMED_ERR_ALPHA): one tick's reading of
          // the audio clock jitters by a render quantum, and a trim chasing that wobbles the pitch.
          // A jump-sized error (a wrap, a seek) is never averaged in (smoothFollowErr).
          const { err: rawErr, target: heardTarget } = timedFollowError(timedIn);
          followErr.current[id] = smoothFollowErr(followErr.current[id], rawErr, { vid: latest.current.loaded[id], now, deckPlaying: deck.playing });
          let timed = decideTimedFollow({ ...timedIn, smoothErr: followErr.current[id]?.err });
          if (graceHeld && timed.kind !== "trim") timed = { kind: "hold" };
          if (timed.kind !== "trim" && timed.kind !== "hold") {
            followErr.current[id] = null; // a jump: start over
            if (timed.kind !== "seek") event("room.follow", { deck: id, kind: timed.kind, errMs: Math.round((deck.position() - timed.target) * 1000) });
          }
          // Every follow seek / start is EXACT: the anchor's tick says where this deck is, and a SYNC
          // phase snap against our other deck (Deck.play) would land it off target, forever.
          if (timed.kind === "start") {
            engine.resume(); // iOS starts suspended
            deck.setFollowTrim(0);
            deck.seek(timed.target, { exact: true });
            deck.play({ exact: true });
            followSeekAt.current[id] = now;
            flipped = true;
          } else if (timed.kind === "stop") {
            deck.pause();
            deck.setFollowTrim(0);
            if (Math.abs(loopDelta(deck.position(), timed.target, deckInLoop ? tickLoop : null)) > 0.05) deck.seek(timed.target, { exact: true });
            followSeekAt.current[id] = now;
            flipped = true;
          } else if (timed.kind === "seek") {
            // The error is read BEFORE the seek: read after it, it was always ~0.
            event("room.follow.seek", { deck: id, errMs: Math.round(rawErr * 1000), rttMs: roomRef.current?.clockRtt() ?? null });
            deck.setFollowTrim(0);
            deck.seek(timed.target, { exact: true });
            followSeekAt.current[id] = now;
          } else if (timed.kind === "align") {
            deck.seek(timed.target, { exact: true });
          }
          trimOut[id] = followTrimFor(timed); // the trim itself lands after the loop (trimOut)
          deck.followTick(t.playing ? heardTarget : t.pos, t.playing, t.rate);
          convergeStems();
          return;
        }
        followErr.current[id] = null; // untimed: no smoothed error survives into the next timed tick
        // Untimed, but still loop-aware: the host's position folded into its loop, and ours compared
        // the short way round when we loop the same region.
        const masterPos = foldIntoLoop(t.pos, tickLoop);
        const action = decideFollowTick({
          masterPlaying: t.playing,
          deckPlaying: deck.playing,
          deckPos: deckInLoop ? masterPos + loopDelta(deck.position(), masterPos, tickLoop) : deck.position(),
          masterPos,
          sinceFollowSeekMs: now - followSeekAt.current[id],
          recorded,
          realign: placeExact.current[id],
        });
        if (!graceHeld) placeExact.current[id] = false;
        if (action.kind !== "hold" && !graceHeld) event("room.follow", { deck: id, kind: action.kind, untimed: true, errMs: Math.round((deck.position() - masterPos) * 1000) });
        if (graceHeld) {
          // our own transport gesture is in flight: the tick may predate it (inLocalTransportGrace)
        } else if (action.kind === "start") {
          engine.resume(); // iOS starts suspended
          if (action.seek) deck.seek(masterPos, { exact: true }); // catch up cleanly BEFORE the source starts
          deck.play({ exact: true });
          followSeekAt.current[id] = now;
          flipped = true;
        } else if (action.kind === "stop") {
          deck.pause();
          if (action.seek) deck.seek(masterPos, { exact: true }); // land on the master's paused position
          followSeekAt.current[id] = now;
          flipped = true;
        } else if (action.kind === "catchup") {
          deck.seek(masterPos, { exact: true }); // genuinely behind past the grace window → pull forward, reset grace
          followSeekAt.current[id] = now;
        } else if (action.kind === "align") {
          deck.seek(masterPos, { exact: true }); // both paused → tight align is silent, no skip
        }
        convergeStems();
        // Feed the follower visual clock + the anchor's effective RATE: the waveform glides at
        // the display rate off a wall-clock extrapolation of this tick, and a listener's own
        // audio re-speeds to the host's rate so it stops drifting (the host's jog-bend /
        // sync-trim never cross as intents). See Deck.visualPosition / followTick.
        deck.followTick(masterPos, t.playing, t.rate);
        // Reliable stem-state convergence: apply the anchor's authoritative per-stem mute/
        // gain when present, but SKIP a stem we ourselves touched in the last 400 ms so our
        // own in-flight change isn't briefly stomped by a slightly-stale echo. Idempotent —
        // only repaint when a value actually moved.
        function convergeStems() {
        if (t.stems) {
          const touched = stemTouch.current[id];
          STEM_KEYS.forEach((n, i) => {
            const g = t.stems!.g[i];
            const muted = !!t.stems!.m[i];
            // Idempotent per-stem convergence with the 400 ms self-touch grace (see sessionFollow).
            const dec = decideStemConverge({
              sinceTouchMs: now - (touched[n] ?? 0),
              masterGain: g,
              masterMuted: muted,
              localLevel: deck.stemLevel(n),
              localActive: deck.stemActive(n),
            });
            if (dec.setGain) {
              deck.setStemGain(n, g!);
              flipped = true;
            }
            if (dec.setMute) {
              deck.setStemMute(n, muted);
              flipped = true;
            }
          });
          // Phone guest: if the anchor's snapshot carries a diverged stem (e.g. it was already
          // muted when we joined), materialise local stems so it's audible. No-op when nothing
          // diverged (idle session stays mix-only → the OOM fix).
          ensureGuestStemsRef.current(id);
        }
        }
      });
      (["A", "B"] as DeckId[]).forEach((id) => engine.deck(id).setFollowTrim(trimOut[id] ?? 0));
      if (flipped) refresh();
    },
    [engine, refresh, runRoomLoad],
  );

  return { runRoomLoad, applyRoomSnapshot, onRoomIntent, onRoomTick };
}
