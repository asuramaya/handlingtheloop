// STUDIO — the song: lanes of blocks on a shared timeline, and the transport that plays them
// (docs/daw-layer.md §3.2 "studio mode", stage 2). Multiplayer from its first line (operator ruling
// fab0a232: "multiplayer has to work for everything being built end to end").
//
// ★ ONE DOCUMENT, ONE MERGE RULE. Everything — lanes, blocks, AND the transport — lives in the
// arrangement CRDT (arrangement.ts): per-field last-writer-wins on server-time stamps, deletes as
// tombstones. A local edit produces ops that are applied here AND handed to the room (onOps); a
// remote edit is applied without echo; a late joiner's snapshot is the packed document, applied the
// same way. Order-free and idempotent by construction, so live ops and snapshots can arrive in any
// interleaving and every board converges.
//
// ★ THE TRANSPORT IS A FUNCTION OVER SERVER TIME (§6 I3). Play writes {playing, anchorServerMs,
// anchorTick, bpm}; every board computes the song position from ITS clockSync estimate of server
// time, so a board that hears "play" 40 ms late does not start 40 ms late — it CHASES: voices whose
// block began before now start immediately, offset into their audio.
//
// ★ READINESS NEVER GATES TIME (§6 I4). A block whose audio this board has not baked yet is silent
// for that pass; the clock does not wait for it. voiceOf() is synchronous and never blocks.
//
// Voices come from bakes (bake.ts): every board derives a block's audio from its OWN copy of the
// source track, so no audio crosses the wire. A block plays at songBpm / srcBpm (varispeed — how
// region pads already tempo-sync; BAKE_FORMAT 1 is the raw region).

import { type ClockEvent, LANE_LOOKAHEAD_MS, Scheduler, WAKE_MS } from "../clock/scheduler";
import { PPQ, bpmAt, tickAt } from "../clock/songClock";
import {
  type ArrangementDoc,
  type Op,
  type PackedDoc,
  MAX_BLOCKS,
  MAX_CLIP_NOTES,
  applyAll,
  blockCount,
  emptyDoc,
  lanes,
  packDoc,
  packNotes,
  patterns,
  type KitPad,
  type BoardPad,
  KIT_ID,
  KIT_NOTE0,
  KIT_PADS,
  kitOf,
  padLayers,
  putKitPad,
  type LaneMix,
  type LaneOut,
  putLaneOut,
  MAX_LANE_GAIN,
  type PatternView,
  putLane,
  putLaneMix,
  laneLevels,
  putLanePlay,
  putSession,
  putSceneTempo,
  TRANSPORT_ID,
  putLoop,
  loopOf,
  perfOffsetOf,
  sessionClips,
  type SessionClipView,
  sessionOf,
  type SessionSettings,
  putNote,
  unpackNotes,
  putPatternBlock,
  putRegionBlock,
  putTransport,
  regionBlocks,
  remove,
  transportOf,
  tempoAutoOf,
  type Stamp,
  unpackOps,
} from "./arrangement";
import { type Block, blockEvents, blockHitAt, blockPhase } from "./block";
import { OPEN_END, playable, type Playable } from "./playable";
import { type Groove, grooveTick, hash32, NO_GROOVE, normalizeGroove } from "./groove";
import { AUTO, type AutoParam, envelopeAt, setPoint } from "./automation";
import { normalizeWarp, quantizeOnsets, tickAtSec, warpKey, warpPieces, type WarpMarkers } from "./warp";
import { arrangementMap, setTempoPoint, splitHit, type TempoAuto, tempoCuts } from "./tempo";
import { type LoopBrace, looping, passes, posOf } from "./loop";
import { chain, launchTick, type LaunchSettings, normalizeLaunch, type PlaySetpoint, type PlayState, type Segment, segments } from "./session";
import { normalizeSource, type SourceRef } from "./source";
import { quantizeTick, TC_DEFAULT } from "../clock/timingCorrect";
import { serverMsAtTick, type SongClockState, ticksPerBar } from "../clock/songClock";

export interface StudioDeps {
  /** Room server time (ClockSync) — or performance.now() solo. The transport's time base. */
  nowServerMs: () => number;
  /** Time for edit STAMPS: server time in a room, wall clock solo (survives a reload, unlike perf). */
  stampMs: () => number;
  /** Server ms → AudioContext time at which that moment is audible (audibleCtxTime). */
  toCtxTime: (serverMs: number) => number;
  /**
   * The EARLIEST server time a voice can still be scheduled for — the moment that maps to the audio
   * context's present (plus a hair). "Now" is NOT that: the audible now is already in the past by the
   * output latency, and a voice started there is clamped and lands that late (measured: ~40 ms in a
   * headless Chromium; Bluetooth is far worse). Default: nowServerMs (tests, with no output latency).
   */
  earliestServerMs?: () => number;
  /** Sound `buf` at ctx time `at`, from `offsetSec` into it, for `durSec` of buffer time, at `rate`,
   *  through track `lane`'s mixer strip (its level, pan, mute and solo apply there, live). */
  playBuffer: (buf: AudioBuffer, at: number, offsetSec: number, durSec: number, rate: number, gain: number, lane: string, shape?: Pick<VoicePlan, "lenSec" | "steps">) => ((atCtx?: number) => void) | void;
  /** The launcher's dice (a new seed per launch). Default Math.random; tests inject their own. */
  random?: () => number;
  /** This board's baked audio for a source, or null if not (yet) baked here. Synchronous. */
  voiceOf: (source: SourceRef) => AudioBuffer | null;
  /** The source WARPED from `srcBpm` to the song's `bpm` (warp.ts) — its own pitch at the song's
   *  tempo — or null while it is being made (the clip plays varispeed meanwhile). Synchronous. */
  warpedOf?: (source: SourceRef, srcBpm: number, bpm: number, markers?: WarpMarkers) => AudioBuffer | null;
  /** Who edits — the stamp tie-breaker, and the prefix of every id this board mints. */
  author: string;
  /** LOCAL edits → the room. Never called for applied remote ops. */
  onOps?: (ops: Op[]) => void;
  /** The document changed (local or remote) — the UI re-renders. */
  onChange?: () => void;
  /** What pad `pad` sounds like right now (its slice, tempo, pitch, gain) — captured into a pad clip's
   *  kit when the pad is recorded, so the clip owns its sounds. Null = this pad cannot be recorded. */
  padSource?: (pad: number) => KitPad | null;
  lookaheadMs?: number;
  wakeMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

/** One voice to plan: `into` ticks into the content (a left-trimmed block's first hit), sounding at
 *  most `maxTicks` from the hit. */
type Hit = ClockEvent & { block: Block; maxTicks: number; into?: number; sig?: string };

/** A recording in progress (this device's: arm and record are LOCAL state, like Ableton's arm). */
interface Recording {
  lane: string;
  startTick: number;
  /** Recording into a SESSION SLOT (Ableton's session record): ticks are SONG time (linear), and the
   *  take becomes a looping clip in this slot, launched seamlessly as recording stops. */
  slot?: number;
  notes: { n: number; pad: number; tick: number; velocity: number }[];
  kit: Record<number, KitPad>;
}

/** One pad hit this device played, kept for CAPTURE whether or not anything was recording. */
interface Heard {
  n: number;
  pad: number;
  atMs: number;
  /** Where the SONG was when it sounded (null: the song was stopped). */
  songTick: number | null;
  /** Where it sat on the grid it was played against — its deck's bars (null: no running grid). */
  grid: PlayedGrid | null;
  velocity: number;
  kit: KitPad;
}

/** Where a hit sat on the grid it was played against: whose grid, the tick on it, and its tempo then. */
export interface PlayedGrid {
  key: string;
  tick: number;
  bpm?: number;
}

/** A pause this long ends a phrase: CAPTURE takes the phrase you played last, not the whole session. */
export const CAPTURE_GAP_MS = 4000;
/** The longest phrase CAPTURE keeps (its LAST bars, if you played longer). */
export const CAPTURE_MAX_BARS = 16;

/** What a clip is made of, before it lands on a track. Ticks are clip-relative. */
export interface ClipSpec {
  lengthTicks: number;
  loopTicks: number;
  notes: { pad: number; tick: number; velocity: number }[];
  kit: Record<number, KitPad>;
  name?: string;
}

/** A block lifted off the timeline — everything needed to lay it down again elsewhere. */
export type BlockCopy =
  | { kind: "audio"; lane: string; startTick: number; lengthTicks: number; loopTicks?: number; offsetTicks?: number; source: SourceRef; gain?: number; srcBpm?: number; warp?: WarpMarkers; pitch?: number }
  | { kind: "pads"; lane: string; startTick: number; lengthTicks: number; loopTicks: number; offsetTicks?: number; kit: Record<number, KitPad>; notes: string; name?: string; groove?: Groove | null };

/** One undoable gesture: what to write to put it back, and what to write to do it again. */
interface UndoEntry {
  undo: Omit<Op, "stamp">[];
  redo: Omit<Op, "stamp">[];
  /** A continuous gesture (a fader drag): later edits with the same key join this entry. */
  key?: string;
  at?: number;
}

/** How long a paused gesture still joins its undo entry (ms). */
const GESTURE_JOIN_MS = 1500;

/** How many gestures undo remembers. */
export const UNDO_DEPTH = 100;

/** Where a new clip lands. Defaults: the ARMED track (else a new one), at the playhead's bar. With
 *  `slot`, it goes into the launcher (the session) instead of onto the timeline. */
export interface ClipTarget {
  lane?: string;
  startTick?: number;
  slot?: number;
}

/** A track's launcher, as the UI shows it now. */
export interface TrackLauncher {
  /** The session clip sounding now (or that WOULD sound, with the song stopped), or null. */
  playing: string | null;
  /** A change waiting for its launch line: a clip id, "stop", "arr" (back to the arrangement), or null. */
  queued: string | null;
  /** The track is playing its ARRANGEMENT (not overridden by the launcher). */
  arrangement: boolean;
  /** Where the playing clip's loop is, 0..1 (for a progress ring), or null. */
  progress: number | null;
}

/** How far ahead PLAY anchors the song: every board whose message arrives within this starts
 *  sample-aligned, with nothing to chase. Covers output latency plus a typical room round trip. */
export const PLAY_LEAD_MS = 150;

export class Studio {
  private docState: ArrangementDoc = emptyDoc();
  private lastStamp = 0;
  private seq = 0;
  private readonly scheduler: Scheduler<Hit>;
  private readonly lookahead: number;
  /** Voices sounding or queued, by hit id: so a re-plan neither doubles nor strands them. */
  private readonly voices = new Map<string, Voice>();
  /** Views of the document, computed once per document version (the scheduler reads them every wake). */
  private cache: { doc: ArrangementDoc; lanes?: ReturnType<typeof lanes>; blocks?: Block[]; patterns?: PatternView[]; session?: SessionClipView[]; settings?: SessionSettings } = { doc: emptyDoc() };
  /** ARRANGEMENT RECORD in progress (local, like Ableton's): each track's setpoints as they arrived. */
  private arrRec: { from: number; hist: Map<string, { t: number; play: PlaySetpoint | null }[]> } | null = null;
  private transportSig = "";
  private rateSig = "";
  private armedLane: string | null = null;
  private rec: Recording | null = null;
  private recSeq = 0;
  private heard: Heard[] = [];
  /** This board's own edits, undoable: each entry is the setpoints that put things back. */
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  /** Inside batch(): edits join this one entry instead of making their own. */
  private batching: UndoEntry | null = null;

  constructor(private readonly d: StudioDeps) {
    this.lookahead = d.lookaheadMs ?? LANE_LOOKAHEAD_MS;
    this.scheduler = new Scheduler<Hit>({
      nowServerMs: d.nowServerMs,
      toCtxTime: d.toCtxTime,
      state: () => this.clock,
      events: () => (this.flushOverdub(false), this.hits()),
      // A hit the CHASE already voiced (it was under the playhead when the transport moved) is not
      // voiced again: the chase and the scheduler both see a hit that starts exactly now.
      fire: (h, ctxTime, serverMs) => (this.voices.has(h.id) ? undefined : this.voice(h, ctxTime, serverMs, 0)),
      lookaheadMs: this.lookahead,
      wakeMs: d.wakeMs ?? WAKE_MS,
      setInterval: d.setInterval,
      clearInterval: d.clearInterval,
    });
  }

  // ── reading ────────────────────────────────────────────────────────────────────────────────────

  get doc(): ArrangementDoc {
    return this.docState;
  }
  get clock() {
    return transportOf(this.docState);
  }
  /** The tempo NOW (a scene's tempo takes over at its line). */
  get bpm(): number {
    const c = this.clock;
    return bpmAt(c, Math.max(0, tickAt(c, this.d.nowServerMs())));
  }
  get lanes() {
    return this.view("lanes", () => lanes(this.docState));
  }
  /** Audio clips on the timeline. */
  get blocks(): Block[] {
    return this.view("blocks", () => regionBlocks(this.docState));
  }
  /** Pad clips (pattern blocks) on the timeline, with their notes and kits. */
  get patterns(): PatternView[] {
    return this.view("patterns", () => patterns(this.docState));
  }
  /** Clips in the launcher's slots (the SESSION). */
  get sessionClips(): SessionClipView[] {
    return this.view("session", () => sessionClips(this.docState));
  }
  /** The launcher's settings: scene rows, global launch quantization (ticks; a bar by default). */
  get session(): SessionSettings & { quantTicks: number } {
    const st = this.view("settings", () => sessionOf(this.docState));
    return { ...st, quantTicks: st.quant ?? ticksPerBar(this.clock.timeSig) };
  }

  private view<K extends "lanes" | "blocks" | "patterns" | "session" | "settings">(k: K, f: () => NonNullable<Studio["cache"][K]>): NonNullable<Studio["cache"][K]> {
    if (this.cache.doc !== this.docState) this.cache = { doc: this.docState };
    return (this.cache[k] ??= f()) as NonNullable<Studio["cache"][K]>;
  }
  /** The track this device records into (Ableton's arm; local, not song data). */
  get armed(): string | null {
    return this.armedLane && this.lanes.some((l) => l.id === this.armedLane) ? this.armedLane : null;
  }
  get recording(): boolean {
    return this.rec !== null;
  }
  /** Where the recording started (for drawing the clip growing), or null. */
  get recordingFrom(): number | null {
    return this.rec?.startTick ?? null;
  }
  /** No blocks and no clips yet. */
  get isEmpty(): boolean {
    return this.blocks.length === 0 && this.patterns.length === 0;
  }
  /** How many hits CAPTURE would take now (the last phrase you played) — 0 = nothing to capture. */
  get captured(): number {
    return this.phrase().length;
  }
  /** The ARRANGEMENT position now, in ticks (it wraps inside the loop brace). */
  get positionTick(): number {
    return this.posAt(this.d.nowServerMs());
  }
  /** The arrangement loop (Ableton's loop brace), or null if none was ever set. */
  get loop(): LoopBrace | null {
    return loopOf(this.docState);
  }
  /** Performance time − song time (constant between transport anchors). */
  get perfOffset(): number {
    return perfOffsetOf(this.docState);
  }
  /** Every distinct source the song needs — what the bake layer should warm. */
  get sources(): SourceRef[] {
    const seen = new Set<string>();
    const out: SourceRef[] = [];
    const add = (src: SourceRef) => {
      const k = JSON.stringify(src);
      if (!seen.has(k)) (seen.add(k), out.push(src));
    };
    for (const b of this.blocks) add(b.source);
    for (const p of this.patterns) for (const kp of Object.values(p.kit)) add(kp.source);
    for (const p of Object.values(this.kit)) for (const l of padLayers(p)) add(l.source);
    for (const c of this.sessionClips) {
      if (c.kind === "audio") add(c.source);
      else for (const kp of Object.values(c.kit)) add(kp.source);
    }
    return out;
  }

  // ── transport (local) ──────────────────────────────────────────────────────────────────────────

  play(fromTick?: number, opts: { countInMs?: number } = {}): void {
    // A COUNT-IN starts the transport that much later: the anchor sits in the future, and until then
    // the clock reads the bars before it (the metronome counts them).
    const at = this.earliest() + PLAY_LEAD_MS + Math.max(0, opts.countInMs ?? 0);
    let tick = fromTick ?? this.positionTick;
    // LOOP ON and the playhead already PAST the brace: playing from there would never loop (and is often
    // silence — found making a beat, 2026-12-01: loop set, ▶, nothing). Start at the brace instead.
    const lp = this.loop;
    if (fromTick === undefined && lp?.on && lp.end > lp.start && tick >= lp.end) tick = lp.start;
    this.edit(this.anchorOps(this.stamp(), { playing: true, atMs: at, tick }));
  }
  /**
   * STOP. The playhead stays where it stopped (in the brace, if looping). Launched clips stop too
   * (Ableton): their tracks stay the launcher's — silent — until Back to Arrangement.
   */
  stop(): void {
    if (this.od) this.stopOverdub();
    if (this.rec) this.stopRecording();
    if (this.arrRec) this.stopArrangementRecord();
    const now = this.d.nowServerMs();
    const stamp = this.stamp();
    const P = this.perfAt(now);
    const ops = this.anchorOps(stamp, { playing: false, atMs: now, tick: this.posAt(now) });
    for (const l of this.lanes) {
      const st = this.trackState(l.id);
      if (st.playing || (st.queued && st.queued !== "arr" && st.queued !== "stop")) ops.push(...putLanePlay(l.id, stamp, chain({ clip: null, at: P, origin: P, seed: 0 }, l.play, P)));
    }
    this.edit(ops);
  }
  seek(tick: number): void {
    // While playing, the jump lands PLAY_LEAD_MS out, like a start, so every board makes it together.
    const at = this.clock.playing ? this.earliest() + PLAY_LEAD_MS : this.d.nowServerMs();
    this.edit(this.anchorOps(this.stamp(), { playing: this.clock.playing, atMs: at, tick: Math.max(0, tick) }));
  }
  setTempo(bpm: number): void {
    const now = this.d.nowServerMs();
    const stamp = this.stamp();
    // Re-anchored at now, so the playhead does not jump: only the rate from here on changes. A hand on
    // the tempo OVERRIDES the arrangement's tempo points, for the room (Live's Re-Enable lights up).
    this.edit([...this.anchorOps(stamp, { playing: this.clock.playing, atMs: now, tick: this.posAt(now), bpm }), ...(this.tempoAutomated ? [this.tempoOffOp(stamp, true)] : [])]);
  }

  // ── ARRANGEMENT TEMPO (tempo.ts): tempo points on bar lines, overridable like any automation ─────

  /** The EXPORT's time axis: the arrangement's tempo points (unless overridden: then the tempo now),
   *  never unrolled through the loop brace — the file is the arrangement, start to end. */
  get exportClock(): Pick<SongClockState, "timeSig" | "tempoMap"> {
    const c = this.clock;
    const pts = this.tempoAutomated ? this.tempoPoints : null;
    return { timeSig: c.timeSig, tempoMap: pts ? arrangementMap(pts, ticksPerBar(c.timeSig)) : [{ bar: 0, bpm: this.bpm }] };
  }

  /** The song's tempo points ([] = none: one tempo). */
  // ── THE KIT (arrangement.ts): the board's 8×16 pads, song data ─────────────────────────────────
  /** The kit: pad index (0–127) → its sound. */
  get kit(): Record<number, BoardPad> {
    return kitOf(this.docState);
  }
  /** Load kit pad `i` with a sound (null empties it). An edit: the room gets it, undo takes it back. */
  loadPad(i: number, pad: BoardPad | null, gesture?: string): void {
    if (!(i >= 0 && i < KIT_PADS)) return;
    this.edit(putKitPad(this.stamp(), i, pad), true, gesture);
  }
  /** The first empty kit pad at or after `from` (null: the kit is full). */
  freePad(from = 0): number | null {
    const k = this.kit;
    for (let j = 0; j < KIT_PADS; j++) {
      const i = (from + j) % KIT_PADS;
      if (!k[i]) return i;
    }
    return null;
  }

  get tempoPoints(): TempoAuto {
    return tempoAutoOf(this.docState).points ?? [];
  }
  /** Whether the transport is following the tempo points now (they exist and nobody overrode them). */
  get tempoAutomated(): boolean {
    const a = tempoAutoOf(this.docState);
    return !!a.points && !a.off;
  }
  /** Tempo points exist but a hand or a scene overrode them (Re-Enable lights up). */
  get tempoOverridden(): boolean {
    const a = tempoAutoOf(this.docState);
    return !!a.points && a.off;
  }

  private tempoOffOp(stamp: Stamp, off: boolean): Op {
    return { kind: "song", id: TRANSPORT_ID, field: "tempoAutoOff", value: off, stamp };
  }

  /**
   * Set (or with null, remove) the tempo point on the bar at `tick`. The transport follows the points
   * again, and is re-anchored where the music IS in the same op — editing the tempo curve while it
   * plays never makes the playhead jump.
   */
  setTempoPoint(tick: number, bpm: number | null, gesture?: string): void {
    this.writeTempo(setTempoPoint(this.tempoPoints, tick, bpm, ticksPerBar(this.clock.timeSig)), gesture);
  }

  /** Move the point on bar `from` to the bar at `tick`, at `bpm` — one edit. */
  moveTempoPoint(from: number, tick: number, bpm: number, gesture?: string): void {
    const tpb = ticksPerBar(this.clock.timeSig);
    this.writeTempo(setTempoPoint(setTempoPoint(this.tempoPoints, from, null, tpb), tick, bpm, tpb), gesture);
  }

  private writeTempo(points: TempoAuto | undefined, gesture?: string): void {
    const stamp = this.stamp();
    const now = this.d.nowServerMs();
    const ops: Op[] = [{ kind: "song", id: TRANSPORT_ID, field: "tempoAuto", value: points ?? null, stamp }, this.tempoOffOp(stamp, false)];
    if (this.clock.playing) ops.push(...this.anchorOps(stamp, { playing: true, atMs: now, tick: this.posAt(now) }));
    this.edit(ops, true, gesture);
  }

  /**
   * Set the ARRANGEMENT LOOP (brace and/or on). While playing, the transport is re-anchored in the same
   * op at where the music IS — so changing the brace never makes the playhead jump.
   */
  setLoopBrace(v: Partial<LoopBrace>): void {
    const cur = this.loop ?? { on: false, start: 0, end: 4 * ticksPerBar(this.clock.timeSig) };
    const next = { ...cur, ...v };
    if (!(next.end > next.start)) return;
    const stamp = this.stamp();
    const now = this.d.nowServerMs();
    const ops = putLoop(stamp, { on: next.on, start: Math.max(0, Math.round(next.start)), end: Math.round(next.end) });
    if (this.clock.playing) ops.push(...this.anchorOps(stamp, { playing: true, atMs: now, tick: this.posAt(now) }));
    this.edit(ops);
  }

  // ── editing (local) ────────────────────────────────────────────────────────────────────────────

  /**
   * Set a track's mixer (any of level, pan, mute, solo). A fader drag sends many of these: pass the
   * same `gesture` key for the whole drag and it is ONE undo.
   */
  /** Send track `id` to the song bus or through a deck's channel (its rack, live). An edit: undoable, the room hears it. */
  setLaneOut(id: string, out: LaneOut): void {
    if (!this.lanes.some((l) => l.id === id)) return;
    this.edit(putLaneOut(id, this.stamp(), out));
  }

  setLaneMix(id: string, v: Partial<LaneMix>, gesture?: string): void {
    const lane = this.lanes.find((l) => l.id === id);
    if (!lane) return;
    const clean: Partial<LaneMix> = {};
    if (typeof v.gain === "number") clean.gain = Math.min(MAX_LANE_GAIN, Math.max(0, v.gain));
    if (typeof v.pan === "number") clean.pan = Math.min(1, Math.max(-1, v.pan));
    if (typeof v.mute === "boolean") clean.mute = v.mute;
    if (typeof v.solo === "boolean") clean.solo = v.solo;
    const stamp = this.stamp();
    const ops = putLaneMix(id, stamp, clean);
    // A hand on an AUTOMATED fader overrides the automation (Ableton's LED) — for the room: it is the
    // song's level that moved.
    if (clean.gain !== undefined && lane.autoGain && !lane.autoOff) ops.push({ kind: "lane", id, field: "autoOff", value: true, stamp });
    if (clean.pan !== undefined && lane.autoPan && !lane.autoPanOff) ops.push({ kind: "lane", id, field: "autoPanOff", value: true, stamp });
    this.edit(ops, true, gesture);
  }

  /** Set (or with null, remove) a track's volume AUTOMATION point at arrangement `tick`. */
  setAutoPoint(id: string, tick: number, level: number | null, gesture?: string, param: AutoParam = "gain"): void {
    const lane = this.lanes.find((l) => l.id === id);
    if (!lane) return;
    const P = AUTO[param];
    const stamp = this.stamp();
    this.edit(
      [
        { kind: "lane", id, field: P.field, value: setPoint(lane[P.field], tick, level === null ? null : Math.min(P.max, Math.max(P.min, level)), P.min, P.max), stamp },
        ...(lane[P.off] ? [{ kind: "lane" as const, id, field: P.off, value: false, stamp }] : []),
      ],
      true,
      gesture,
    );
  }

  /** Move a point: off `from`, onto `tick` at `level` — one edit. */
  moveAutoPoint(id: string, from: number, tick: number, level: number, gesture?: string, param: AutoParam = "gain"): void {
    const lane = this.lanes.find((l) => l.id === id);
    if (!lane) return;
    const P = AUTO[param];
    this.edit([{ kind: "lane", id, field: P.field, value: setPoint(setPoint(lane[P.field], from, null, P.min, P.max), tick, Math.min(P.max, Math.max(P.min, level)), P.min, P.max), stamp: this.stamp() }], true, gesture);
  }

  /** RE-ENABLE AUTOMATION (Ableton): the track follows its envelope again. */
  reEnableAutomation(id?: string): void {
    const stamp = this.stamp();
    // The global Re-Enable brings the TEMPO points back too — re-anchored, so nothing jumps.
    const tempo: Op[] = !id && this.tempoOverridden ? [this.tempoOffOp(stamp, false), ...(this.clock.playing ? this.anchorOps(stamp, { playing: true, atMs: this.d.nowServerMs(), tick: this.posAt(this.d.nowServerMs()) }) : [])] : [];
    const ops: Op[] = this.lanes
      .filter((l) => id ? l.id === id : true)
      .flatMap((l) => [...(l.autoOff ? [{ kind: "lane" as const, id: l.id, field: "autoOff", value: false, stamp }] : []), ...(l.autoPanOff ? [{ kind: "lane" as const, id: l.id, field: "autoPanOff", value: false, stamp }] : [])]);
    ops.push(...tempo);
    if (ops.length) this.edit(ops);
  }

  /**
   * A track's automation BREAKPOINTS heard in server time [fromMs, toMs) — each [ms, level] — so the
   * engine can ramp its strip through the corners exactly (round the loop brace too: at a wrap the level
   * jumps from the brace's end to its start). Empty when the track is not automated, or is silenced.
   */
  laneAutoEvents(id: string, fromMs: number, toMs: number, param: AutoParam = "gain"): [number, number][] {
    const lane = this.lanes.find((x) => x.id === id);
    const c = this.clock;
    const env = lane?.[AUTO[param].field];
    if (!lane || !env || lane[AUTO[param].off] || !c.playing) return [];
    const anySolo = this.lanes.some((x) => x.solo);
    if (param === "gain" && (lane.mute || (anySolo && !lane.solo))) return [];
    const l = { autoGain: env };
    const out: [number, number][] = [];
    const lp = this.loop;
    for (const ps of passes(tickAt(c, fromMs), tickAt(c, toMs), lp, c.anchor.tick)) {
      if (ps.shift > 0 && lp) {
        const ms = serverMsAtTick(c, ps.t0);
        if (ms !== null && ms >= fromMs) out.push([ms - 0.5, envelopeAt(l.autoGain, lp.end)], [ms, envelopeAt(l.autoGain, lp.start)]);
      }
      for (const [tick, v] of l.autoGain) {
        const t = tick + ps.shift;
        if (t < ps.t0 || t >= ps.t1) continue;
        const ms = serverMsAtTick(c, t);
        if (ms !== null) out.push([ms, v]);
      }
    }
    return out.sort((a, b) => a[0] - b[0]);
  }

  /** A track's pan at server time `ms` — its pan automation where it rides one. */
  lanePanAt(id: string, ms: number): number | null {
    return this.lanes.some((l) => l.id === id) ? (laneLevels(this.lanes, this.posAt(ms)).get(id)?.pan ?? null) : null;
  }

  /** A track's level at server time `ms` — its automation where it rides one — for the engine's strip. */
  laneLevelAt(id: string, ms: number): number | null {
    const l = this.lanes.find((x) => x.id === id);
    if (!l) return null;
    return laneLevels(this.lanes, this.posAt(ms)).get(id)?.gain ?? null;
  }

  renameLane(id: string, name: string): void {
    const n = name.trim().slice(0, 40);
    if (n && this.lanes.some((l) => l.id === id)) this.edit([{ kind: "lane", id, field: "name", value: n, stamp: this.stamp() }]);
  }

  /** Delete a track and everything on it — one undo brings it all back. */
  removeLane(id: string): void {
    const stamp = this.stamp();
    const ops = [...remove("lane", id, stamp)];
    for (const b of [...this.blocks, ...this.patterns]) if (b.lane === id) ops.push(...remove("block", b.id, stamp));
    if (this.armedLane === id) this.armedLane = null;
    this.edit(ops);
  }

  addLane(name: string): string {
    const id = this.mint("lane");
    const order = this.lanes.reduce((m, l) => Math.max(m, l.order), -1) + 1;
    this.edit(putLane(id, this.stamp(), { name, order }));
    return id;
  }

  /**
   * Lay a source on a lane. Its natural length is its length in SOURCE BEATS (duration × srcBpm / 60),
   * which is also its length on the song grid at any song tempo — it plays at songBpm / srcBpm.
   * `repeat` lays that many copies back to back as one looping block. Null when the song is full.
   */
  placeRegion(lane: string, startTick: number, source: SourceRef, srcBpm: number, repeat = 1): string | null {
    if (blockCount(this.docState) >= MAX_BLOCKS) return null;
    const unit = naturalTicks(source, srcBpm);
    if (!(unit > 0)) return null;
    const id = this.mint("blk");
    this.edit(putRegionBlock(id, this.stamp(), { lane, startTick: Math.max(0, Math.round(startTick)), lengthTicks: unit * Math.max(1, Math.round(repeat)), loopTicks: unit, source, srcBpm }));
    return id;
  }

  moveBlock(id: string, startTick: number, lane?: string): void {
    const stamp = this.stamp();
    const ops: Op[] = [{ kind: "block", id, field: "startTick", value: Math.max(0, Math.round(startTick)), stamp }];
    if (lane) ops.push({ kind: "block", id, field: "lane", value: lane, stamp });
    this.edit(ops);
  }

  /** Stretch or shrink a block from its RIGHT edge; a looping block repeats its content to fill it. */
  resizeBlock(id: string, lengthTicks: number): void {
    if (!(lengthTicks > 0)) return;
    this.edit([{ kind: "block", id, field: "lengthTicks", value: Math.round(lengthTicks), stamp: this.stamp() }]);
  }

  /**
   * Move a block's LEFT edge to `startTick`, keeping its content where it is on the grid (Ableton's
   * left-edge drag): trimming in skips the content before the new edge; pulling a LOOPING block out
   * reveals more repeats before it. A one-shot (non-looping) block cannot extend before its content's
   * start. The right edge stays put; at least `minTicks` remain.
   */
  trimStart(id: string, startTick: number, minTicks = PPQ / 4): void {
    const b = this.blockView(id);
    if (!b) return;
    const end = b.startTick + b.lengthTicks;
    const { step } = blockPhase(b);
    const off = b.offsetTicks ?? 0;
    let s0 = Math.min(Math.round(startTick), end - minTicks);
    s0 = Math.max(0, Number.isFinite(step) ? s0 : Math.max(s0, b.startTick - off)); // a one-shot's content starts at offset 0
    if (s0 === b.startTick) return;
    const nextOff = off + (s0 - b.startTick);
    const wrapped = Number.isFinite(step) ? ((nextOff % step) + step) % step : nextOff;
    const stamp = this.stamp();
    this.edit([
      { kind: "block", id, field: "startTick", value: s0, stamp },
      { kind: "block", id, field: "lengthTicks", value: end - s0, stamp },
      { kind: "block", id, field: "offsetTicks", value: wrapped, stamp },
    ]);
  }

  /** A self-contained copy of a block (audio or pad clip) — for duplicate, copy/paste and alt-drag. */
  copyOf(id: string): BlockCopy | null {
    const p = this.patterns.find((x) => x.id === id) ?? this.sessionClips.find((x): x is SessionClipView & PatternView => x.id === id && x.kind === "pads");
    if (p) return { kind: "pads", lane: p.lane, startTick: p.startTick, lengthTicks: p.lengthTicks, loopTicks: p.loopTicks, offsetTicks: p.offsetTicks, kit: p.kit, notes: packNotes(p.notes), name: p.name, groove: p.groove ?? undefined };
    const b = this.blocks.find((x) => x.id === id) ?? this.sessionClips.find((x): x is SessionClipView & Block => x.id === id && x.kind === "audio");
    if (b) return { kind: "audio", lane: b.lane, startTick: b.startTick, lengthTicks: b.lengthTicks, loopTicks: b.loopTicks, offsetTicks: b.offsetTicks, source: b.source, gain: b.gain, srcBpm: b.srcBpm, warp: b.warp, pitch: b.pitch };
    return null;
  }

  /** Lay a copy down at `at` (default: where it was). Returns the new block's id; null when full. */
  paste(c: BlockCopy, at: ClipTarget = {}): string | null {
    if (blockCount(this.docState) >= MAX_BLOCKS) return null;
    const lane = at.lane && this.lanes.some((l) => l.id === at.lane) ? at.lane : c.lane;
    const slot = at.slot !== undefined ? Math.max(0, Math.round(at.slot)) : undefined;
    // Into a SLOT: a clip there loops its loop (a one-shot's whole length is its loop), from bar 1.
    const startTick = slot !== undefined ? 0 : Math.max(0, Math.round(at.startTick ?? c.startTick));
    const loopTicks = c.loopTicks ?? (slot !== undefined ? c.lengthTicks : undefined);
    const lengthTicks = slot !== undefined ? (loopTicks ?? c.lengthTicks) : c.lengthTicks;
    const extra = slot !== undefined ? { slot, launch: DEFAULT_LAUNCH_SETTINGS } : {};
    if (c.kind === "pads") {
      const id = this.mint("clip");
      this.edit([...putPatternBlock(id, this.stamp(), { lane, startTick, lengthTicks, loopTicks: loopTicks ?? c.loopTicks, offsetTicks: c.offsetTicks, kit: c.kit, notes: c.notes, name: c.name, groove: c.groove ?? undefined }), ...this.slotOps(id, extra)]);
      return id;
    }
    const id = this.mint("blk");
    this.edit([...putRegionBlock(id, this.stamp(), { lane, startTick, lengthTicks, loopTicks, offsetTicks: c.offsetTicks, source: c.source, gain: c.gain, srcBpm: c.srcBpm, warp: c.warp, pitch: c.pitch }), ...this.slotOps(id, extra)]);
    return id;
  }

  private slotOps(id: string, extra: Record<string, unknown>): Op[] {
    const stamp = this.lastStampValue();
    return Object.entries(extra).map(([field, value]) => ({ kind: "block" as const, id, field, value, stamp }));
  }

  // ── recording (Ableton's arm + record) ─────────────────────────────────────────────────────────

  /** Arm `lane` (or disarm with null): where this device's next recording goes. */
  arm(lane: string | null): void {
    this.armedLane = lane;
    this.d.onChange?.();
  }

  /**
   * RECORD into the armed track. Starts the song if it is stopped (from the playhead). Every pad this
   * device plays — hand hits and note repeat — is captured (Timing-Corrected to 1/16) until STOP or
   * stopRecording(), which lays it down as one PAD CLIP. The clip is written when the take ends, so
   * nothing doubles while you play (everyone in the room already heard it live). False if nothing is armed.
   */
  record(): boolean {
    const lane = this.armed;
    if (!lane || this.rec) return false;
    if (!this.clock.playing) this.play();
    const c = this.clock;
    this.rec = { lane, startTick: Math.max(0, this.posAt(Math.max(this.d.nowServerMs(), c.anchor.serverMs))), notes: [], kit: {} };
    this.d.onChange?.();
    return true;
  }

  /**
   * This device played `pad` at `atServerMs` (default now). It is ALWAYS heard — kept for CAPTURE
   * (Ableton's Capture MIDI: you never have to have pressed record) — and recorded into the take if one
   * is running. `grid` is where the hit sat on the grid it was played against (its deck's bars), so a
   * capture made while the song is stopped still lands on the beat you played it on. Returns a handle
   * for unrecordHit (a note-repeat hit is kept when planned and withdrawn if its voice is), or null
   * when this pad cannot be recorded.
   */
  recordHit(pad: number, atServerMs = this.d.nowServerMs(), opts: { velocity?: number; grid?: PlayedGrid | null } = {}): number | null {
    const bp = pad >= KIT_NOTE0 ? this.kit[pad - KIT_NOTE0] : undefined;
    const kp = bp ? padLayers(bp)[0] : this.d.padSource?.(pad);
    if (!kp) return null;
    const velocity = opts.velocity ?? 100;
    const n = this.recSeq++;
    const c = this.clock;
    const songTick = c.playing && atServerMs >= c.anchor.serverMs ? this.posAt(atServerMs) : null;
    const wasEmpty = this.heard.length === 0;
    this.heard.push({ n, pad, atMs: atServerMs, songTick, grid: opts.grid ?? null, velocity, kit: kp });
    if (this.heard.length > MAX_CLIP_NOTES) this.heard.splice(0, this.heard.length - MAX_CLIP_NOTES);
    const r = this.rec;
    if (r) {
      const tick = quantizeTick(r.slot !== undefined ? tickAt(c, atServerMs) : this.posAt(atServerMs), TC_DEFAULT);
      // (earlier than this is the count-in, not the take; a hit already there — the loop came round
      // and you played it again — is an overdub of the same note, kept once)
      if (tick >= r.startTick - PPQ / 8 && !r.notes.some((x) => x.pad === pad && x.tick === Math.max(r.startTick, tick))) {
        r.kit[pad] ??= kp;
        r.notes.push({ n, pad, tick: Math.max(r.startTick, tick), velocity });
      }
    }
    if (this.od) this.overdubHit(pad, atServerMs, velocity, kp);
    if (wasEmpty) this.d.onChange?.(); // CAPTURE just became possible
    return n;
  }

  // ── OVERDUB (the MPC's loop record): a pad clip loops and every pass adds what you play ─────────
  //
  // The clip's span becomes the loop brace; after a one-bar COUNT-IN (a stopped song) it loops, and
  // each hit lands IN THE CLIP, Timing-Corrected — so the next pass plays it back while you add the
  // next layer (kick, then snare over it, then hats). A hit is written only once its moment has gone by
  // in this pass (so it is not voiced a second time on top of the one you just played) and from the
  // next pass on it is part of the beat. Each hit is a NOTE entity (arrangement.ts): two people
  // overdubbing one clip keep both.

  private od: { clip: string; prevLoop: LoopBrace | null; pending: { pad: number; tick: number; velocity: number; kp: KitPad; due: number }[] } | null = null;

  /** The pad clip being overdubbed, if any. */
  get overdubbing(): string | null {
    return this.od?.clip ?? null;
  }

  /**
   * Start overdubbing pad clip `clip`: it loops (the brace on its span), counting in one bar first if
   * the song is stopped. False when it is not a pad clip or something is already recording.
   */
  overdub(clip: string): boolean {
    const p = this.padClip(clip);
    if (!p || this.rec || this.od) return false;
    const lp = this.loop;
    this.od = { clip, prevLoop: lp ? { ...lp } : null, pending: [] };
    this.setLoopBrace({ on: true, start: p.startTick, end: p.startTick + p.lengthTicks });
    const c = this.clock;
    const pos = this.positionTick;
    if (!c.playing) this.play(p.startTick, { countInMs: (60000 / this.bpm) * (ticksPerBar(c.timeSig) / PPQ) });
    else if (pos < p.startTick || pos >= p.startTick + p.lengthTicks) this.seek(p.startTick);
    this.d.onChange?.();
    return true;
  }

  /** Stop overdubbing: what was played is in the clip; the loop brace goes back to what it was. The song plays on. */
  stopOverdub(): void {
    const o = this.od;
    if (!o) return;
    this.flushOverdub(true);
    this.od = null;
    if (o.prevLoop) this.setLoopBrace(o.prevLoop);
    else this.setLoopBrace({ on: false });
    this.d.onChange?.();
  }

  private overdubHit(pad: number, atMs: number, velocity: number, kp: KitPad): void {
    const o = this.od!;
    const p = this.padClip(o.clip);
    const c = this.clock;
    if (!p || !c.playing || !(p.loopTicks > 0)) return;
    // On the song's own line (not wrapped): the grid is the same there, and it says WHEN that tick sounds.
    let lin = tickAt(c, atMs);
    // The count-in's last sixteenth belongs to the downbeat (you came in a touch early); earlier is the count.
    if (lin < c.anchor.tick) {
      if (c.anchor.tick - lin > PPQ / 4) return;
      lin = c.anchor.tick;
    }
    const q = quantizeTick(lin, TC_DEFAULT);
    const pos = posOf(q, this.loop, c.anchor.tick);
    const cs = p.startTick - blockPhase(p).offset; // where the clip's content tick 0 lands
    const tick = (((pos - cs) % p.loopTicks) + p.loopTicks) % p.loopTicks;
    o.pending.push({ pad, tick, velocity, kp, due: serverMsAtTick(c, q) ?? atMs });
    this.flushOverdub(false);
  }

  /** Write the overdub's hits whose moment has passed in this pass (all of them, `force`). */
  private flushOverdub(force: boolean): void {
    const o = this.od;
    if (!o?.pending.length) return;
    const horizon = this.earliest();
    const ready = force ? o.pending : o.pending.filter((x) => x.due < horizon);
    if (!ready.length) return;
    o.pending = force ? [] : o.pending.filter((x) => !(x.due < horizon));
    const p = this.padClip(o.clip);
    if (!p) return;
    this.batch(() => {
      const kit = { ...p.kit };
      let kitChanged = false;
      for (const x of ready) if (!kit[x.pad]) ((kit[x.pad] = x.kp), (kitChanged = true));
      if (kitChanged) this.edit([{ kind: "block", id: o.clip, field: "kit", value: kit, stamp: this.stamp() }]);
      for (const x of ready) {
        // A hit already on that step (the loop came round and you played it again) is kept once.
        if (this.padClip(o.clip)?.notes.some((n) => n.pad === x.pad && n.tick === x.tick)) continue;
        this.addNote(o.clip, x.pad, x.tick, x.velocity);
      }
    });
  }

  unrecordHit(handle: number): void {
    this.heard = this.heard.filter((x) => x.n !== handle);
    if (this.rec) this.rec.notes = this.rec.notes.filter((x) => x.n !== handle);
  }

  // ── capture + placing clips ────────────────────────────────────────────────────────────────────

  /**
   * CAPTURE: turn the phrase you just played into a pad clip — no record button needed (Ableton's
   * Capture MIDI). Placement, by what is known about WHERE you played it:
   *  1. the song was running under every hit → the clip lands exactly where you played it;
   *  2. every hit sat on one deck's running grid → the clip's bars are that deck's bars (a hit on the
   *     deck's "1" is on the clip's "1"), landing at the playhead's bar;
   *  3. otherwise → the first hit is the clip's "1", at the song's tempo, at the playhead's bar.
   * `at` overrides the track and/or the bar (a drop onto the timeline). Hits are Timing-Corrected to
   * 1/16; the clip is whole bars and loops over itself; the phrase is consumed. Null if nothing was
   * played or the song is full.
   */
  capture(at: ClipTarget = {}): string | null {
    const ph = this.phrase();
    if (ph.length === 0) return null;
    const bar = ticksPerBar(this.clock.timeSig);
    let ticks: number[];
    let natural: number | undefined;
    if (ph.every((h) => h.songTick !== null)) {
      ticks = ph.map((h) => quantizeTick(h.songTick!, TC_DEFAULT));
    } else if (ph.every((h) => h.grid && h.grid.key === ph[0].grid?.key)) {
      ticks = ph.map((h) => quantizeTick(h.grid!.tick, TC_DEFAULT));
      natural = this.playheadBar();
      // The first thing in an empty song takes the tempo it was played at (as a sent region does).
      const bpm = ph[ph.length - 1].grid!.bpm;
      if (this.isEmpty && bpm && !this.clock.playing) this.setTempo(Math.round(bpm * 10) / 10);
    } else {
      const beatMs = 60000 / this.bpm;
      ticks = ph.map((h) => quantizeTick(((h.atMs - ph[0].atMs) / beatMs) * PPQ, TC_DEFAULT));
      natural = this.playheadBar();
    }
    // A long phrase keeps its LAST CAPTURE_MAX_BARS.
    const last = Math.max(...ticks);
    const keep = ph.map((_, i) => i).filter((i) => ticks[i] > last - CAPTURE_MAX_BARS * bar);
    const base = Math.floor(Math.min(...keep.map((i) => ticks[i])) / bar) * bar;
    const notes = keep.map((i) => ({ pad: ph[i].pad, tick: ticks[i] - base, velocity: ph[i].velocity }));
    const kit: Record<number, KitPad> = {};
    for (const i of keep) kit[ph[i].pad] ??= ph[i].kit;
    const length = Math.max(bar, Math.ceil((Math.max(...notes.map((x) => x.tick)) + 1) / bar) * bar);
    const id = this.placeClip({ lengthTicks: length, loopTicks: length, notes, kit, name: "Capture" }, { startTick: at.startTick ?? natural ?? base, lane: at.lane });
    if (id) {
      this.heard = [];
      this.d.onChange?.();
    }
    return id;
  }

  /**
   * Lay a clip on a track: `at.lane` (else the ARMED track, else a new one) at `at.startTick` (else the
   * playhead's bar). How clips are born outside a recording — CAPTURE, a deck's loop dragged in. An
   * ordinary song edit, so it crosses the room like any other. Null when the song is full.
   */
  /**
   * An EMPTY pad clip on `lane` at `startTick` (Ableton's Insert MIDI Clip): a loop to fill in the hit
   * grid, from scratch — the way to start a beat that is not a captured performance.
   */
  insertPadClip(lane: string, startTick: number, lengthTicks: number, name = "Beat"): string | null {
    if (!this.lanes.some((l) => l.id === lane) || blockCount(this.docState) >= MAX_BLOCKS || !(lengthTicks > 0)) return null;
    const id = this.mint("clip");
    const len = Math.round(lengthTicks);
    this.edit(putPatternBlock(id, this.stamp(), { lane, startTick: Math.max(0, Math.round(startTick)), lengthTicks: len, loopTicks: len, kit: {}, notes: "", name }));
    return id;
  }

  /**
   * SPLIT a clip at `at` (Ableton's Split, Ctrl+E): two clips that play exactly what the one did —
   * the right one starts `at`, that far into the same content. One undo. Null when `at` is not inside.
   */
  splitBlock(id: string, at: number): string | null {
    const b = this.blockView(id);
    const t = Math.round(at);
    if (!b || t <= b.startTick || t >= b.startTick + b.lengthTicks) return null;
    const c = this.copyOf(id);
    if (!c) return null;
    let right: string | null = null;
    this.batch(() => {
      right = this.paste(c, { lane: c.lane, startTick: b.startTick });
      if (right) this.trimStart(right, t, 1);
      this.resizeBlock(id, t - b.startTick);
    });
    return right;
  }

  placeClip(spec: ClipSpec, at: ClipTarget = {}): string | null {
    if (spec.notes.length === 0 || blockCount(this.docState) >= MAX_BLOCKS) return null;
    const lane = at.lane ?? this.armed ?? this.addLane(spec.name ?? `Track ${this.lanes.length + 1}`);
    const id = this.mint("clip");
    const notes = spec.notes.slice(-MAX_CLIP_NOTES).map((x, i) => ({ id: `${i}`, pad: x.pad, tick: Math.max(0, Math.round(x.tick)), velocity: x.velocity }));
    const slot = at.slot !== undefined ? Math.max(0, Math.round(at.slot)) : undefined;
    this.edit([
      ...putPatternBlock(id, this.stamp(), {
        lane,
        startTick: slot !== undefined ? 0 : Math.max(0, Math.round(at.startTick ?? this.playheadBar())),
        lengthTicks: Math.max(1, Math.round(slot !== undefined ? spec.loopTicks : spec.lengthTicks)),
        loopTicks: Math.max(1, Math.round(spec.loopTicks)),
        kit: spec.kit,
        notes: packNotes(notes),
        name: spec.name,
      }),
      ...this.slotOps(id, slot !== undefined ? { slot, launch: DEFAULT_LAUNCH_SETTINGS } : {}),
    ]);
    return id;
  }

  /** End the take: lay it down as one pad clip on the armed track, starting on the bar where the take
   *  began, a whole number of bars long, looping over itself. Returns the clip id (null if empty). */
  stopRecording(): string | null {
    const r = this.rec;
    if (r?.slot !== undefined) return this.stopSlotRecording();
    this.rec = null;
    if (!r || r.notes.length === 0 || blockCount(this.docState) >= MAX_BLOCKS) {
      this.d.onChange?.();
      return null;
    }
    const bar = ticksPerBar(this.clock.timeSig);
    const start = Math.floor(r.startTick / bar) * bar;
    // Recorded round the loop brace: the take runs to the brace's end (its passes overdubbed into one).
    const nowPos = this.positionTick;
    const lp = this.loop;
    const wrapped = lp && looping(lp, this.clock.anchor.tick) && nowPos < r.startTick;
    const endTick = Math.max(wrapped ? lp.end : nowPos, ...r.notes.map((x) => x.tick + 1));
    const length = Math.max(bar, Math.ceil((endTick - start) / bar) * bar);
    const id = this.mint("clip");
    const notes = r.notes.map((x, i) => ({ id: `${i}`, pad: x.pad, tick: x.tick - start, velocity: x.velocity }));
    this.edit(putPatternBlock(id, this.stamp(), { lane: r.lane, startTick: start, lengthTicks: length, loopTicks: length, kit: r.kit, notes: packNotes(notes) }));
    return id;
  }

  // ── SESSION RECORD (Ableton): a take into an empty slot, looping the moment it ends ─────────────

  /**
   * Record into the empty SLOT `slot` of track `lane` (Ableton's session record: arm, press a slot's
   * ●). Recording starts on the next launch line — with the song, if it is stopped. Every pad this board
   * plays is taken (Timing-Corrected); stopping (the slot again, or stopRecording) ends the take on the
   * next BAR line, lays it in the slot as a whole-bar loop, and LAUNCHES it there, its phase starting
   * where the take started — so the loop carries straight on from what was just played, no gap.
   */
  recordSlot(lane: string, slot: number): boolean {
    if (this.rec || !this.lanes.some((l) => l.id === lane)) return false;
    let start: number;
    if (!this.clock.playing) {
      this.play();
      start = this.clock.anchor.tick;
    } else start = launchTick(tickAt(this.clock, this.earliest()), this.session.quantTicks);
    this.rec = { lane, startTick: start, slot, notes: [], kit: {} };
    this.d.onChange?.();
    return true;
  }

  /** The slot being recorded into, if any. */
  get recordingSlot(): { lane: string; slot: number } | null {
    return this.rec?.slot !== undefined ? { lane: this.rec.lane, slot: this.rec.slot } : null;
  }

  private stopSlotRecording(): string | null {
    const r = this.rec!;
    this.rec = null;
    const c = this.clock;
    const bar = ticksPerBar(c.timeSig);
    // The take ends on the next bar line (at least one bar long): the loop's length.
    const endT = Math.max(r.startTick + bar, launchTick(tickAt(c, this.earliest()), bar));
    if (r.notes.length === 0 || blockCount(this.docState) >= MAX_BLOCKS) {
      this.d.onChange?.();
      return null;
    }
    const length = Math.ceil((endT - r.startTick) / bar) * bar;
    const notes = r.notes.map((x, i) => ({ id: `${i}`, pad: x.pad, tick: (((x.tick - r.startTick) % length) + length) % length, velocity: x.velocity }));
    const id = this.mint("clip");
    const D = this.perfOffset;
    return this.batch(() => {
      if (r.slot! >= this.session.rows) this.setSession({ rows: Math.min(64, r.slot! + 1) });
      this.edit([...putPatternBlock(id, this.stamp(), { lane: r.lane, startTick: 0, lengthTicks: length, loopTicks: length, kit: r.kit, notes: packNotes(notes), name: "Take" }), ...this.slotOps(id, { slot: r.slot, launch: DEFAULT_LAUNCH_SETTINGS })]);
      // …and it plays on from the end of the take, its loop's phase starting where the take started.
      const l = this.lanes.find((x) => x.id === r.lane)!;
      const next: PlayState = { clip: id, at: endT + D, origin: r.startTick + D, seed: Math.floor((this.d.random ?? Math.random)() * 4294967296) >>> 0 };
      this.edit(putLanePlay(r.lane, this.stamp(), chain(next, l.play, this.perfAt(this.d.nowServerMs()))));
      return id;
    });
  }

  /** Copy a block to right after itself (the "copy/repeat" move), or to `at`. Returns the new id. */
  duplicateBlock(id: string, at?: ClipTarget): string | null {
    const c = this.copyOf(id);
    return c ? this.paste(c, at ?? { startTick: c.startTick + c.lengthTicks }) : null;
  }

  removeBlock(id: string): void {
    this.edit(remove("block", id, this.stamp()));
  }

  // ── inside a pad clip: the hit grid ────────────────────────────────────────────────────────────
  //
  // ★ A NEW HIT IS ITS OWN ENTITY (a `note`), not a rewrite of the clip's packed notes: two people
  // adding hits to one clip at once BOTH keep theirs (arrangement.ts). Removing a recorded (packed) hit
  // rewrites the packed field — last writer wins on that field, so two people deleting different
  // recorded hits of one clip at the same instant can lose one delete; adds never conflict.

  /** Add a hit to pad clip `clip`: `pad` (it must be in the clip's kit) at loop tick `tick`. */
  addNote(clip: string, pad: number, tick: number, velocity = 100): string | null {
    const p = this.padClip(clip);
    if (!p || !p.kit[pad] || p.notes.length >= MAX_CLIP_NOTES) return null;
    const id = this.mint("note");
    this.edit(putNote(id, this.stamp(), { block: clip, pad, tick: Math.max(0, Math.min(p.loopTicks - 1, Math.round(tick))), velocity: clampVel(velocity) }));
    return id;
  }

  removeNote(clip: string, noteId: string): void {
    if (this.docState.entities.note[noteId]) return this.edit(remove("note", noteId, this.stamp()));
    const packed = unpackNotes(this.docState.entities.block[clip]?.notes?.value);
    if (packed.some((n) => n.id === noteId)) this.edit([{ kind: "block", id: clip, field: "notes", value: packNotes(packed.filter((n) => n.id !== noteId)), stamp: this.stamp() }]);
  }

  setNoteVelocity(clip: string, noteId: string, velocity: number, gesture?: string): void {
    const v = clampVel(velocity);
    if (this.docState.entities.note[noteId]) return this.edit([{ kind: "note", id: noteId, field: "velocity", value: v, stamp: this.stamp() }], true, gesture);
    const packed = unpackNotes(this.docState.entities.block[clip]?.notes?.value);
    if (packed.some((n) => n.id === noteId))
      this.edit([{ kind: "block", id: clip, field: "notes", value: packNotes(packed.map((n) => (n.id === noteId ? { ...n, velocity: v } : n))), stamp: this.stamp() }], true, gesture);
  }

  /** Timing Correct a whole clip (the MPC's destructive TC apply): every hit onto the grid, as one edit. */
  quantizeClip(clip: string, tc = TC_DEFAULT): void {
    const p = this.padClip(clip);
    if (!p) return;
    const stamp = this.stamp();
    const notes = p.notes.map((n, i) => ({ id: `${i}`, pad: n.pad, tick: ((quantizeTick(n.tick, tc) % p.loopTicks) + p.loopTicks) % p.loopTicks, velocity: n.velocity }));
    const ops: Op[] = [{ kind: "block", id: clip, field: "notes", value: packNotes(notes), stamp }];
    for (const n of p.notes) if (this.docState.entities.note[n.id]) ops.push(...remove("note", n.id, stamp));
    this.edit(ops);
  }

  /** A pad clip's GROOVE (groove.ts): swing, quantize, random — its feel, applied at playback. */
  setGroove(id: string, v: Partial<Groove> | null): void {
    const p = this.padClip(id);
    if (!p) return;
    const g = v === null ? null : normalizeGroove({ ...(p.groove ?? NO_GROOVE), ...v });
    this.edit([{ kind: "block", id, field: "groove", value: g, stamp: this.stamp() }]);
  }

  /** A clip's loop length (its notes past it are kept, silent, until the loop grows again). */
  setLoop(id: string, loopTicks: number): void {
    if (loopTicks > 0) this.edit([{ kind: "block", id, field: "loopTicks", value: Math.round(loopTicks), stamp: this.stamp() }]);
  }

  /**
   * THE SAMPLE EDITOR's edits on an AUDIO CLIP (Ableton's clip view): its slice (start/end of the
   * source — trim or extend), its shape (reverse, fades), its level and its pitch. Each a field of the
   * block, so two people on two knobs never undo each other; a drag is one undo (`gesture`).
   */
  setClipSound(id: string, v: { source?: SourceRef; gain?: number; pitch?: number }, gesture?: string): void {
    const b = this.blocks.find((x) => x.id === id);
    if (!b) return;
    const stamp = this.stamp();
    const ops: Op[] = [];
    if (v.source) ops.push({ kind: "block", id, field: "source", value: normalizeSource(v.source), stamp });
    if (typeof v.gain === "number") ops.push({ kind: "block", id, field: "gain", value: Math.max(0, Math.min(4, v.gain)), stamp });
    if (typeof v.pitch === "number") ops.push({ kind: "block", id, field: "pitch", value: Math.max(-48, Math.min(48, v.pitch)), stamp });
    if (ops.length) this.edit(ops, true, gesture);
  }

  /** Give a pad clip's kit a sound for `pad` (null takes it out — its hits go silent, and stay). */
  setKitPad(clip: string, pad: number, kp: KitPad | null, gesture?: string): void {
    const p = this.padClip(clip);
    if (!p) return;
    const kit = { ...p.kit };
    if (kp) kit[pad] = kp;
    else delete kit[pad];
    this.edit([{ kind: "block", id: clip, field: "kit", value: kit, stamp: this.stamp() }], true, gesture);
  }

  // ── WARP MARKERS (warp.ts): moments of a clip's audio pinned to beats ──────────────────────────

  /** An audio clip — in the arrangement or a session slot. */
  private audioClip(id: string): Block | undefined {
    return this.blocks.find((x) => x.id === id) ?? this.sessionClips.find((x): x is SessionClipView & Block => x.id === id && x.kind === "audio");
  }

  /** A clip's warp markers ([] = none: a straight line at its tempo). */
  warpMarkers(id: string): WarpMarkers {
    return this.audioClip(id)?.warp ?? [];
  }

  /** Set a clip's whole marker list (validated; empty clears it). Only a clip with a tempo warps. */
  setWarpMarkers(id: string, markers: WarpMarkers, gesture?: string): void {
    const c = this.audioClip(id);
    if (!c?.srcBpm) return;
    const m = normalizeWarp(markers);
    if (warpKey(m) === warpKey(c.warp)) return;
    this.edit([{ kind: "block", id, field: "warp", value: m ?? null, stamp: this.stamp() }], true, gesture);
  }

  /** Pin the audio's moment `sec` WHERE IT PLAYS NOW — adding a marker changes nothing you hear (Live). */
  addWarpMarker(id: string, sec: number): void {
    const c = this.audioClip(id);
    if (!c?.srcBpm) return;
    this.setWarpMarkers(id, [...(c.warp ?? []), [sec, tickAtSec(c.srcBpm, c.warp, sec)]]);
  }

  /** Move the marker pinning moment `sec` to content tick `tick` — kept between its neighbours; the
   *  audio either side stretches to fit. */
  moveWarpMarker(id: string, sec: number, tick: number, gesture?: string): void {
    const m = [...this.warpMarkers(id)];
    const i = m.findIndex(([s]) => Math.abs(s - sec) < 1e-4);
    if (i < 0) return;
    const lo = (i > 0 ? m[i - 1][1] : 0) + 1;
    const hi = i + 1 < m.length ? m[i + 1][1] - 1 : Infinity;
    m[i] = [m[i][0], Math.min(hi, Math.max(lo, Math.round(tick)))];
    this.setWarpMarkers(id, m, gesture);
  }

  removeWarpMarker(id: string, sec: number): void {
    this.setWarpMarkers(id, this.warpMarkers(id).filter(([s]) => Math.abs(s - sec) >= 1e-4));
  }

  /** AUTO-WARP: pin every transient (`onsets`, s — this board's analysis of the audio) that plays
   *  near a `grid` line onto that line. Written as plain markers: every board hears the same map. */
  quantizeWarp(id: string, onsets: readonly number[], grid = PPQ / 4): void {
    const c = this.audioClip(id);
    if (!c?.srcBpm) return;
    this.setWarpMarkers(id, quantizeOnsets(c.srcBpm, c.warp, onsets, grid));
  }

  // ── the SESSION: Ableton's clip launcher (session.ts) ──────────────────────────────────────────

  /** The launcher state of `lane` now (what the UI lights). */
  trackState(lane: string): TrackLauncher {
    const l = this.lanes.find((x) => x.id === lane);
    const t = this.perfAt(this.d.nowServerMs());
    const seg = l ? segments(l.play, this.slotClipsOf(lane), t, t + 1)[0] : undefined;
    const p = l?.play ?? null;
    const queued = p && p.at > t ? (p.arr ? "arr" : (p.clip ?? "stop")) : null;
    const clip = seg?.kind === "clip" && seg.clip ? this.sessionClips.find((c) => c.id === seg.clip) : undefined;
    return {
      playing: clip ? clip.id : null,
      queued,
      arrangement: !seg || seg.kind === "arr",
      progress: clip && seg ? ((((t - seg.origin + (clip.offsetTicks ?? 0)) % clip.loopTicks) + clip.loopTicks) % clip.loopTicks) / clip.loopTicks : null,
    };
  }

  /**
   * LAUNCH a session clip (Ableton: click its slot). It starts on the next launch line (its own
   * quantization, or the song's), replacing what its track plays — from the same phase if it is LEGATO.
   * TOGGLE clips stop when launched again. With the song stopped, the song starts with it. One op.
   */
  launch(id: string): boolean {
    const c = this.sessionClips.find((x) => x.id === id);
    if (!c) return false;
    const st = this.trackState(c.lane);
    if (c.launch.mode === "toggle" && (st.queued === id || (st.playing === id && st.queued === null))) return this.stopTrack(c.lane), true;
    const q = this.quantFor(c);
    this.edit(this.launchOps([{ lane: c.lane, clip: id, repeat: c.launch.mode === "repeat" ? q || PPQ / 4 : undefined }], q));
    return true;
  }

  /**
   * Letting go of a held clip. GATE: its track stops (on the launch line). REPEAT: the retriggering
   * stops at the next retrigger line, and the clip plays on from where that last retrigger left it.
   */
  release(id: string): void {
    const c = this.sessionClips.find((x) => x.id === id);
    if (!c) return;
    const lane = this.lanes.find((l) => l.id === c.lane);
    const st = this.trackState(c.lane);
    if (c.launch.mode === "gate") {
      if (st.playing === id || st.queued === id) this.stopTrack(c.lane);
      return;
    }
    const p = lane?.play;
    if (c.launch.mode !== "repeat" || !p || p.clip !== id || !p.repeat) return;
    const now = this.perfAt(this.earliest());
    const q = p.repeat;
    const line = now <= p.at ? p.at + q : p.at + Math.ceil((now - p.at) / q) * q;
    const next: PlayState = { clip: id, at: line, origin: line - q, seed: p.seed };
    this.edit(putLanePlay(c.lane, this.stamp(), chain(next, p, this.perfAt(this.d.nowServerMs()))));
  }

  /** The track's stop button: silence its launcher (and its arrangement — until Back to Arrangement). */
  stopTrack(lane: string): void {
    this.edit(this.launchOps([{ lane, clip: null }], this.session.quantTicks));
  }

  /** Stop every track's clips (Ableton's Stop All Clips). One op per track, one stamp. */
  stopAllClips(): void {
    this.edit(this.launchOps(this.lanes.map((l) => ({ lane: l.id, clip: null })), this.session.quantTicks));
  }

  /**
   * Launch SCENE `row`: every track plays its clip in that row; a track with an empty slot stops. A
   * scene with a TEMPO (Ableton) brings the song to it — from the bar its launch lands on, in the same
   * op, so every board changes tempo on the same downbeat.
   */
  launchScene(row: number): void {
    const byLane = new Map(this.sessionClips.filter((c) => c.slot === row).map((c) => [c.lane, c.id]));
    const ops = this.launchOps(this.lanes.map((l) => ({ lane: l.id, clip: byLane.get(l.id) ?? null })), this.session.quantTicks);
    const bpm = this.session.tempos[row];
    if (bpm) {
      const c = this.clock;
      const lineT = (ops.find((o) => o.field === "play")?.value as { at?: number } | undefined)?.at;
      const T = (lineT ?? c.anchor.tick + this.perfOffset) - this.perfOffset;
      const bar = Math.ceil(T / ticksPerBar(c.timeSig) - 1e-9);
      const stamp = ops[0]?.stamp ?? this.stamp();
      const now = this.d.nowServerMs();
      if (bar <= Math.floor(tickAt(c, now) / ticksPerBar(c.timeSig))) ops.push(...this.anchorOps(stamp, { playing: c.playing, atMs: now, tick: this.positionTick, bpm }));
      else {
        // Following the tempo points? Hold the tempo NOW until the scene's bar (re-anchored, so nothing
        // moves) — the scene's tempo overrides the points.
        if (this.tempoAutomated) ops.push(...this.anchorOps(stamp, { playing: c.playing, atMs: now, tick: this.positionTick }).filter((o) => o.field !== "nextBar" && o.field !== "nextBpm"));
        ops.push({ kind: "song", id: TRANSPORT_ID, field: "nextBar", value: bar, stamp }, { kind: "song", id: TRANSPORT_ID, field: "nextBpm", value: bpm, stamp });
      }
      if (this.tempoAutomated) ops.push(this.tempoOffOp(stamp, true));
    }
    this.edit(ops);
  }

  /** A scene's TEMPO (null clears it). */
  setSceneTempo(row: number, bpm: number | null): void {
    this.edit(putSceneTempo(this.stamp(), row, bpm && bpm >= 20 && bpm <= 400 ? Math.round(bpm * 10) / 10 : null));
  }

  /** BACK TO ARRANGEMENT: `lane` (or every overridden track) plays its timeline again, at once. */
  backToArrangement(lane?: string): void {
    const P = this.perfAt(this.d.nowServerMs());
    const ls = this.lanes.filter((l) => (lane ? l.id === lane : true) && l.play && !(l.play.arr && l.play.at <= P));
    if (ls.length) this.edit(this.launchOps(ls.map((l) => ({ lane: l.id, clip: null, arr: true })), 0));
  }

  /** Any track not playing its arrangement (Back to Arrangement lights up). */
  get overridden(): boolean {
    return this.lanes.some((l) => !this.trackState(l.id).arrangement);
  }

  setLaunch(id: string, v: Partial<LaunchSettings>): void {
    const c = this.sessionClips.find((x) => x.id === id);
    if (c) this.edit([{ kind: "block", id, field: "launch", value: normalizeLaunch({ ...c.launch, ...v }), stamp: this.stamp() }]);
  }

  setSession(v: Partial<SessionSettings>): void {
    this.edit(putSession(this.stamp(), v));
  }

  /** The first empty slot of `lane` (a new clip goes there). */
  freeSlot(lane: string): number {
    const used = new Set(this.sessionClips.filter((c) => c.lane === lane).map((c) => c.slot));
    let s = 0;
    while (used.has(s)) s++;
    return s;
  }

  /** Put a clip into a slot (a copy, from the timeline or another slot): `lane`/`slot`, else its own
   *  track's first free slot. The scene rows grow to hold it. */
  toSlot(id: string, lane?: string, slot?: number): string | null {
    const c = this.copyOf(id);
    if (!c) return null;
    const l = lane ?? c.lane;
    const s = slot ?? this.freeSlot(l);
    return this.batch(() => {
      if (s >= this.session.rows) this.setSession({ rows: Math.min(64, s + 1) });
      return this.paste(c, { lane: l, slot: s });
    });
  }

  /**
   * CONSOLIDATE TIME TO NEW SCENE (Ableton, Create menu): the timeline over [start, end) becomes a new
   * scene row — on each track, the clip HEARD at `start` (the one on top), as a session clip that
   * starts from the same place in its content. One undo. Returns the row (null if nothing was there).
   */
  rangeToScene(start: number, end: number): number | null {
    if (!(end > start)) return null;
    const row = this.nextFreeRow();
    const pl = playable({ regions: this.blocks, patterns: this.patterns, session: [], lanes: [] }, start, start + 1, { arrangementOnly: true });
    const heard = new Map<string, string>(); // lane -> the clip heard at `start`
    for (const b of [...pl.regions, ...pl.pads]) if (b.startTick <= start && !heard.has(b.lane)) heard.set(b.lane, b.id.split(/[#^]/)[0]);
    if (heard.size === 0) return null;
    this.batch(() => {
      if (row >= this.session.rows) this.setSession({ rows: Math.min(64, row + 1) });
      for (const [lane, id] of heard) {
        const c = this.copyOf(id);
        if (!c) continue;
        const loop = c.loopTicks ?? c.lengthTicks;
        const into = (c.offsetTicks ?? 0) + (start - c.startTick); // where `start` is in the clip's content
        this.paste({ ...c, loopTicks: loop, offsetTicks: ((into % loop) + loop) % loop }, { lane, slot: row });
      }
    });
    return row;
  }

  /** CAPTURE AND INSERT SCENE (Ableton): what the launcher is playing now, as a new scene row. */
  captureScene(): number | null {
    const playing = this.lanes.map((l) => [l.id, this.trackState(l.id).playing] as const).filter(([, c]) => c);
    if (playing.length === 0) return null;
    const row = this.nextFreeRow();
    this.batch(() => {
      if (row >= this.session.rows) this.setSession({ rows: Math.min(64, row + 1) });
      for (const [lane, c] of playing) this.toSlot(c!, lane, row);
    });
    return row;
  }

  /** The first scene row with no clip on any track. */
  private nextFreeRow(): number {
    const used = new Set(this.sessionClips.map((c) => c.slot));
    let r = 0;
    while (used.has(r)) r++;
    return r;
  }

  /** Move a session clip to another slot (and track). Whatever was in that slot stays underneath. */
  moveSlot(id: string, lane: string, slot: number): void {
    const stamp = this.stamp();
    this.edit([
      { kind: "block", id, field: "lane", value: lane, stamp },
      { kind: "block", id, field: "slot", value: Math.max(0, Math.round(slot)), stamp },
    ]);
  }

  /** ARRANGEMENT RECORD (Ableton's): from now, what the launcher plays is written into the timeline
   *  when it stops. Starts the song if it is stopped. Local. */
  startArrangementRecord(): void {
    if (this.arrRec) return;
    if (!this.clock.playing) this.play();
    const from = this.perfAt(Math.max(this.d.nowServerMs(), this.clock.anchor.serverMs));
    this.arrRec = { from, hist: new Map(this.lanes.map((l) => [l.id, [{ t: from, play: l.play }]])) };
    this.d.onChange?.();
  }

  get arrangementRecording(): boolean {
    return this.arrRec !== null;
  }

  /**
   * End ARRANGEMENT RECORD: what each track's launcher played over the recorded span — launches, stops,
   * and every follow action (they are a pure function of the setpoints this board saw, so nothing was
   * logged but those) — becomes clips on its track, on top of what was there. One undo. Returns the
   * new clips' ids.
   */
  stopArrangementRecord(): string[] {
    const r = this.arrRec;
    this.arrRec = null;
    if (!r) return [];
    const to = this.perfAt(this.d.nowServerMs());
    const made: string[] = [];
    this.batch(() => {
      for (const [lane, hist] of r.hist) {
        const segs: Segment[] = [];
        for (let i = 0; i < hist.length; i++) {
          const a = Math.max(r.from, hist[i].t);
          const b = Math.min(to, hist[i + 1]?.t ?? to);
          if (b > a) segs.push(...segments(hist[i].play, this.slotClipsOf(lane), a, b).map((sg) => ({ ...sg, start: Math.max(sg.start, a), end: Math.min(sg.end, b) })));
        }
        for (const sg of mergeClipSegments(segs)) {
          if (sg.kind !== "clip" || !sg.clip || !(sg.end > sg.start)) continue;
          const c = this.copyOf(sg.clip);
          if (!c) continue;
          // Performance time → song time → the arrangement (pass by pass, if the loop brace wrapped).
          const D = this.perfOffset;
          for (const ps of passes(sg.start - D, sg.end - D, this.loop, this.clock.anchor.tick)) {
            const p0 = ps.t0 + D; // this piece's start, in performance time
            const id = this.paste(
              { ...c, loopTicks: c.loopTicks ?? c.lengthTicks, lengthTicks: ps.t1 - ps.t0, offsetTicks: (c.offsetTicks ?? 0) + (p0 - sg.origin) },
              { lane, startTick: ps.t0 - ps.shift },
            );
            if (id) made.push(id);
          }
        }
      }
    });
    this.d.onChange?.();
    return made;
  }

  /** Run several edits as ONE undoable gesture (a multi-select move, a group duplicate). */
  batch<T>(fn: () => T): T {
    if (this.batching) return fn();
    const entry: UndoEntry = { undo: [], redo: [] };
    this.batching = entry;
    try {
      return fn();
    } finally {
      this.batching = null;
      if (entry.undo.length) {
        this.undoStack.push(entry);
        if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
        this.redoStack = [];
      }
    }
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /**
   * Undo this board's last gesture. LOCAL undo, multiplayer-safe: it writes the previous values back
   * as NEW setpoints (fresh stamps), so it crosses the room like any edit and every board converges.
   * It never reaches into another board's edits.
   */
  undo(): boolean {
    const e = this.undoStack.pop();
    if (!e) return false;
    this.redoStack.push(e);
    this.replay(e.undo);
    return true;
  }

  redo(): boolean {
    const e = this.redoStack.pop();
    if (!e) return false;
    this.undoStack.push(e);
    this.replay(e.redo);
    return true;
  }

  private replay(ops: readonly Omit<Op, "stamp">[]): void {
    const stamp = this.stamp();
    const now = this.d.nowServerMs();
    // Undoing a tempo edit while playing re-anchors where the music IS, as the edit itself did.
    // (Only the anchor: the hand's tempo underneath is not the undo's to change.)
    const anchor = this.clock.playing && ops.some((o) => o.kind === "song" && o.field === "tempoAuto") ? this.anchorOps(stamp, { playing: true, atMs: now, tick: this.posAt(now) }).filter((o) => o.field !== "bpm") : [];
    this.edit([...ops.map((o) => ({ ...o, stamp })), ...anchor], false);
  }

  // ── the room ───────────────────────────────────────────────────────────────────────────────────

  /** Ops from another board. Never emits. Order-free and idempotent (LWW on stamps). */
  apply(ops: readonly Op[]): void {
    const before = this.docState;
    for (const o of ops) if (o.stamp.t > this.lastStamp) this.lastStamp = o.stamp.t; // never stamp behind what we have seen
    this.docState = applyAll(this.docState, ops);
    if (this.docState !== before) this.changed();
  }

  /** The whole document, packed, for the board snapshot. */
  snapshot(): PackedDoc {
    return packDoc(this.docState);
  }

  /** Merge a snapshot. Never emits; merging is applying its cells, so nothing newer is lost. */
  applySnapshot(p: unknown): void {
    this.apply(unpackOps(p));
  }

  dispose(): void {
    this.scheduler.stop();
    this.stopAll();
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────────

  /** A pad clip, on the timeline or in a slot. */
  private padClip(id: string): PatternView | undefined {
    return this.patterns.find((x) => x.id === id) ?? this.sessionClips.find((x): x is SessionClipView & PatternView => x.id === id && x.kind === "pads");
  }

  private slotClipsOf(lane: string): SessionClipView[] {
    return this.sessionClips.filter((c) => c.lane === lane);
  }

  /** The launch step for clip `c` (its own, or the song's), in ticks. */
  private quantFor(c: SessionClipView): number {
    return c.launch.quant === "global" ? this.session.quantTicks : c.launch.quant;
  }

  /**
   * The setpoints a press makes: each track switches to its clip (or stops, or returns to the
   * arrangement) on the next launch line — all on the SAME line and under ONE stamp, so a scene changes
   * as one. A LEGATO clip inherits the phase of what its track is playing at that line. With the song
   * stopped, the song starts, and the clips with it.
   */
  private launchOps(items: { lane: string; clip: string | null; arr?: boolean; repeat?: number }[], q: number): Op[] {
    // Launch lines are the SONG's bar grid; the setpoint is in PERFORMANCE time (it never jumps).
    let at: number;
    if (!this.clock.playing) {
      this.play();
      at = this.clock.anchor.tick + this.perfOffset;
    } else at = launchTick(tickAt(this.clock, this.earliest()), q) + this.perfOffset;
    const nowTick = this.perfAt(this.d.nowServerMs());
    const stamp = this.stamp();
    const ops: Op[] = [];
    for (const it of items) {
      const l = this.lanes.find((x) => x.id === it.lane);
      if (!l) continue;
      let origin = at;
      const c = it.clip ? this.sessionClips.find((x) => x.id === it.clip) : undefined;
      if (c?.launch.legato) {
        const seg = segments(l.play, this.slotClipsOf(l.id), at, at + 1)[0];
        if (seg?.kind === "clip") origin = seg.origin;
      }
      const next: PlayState = { clip: it.clip, arr: it.arr === true, at, origin, seed: Math.floor((this.d.random ?? Math.random)() * 4294967296) >>> 0, ...(it.repeat ? { repeat: it.repeat } : {}) };
      ops.push(...putLanePlay(l.id, stamp, chain(next, l.play, nowTick)));
    }
    return ops;
  }

  /**
   * A hit's id: its block and WHEN. A launched clip's hits are named in PERFORMANCE time, so a seek or
   * a loop wrap of the arrangement (song time) does not rename them — the voice already sounding is
   * recognised, and neither doubled nor restarted.
   */
  private hitId(blockId: string, tick: number): string {
    return blockId.startsWith("s:") ? `block:${blockId}@P${Math.round(tick + this.perfOffset)}` : `block:${blockId}@${tick}`;
  }

  /** Performance time at server time `ms` (the launcher's clock). */
  private perfAt(ms: number): number {
    return tickAt(this.clock, ms) + this.perfOffset;
  }

  /** The arrangement position at server time `ms` (wrapped by the loop brace). */
  private posAt(ms: number): number {
    return posOf(tickAt(this.clock, ms), this.loop, this.clock.anchor.tick);
  }

  /** A transport anchor: arrangement position `tick` at `atMs`, performance time kept CONTINUOUS. */
  private anchorOps(stamp: { t: number; author: string }, v: { playing: boolean; atMs: number; tick: number; bpm?: number }): Op[] {
    const c = this.clock;
    // The tempo in force at the anchor (a scene's tempo that has already arrived is settled into it;
    // one still to come is dropped — the re-anchor moved the bar it was waiting for).
    const bpm = v.bpm ?? bpmAt(c, Math.max(0, tickAt(c, v.atMs)));
    return putTransport(stamp, { playing: v.playing, anchorServerMs: v.atMs, anchorTick: v.tick, bpm, num: c.timeSig.num, perfTick: this.perfAt(v.atMs), nextBar: -1, nextBpm: bpm });
  }

  private lastStampValue() {
    return { t: this.lastStamp, author: this.d.author };
  }

  /** Everything that sounds in [from, to): the timeline (overlaps resolved) and the launcher. */
  private playableIn(from: number, to: number): Playable {
    return playable({ regions: this.blocks, patterns: this.patterns, session: this.sessionClips, lanes: this.lanes }, from, to, { loop: { brace: this.loop, anchorTick: this.clock.anchor.tick }, perfOffset: this.perfOffset });
  }

  /** Any block (audio or pad clip) by id, as its placement fields. */
  private blockView(id: string): Pick<Block, "startTick" | "lengthTicks" | "loopTicks" | "offsetTicks"> | null {
    return this.blocks.find((x) => x.id === id) ?? this.patterns.find((x) => x.id === id) ?? null;
  }

  /** The bar the playhead is in, as a tick. */
  private playheadBar(): number {
    const bar = ticksPerBar(this.clock.timeSig);
    return Math.floor(Math.max(0, this.positionTick) / bar) * bar;
  }

  /** The last phrase this device played: back from the newest hit to the first CAPTURE_GAP_MS pause. */
  private phrase(): Heard[] {
    const h = this.heard;
    let i = h.length - 1;
    while (i > 0 && h[i].atMs - h[i - 1].atMs <= CAPTURE_GAP_MS) i--;
    return h.slice(Math.max(0, i));
  }

  private earliest(): number {
    return Math.max(this.d.nowServerMs(), this.d.earliestServerMs?.() ?? -Infinity);
  }

  private stamp() {
    const t = Math.max(this.d.stampMs(), this.lastStamp + 1);
    this.lastStamp = t;
    return { t, author: this.d.author };
  }

  private mint(kind: string): string {
    return `${this.d.author}:${kind}${this.seq++}`;
  }

  private edit(ops: Op[], record = true, gesture?: string): void {
    if (record) this.remember(ops, gesture);
    this.docState = applyAll(this.docState, ops);
    this.d.onOps?.(ops);
    this.changed();
  }

  /**
   * Note how to put back what `ops` are about to change. The transport is not undoable (play/stop is
   * not an edit to the song). An entity that did not exist comes back as deleted; a field that had no
   * value comes back as null (every view ignores a null) — never as "missing", which LWW cannot express.
   */
  private remember(ops: readonly Op[], gesture?: string): void {
    const undo: Omit<Op, "stamp">[] = [];
    const seen = new Set<string>();
    for (const o of ops) {
      if ((o.kind === "song" && !UNDOABLE_SONG.has(o.field) && o.id !== KIT_ID) || o.field === "play") continue; // the transport and the launcher are performance, not edits
      const ent = this.docState.entities[o.kind]?.[o.id];
      if (!ent) {
        const k = `${o.kind}/${o.id}/deleted`;
        if (!seen.has(k)) (seen.add(k), undo.push({ kind: o.kind, id: o.id, field: "deleted", value: true }));
        continue;
      }
      const k = `${o.kind}/${o.id}/${o.field}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const prev = ent[o.field]?.value;
      undo.push({ kind: o.kind, id: o.id, field: o.field, value: prev === undefined ? (o.field === "deleted" || o.id === KIT_ID ? false : null) : prev });
    }
    if (undo.length === 0) return;
    // Redo writes the ops again — and lifts the tombstone undo put on anything they CREATED.
    const created = undo.filter((u) => u.field === "deleted" && u.value === true && !ops.some((o) => o.kind === u.kind && o.id === u.id && o.field === "deleted"));
    const redo = [...ops.filter((o) => (o.kind !== "song" || UNDOABLE_SONG.has(o.field) || o.id === KIT_ID) && o.field !== "play").map(({ kind, id, field, value }) => ({ kind, id, field, value })), ...created.map((u) => ({ ...u, value: false }))];
    const last = this.undoStack[this.undoStack.length - 1];
    const now = this.d.stampMs();
    if (gesture && !this.batching && last?.key === gesture && now - (last.at ?? 0) < GESTURE_JOIN_MS) {
      // The same drag, still going: keep the values from before it began; redo goes to where it is now.
      last.redo.push(...redo);
      last.at = now;
      this.redoStack = [];
      return;
    }
    if (this.batching) {
      // Earlier ops in the batch already hold the ORIGINAL values: keep theirs.
      const have = new Set(this.batching.undo.map((u) => `${u.kind}/${u.id}/${u.field}`));
      this.batching.undo.push(...undo.filter((u) => !have.has(`${u.kind}/${u.id}/${u.field}`)));
      this.batching.redo.push(...redo);
      return;
    }
    this.undoStack.push({ undo, redo, key: gesture, at: now });
    if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Every block hit in the scheduler's window, with the block it belongs to. */
  private hits(): Hit[] {
    const c = this.clock;
    if (!c.playing) return [];
    const now = this.d.nowServerMs();
    const from = tickAt(c, now);
    const to = tickAt(c, now + this.lookahead + (this.d.wakeMs ?? WAKE_MS) * 2);
    const pl = this.playableIn(from, to);
    const blocks = new Map(pl.regions.map((b) => [b.id, b]));
    // A TEMPO CHANGE re-plans every audio voice sounding across it (its rate, its warp): each hit is cut
    // there, and the piece after the cut is its own voice — also for a hit that began before the window.
    const cuts = tempoCuts(c.tempoMap, ticksPerBar(c.timeSig), from - 1e9, to + 1e9);
    const raw = blockEvents(pl.regions, from, to).map((e) => ({ tick: e.tick, block: blocks.get(e.blockId)!, maxTicks: e.maxTicks, into: e.into }));
    for (const cut of cuts.filter((t) => t >= from && t < to))
      for (const b of pl.regions) {
        const h = blockHitAt(b, cut);
        if (h && h.tick < cut) raw.push({ tick: h.tick, block: b, maxTicks: h.maxTicks, into: h.into });
      }
    const region = raw
      .flatMap((h) => splitHit(h, cuts))
      .filter((h) => h.tick >= from && h.tick < to)
      .map((h) => ({ ...h, id: this.hitId(h.block.id, h.tick) }))
      .filter((h, i, all) => all.findIndex((x) => x.id === h.id) === i); // a hit found both ways, once
    const pads = padClipHits(pl.pads, from, to).map((h) => ({ ...h, id: this.hitId(h.block.id, h.tick) }));
    return [...region, ...pads];
  }

  /** Sound one hit at ctx time `at`, `intoTicks` into it (a chase starts a voice mid-block). */
  private voice(h: Hit, at: number, serverMs: number, intoTicks: number): (() => void) | void {
    let buf = this.d.voiceOf(h.block.source);
    if (!buf) return; // not baked here yet: silent this pass, never late (I4)
    let block = h.block;
    // An AUDIO clip plays its warp — the song's tempo at its own pitch — once it is baked (a pad hit
    // keeps its varispeed: its pitch is part of its sound).
    if (block.srcBpm && !block.id.includes("~")) {
      const w = this.d.warpedOf?.(block.source, block.srcBpm, bpmAt(this.clock, h.tick), block.warp);
      if (w) {
        buf = w;
        block = { ...block, srcBpm: undefined, warp: undefined };
      }
    }
    const base = h.into ?? 0; // where in the content this hit begins
    const plan = voicePlan(block, base + h.maxTicks, base + intoTicks, bpmAt(this.clock, h.tick), buf.duration); // the tempo in force where it sounds
    if (!plan) return;
    const { offsetSec, durSec, rate } = plan;
    const stop = this.d.playBuffer(buf, at, offsetSec, durSec, rate, block.gain ?? 1, block.lane, plan.steps && plan);
    const endsAt = serverMs + plan.lenSec * 1000;
    const entry: Voice = { stop: () => stop?.(), stopAt: (ctx) => stop?.(ctx), endsAt, sig: h.sig ?? blockSig(h.block), end: h.tick + h.maxTicks };
    this.voices.set(h.id, entry);
    return () => {
      entry.stop();
      if (this.voices.get(h.id) === entry) this.voices.delete(h.id);
    };
  }

  private stopAll(): void {
    for (const v of this.voices.values()) v.stop();
    this.voices.clear();
  }

  /**
   * The document changed. Re-plan from now, without doubling or stranding a voice:
   *  - the TRANSPORT changed (play, stop, seek, tempo): every voice is wrong now — stop them all;
   *  - a BLOCK changed: stop only voices whose block moved, changed or vanished;
   * then, while playing, CHASE: every block that should be sounding now but has no voice starts at
   * once, offset into its audio. That is also how a board that heard "play" late catches up.
   */
  private changed(): void {
    const now = this.d.nowServerMs();
    const c = this.clock;
    if (this.arrRec) {
      // Every setpoint a track's launcher takes while recording (ours or the room's), from when it came.
      const t = Math.max(this.arrRec.from, this.perfAt(now));
      for (const l of this.lanes) {
        const h = this.arrRec.hist.get(l.id) ?? [];
        this.arrRec.hist.set(l.id, h);
        if (JSON.stringify(h[h.length - 1]?.play ?? null) !== JSON.stringify(l.play)) h.push({ t: h.length ? t : this.arrRec.from, play: l.play });
      }
    }
    // The tempo IN FORCE now — a scene tempo still waiting for its bar changes nothing that sounds yet
    // (voices planned past that bar are re-planned by the reset below, at the new tempo).
    const bpmNow = bpmAt(c, Math.max(0, tickAt(c, now)));
    const tsig = JSON.stringify([c.playing, c.anchor, bpmNow, this.loop]);
    const rateSig = JSON.stringify([c.playing, bpmNow]);
    for (const [id, v] of this.voices) if (v.endsAt <= now) this.voices.delete(id);
    if (tsig !== this.transportSig && rateSig !== this.rateSig) {
      // Started, stopped, or a new tempo: every voice is wrong now.
      this.transportSig = tsig;
      this.rateSig = rateSig;
      this.stopAll();
    } else {
      if (tsig !== this.transportSig) {
        // The ARRANGEMENT moved (a seek, the loop brace) at the same rate: its voices are wrong now, but
        // launched clips run on performance time — which did not jump — so theirs play on.
        this.transportSig = tsig;
        for (const [id, v] of this.voices)
          if (!id.startsWith("block:s:")) {
            v.stop();
            this.voices.delete(id);
          }
      }
      // What is still meant to sound around now — its signature, and where it now ENDS: a voice whose
      // clip changed is stopped; one whose clip just got SHORTER (a launch line, a stop, a clip placed
      // over it) keeps sounding and is cut exactly where its clip now ends — no restart, no click.
      const t = tickAt(c, now);
      const pl = this.playableIn(t, t + 1);
      const live = new Map<string, { sig: string; end: number }>();
      for (const b of pl.regions) live.set(b.id, { sig: blockSig(b), end: b.startTick + b.lengthTicks });
      for (const p of pl.pads) for (const n of p.notes) live.set(`${p.id}~${n.id}`, { sig: noteSig(p, n), end: p.startTick + p.lengthTicks });
      for (const [id, v] of this.voices) {
        const blockId = id.slice("block:".length, id.lastIndexOf("@"));
        const l = live.get(blockId);
        if (!l || l.sig !== v.sig) {
          v.stop();
          this.voices.delete(id);
        } else if (l.end < v.end) {
          const ms = serverMsAtTick(c, l.end);
          if (ms !== null) v.stopAt(this.d.toCtxTime(ms));
          v.end = l.end;
        }
      }
    }
    this.scheduler.reset(now);
    if (c.playing) {
      this.chase(now);
      if (!this.scheduler.running) this.scheduler.start();
      else this.scheduler.wake();
    } else if (this.scheduler.running) this.scheduler.stop();
    this.d.onChange?.();
  }

  private chase(now: number): void {
    const c = this.clock;
    // From the earliest moment that can still SOUND on time — not the audible "now", already past.
    now = Math.max(now, this.earliest());
    const nowTick = tickAt(c, now);
    const cuts = tempoCuts(c.tempoMap, ticksPerBar(c.timeSig), -1e9, 1e12);
    for (const b of this.playableIn(nowTick, nowTick + 1).regions) {
      const whole = blockHitAt(b, nowTick);
      if (!whole) continue;
      // The piece of it sounding now (a hit is cut at each tempo change — hits() does the same).
      const h = splitHit(whole, cuts).find((p) => nowTick >= p.tick && nowTick < p.tick + p.maxTicks) ?? whole;
      const id = this.hitId(b.id, h.tick);
      if (this.voices.has(id)) continue;
      this.voice({ id, tick: h.tick, block: b, maxTicks: h.maxTicks, into: h.into }, this.d.toCtxTime(now), now, nowTick - h.tick);
    }
  }
}

/**
 * How one block hit sounds: where in the baked audio it starts, for how long, at what rate. Shared by
 * live playback and the offline RENDER (render.ts), so an exported file cannot drift from what plays.
 * `intoTicks` > 0 = starting mid-hit (a chase). Null when nothing would sound.
 */
export function voicePlan(block: Block, maxTicks: number, intoTicks: number, bpm: number, bufDuration: number): VoicePlan | null {
  const songSecPerTick = 60 / bpm / PPQ;
  if (block.srcBpm && block.warp?.length) {
    // WARP MARKERS, varispeed: one voice whose RATE steps at each marker (an AudioParam schedule), so
    // every pinned moment lands on its beat with no seam — until the key-locked bake replaces it.
    const steps: [number, number][] = [];
    let lenSec = 0;
    let durSec = 0;
    const pieces = warpPieces(block.srcBpm, block.warp, intoTicks, maxTicks);
    for (const p of pieces) {
      if (p.s0 >= bufDuration) break;
      const rate = (p.s1 - p.s0) / ((p.t1 - p.t0) * songSecPerTick);
      const s1 = Math.min(p.s1, bufDuration);
      steps.push([lenSec, rate]);
      lenSec += (s1 - p.s0) / rate;
      durSec += s1 - p.s0;
    }
    if (!(durSec > 0.001)) return null;
    return { offsetSec: pieces[0].s0, durSec, rate: steps[0][1], lenSec, steps: steps.length > 1 ? steps : undefined };
  }
  const rate = (block.srcBpm ? bpm / block.srcBpm : 1) * 2 ** ((block.pitch ?? 0) / 12);
  const offsetSec = intoTicks * songSecPerTick * rate;
  const durSec = Math.min(bufDuration - offsetSec, (maxTicks - intoTicks) * songSecPerTick * rate);
  return durSec > 0.001 ? { offsetSec, durSec, rate, lenSec: durSec / rate } : null;
}

/** How one voice plays: `durSec` of buffer from `offsetSec`, lasting `lenSec` of output; at `rate`, or
 *  (warp markers, unbaked) stepping through `steps` — [output s from the voice's start, rate]. */
export interface VoicePlan {
  offsetSec: number;
  durSec: number;
  rate: number;
  lenSec: number;
  steps?: readonly (readonly [number, number])[];
}

/**
 * EDGE FADES — where a voice CUTS its waveform, it fades (Ableton: 4 ms fades on clip edges). Only
 * there: a voice that starts at the top of its slice keeps its transient (a drum hit must not be
 * softened), and one that runs to the end of its slice ends where the slice ends. A voice that enters
 * MID-content (a chase, a left-trimmed clip, a legato launch) fades in; one that stops before its
 * slice is over (a clip end, a launch line, a clip placed over it) fades out.
 */
export const FADE_SEC = 0.004;
export function edgeFades(offsetSec: number, durSec: number, bufDuration: number): { in: boolean; out: boolean } {
  return { in: offsetSec > 0.0005, out: offsetSec + durSec < bufDuration - 0.0005 };
}

/** A source's length on the song grid: its duration in SOURCE BEATS, in ticks. */
export function naturalTicks(source: SourceRef, srcBpm: number): number {
  return Math.round(((source.end - source.start) * srcBpm * PPQ) / 60);
}

/** The song (transport) fields that are EDITS, not performance: undo takes them back. */
const UNDOABLE_SONG = new Set(["tempoAuto"]);

/** What a voice depends on. NOT the length: a clip that only gets shorter keeps its voice, cut at its new end. */
const blockSig = (b: Block) => b.sig ?? JSON.stringify([b.startTick, b.loopTicks, b.offsetTicks, b.source, b.gain, b.srcBpm, warpKey(b.warp), b.pitch ?? 0]);

interface Voice {
  stop: () => void;
  /** Stop at a ctx time (a clip that got shorter while it sounds). */
  stopAt: (ctx: number) => void;
  endsAt: number;
  sig: string;
  /** The tick it is planned to stop at. */
  end: number;
}

/** Contiguous stretches of one clip at one phase are ONE clip on the timeline (a recorded launch). */
function mergeClipSegments(segs: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const s of [...segs].sort((a, b) => a.start - b.start)) {
    const l = out[out.length - 1];
    if (l && l.kind === s.kind && l.clip === s.clip && l.origin === s.origin && l.end === s.start) l.end = s.end;
    else out.push({ ...s });
  }
  return out;
}

const DEFAULT_LAUNCH_SETTINGS = normalizeLaunch({});
void OPEN_END;

/**
 * Every note of every PAD CLIP sounding in [from, to), loops expanded — as hits the same voice path plays
 * (and the offline render places). Each note is a one-shot of its pad's kit sound, cut at the clip end;
 * the pad's PITCH folds into its tempo ratio (2^(st/12)), velocity into its gain.
 */
export function padClipHits(pats: readonly PatternView[], from: number, to: number): Hit[] {
  const out: Hit[] = [];
  for (const p of pats) {
    const end = p.startTick + p.lengthTicks;
    if (end <= from || p.startTick >= to || !(p.loopTicks > 0)) continue;
    // Repeats run from where the content's tick 0 lands — before the clip start if it is left-trimmed.
    const cs = p.startTick - blockPhase(p).offset;
    // A GROOVE (groove.ts) moves hits — up to half a step later — so start one pass early.
    const origin = p.id.split(/[#^]/)[0]; // the clip's own id (not a piece's or a pass's): the dice's seed
    for (let base = cs + Math.max(0, Math.floor((Math.max(from, p.startTick) - cs) / p.loopTicks) - (p.groove ? 1 : 0)) * p.loopTicks; base < Math.min(end, to); base += p.loopTicks) {
      const pass = Math.round((base - cs) / p.loopTicks);
      for (const n of p.notes) {
        if (n.tick >= p.loopTicks) continue;
        const t = base + grooveTick(n.tick, p.groove, hash32(`${origin}~${n.id}`), pass);
        if (t < p.startTick || t < from || t >= to || t >= end) continue;
        const kp = p.kit[n.pad];
        if (!kp) continue;
        // TEMPO: synced to the song (srcBpm), or FREE at its own speed; PITCH on top (varispeed).
        const srcBpm = kp.free ? undefined : kp.srcBpm;
        const block: Block = { id: `${p.id}~${n.id}`, lane: p.lane, startTick: t, lengthTicks: end - t, source: kp.source, srcBpm, pitch: kp.pitch, gain: (kp.gain ?? 1) * (n.velocity / 100) };
        out.push({ id: `block:${p.id}~${n.id}@${t}`, tick: t, block, maxTicks: end - t, sig: noteSig(p, n) });
      }
    }
  }
  return out.sort((a, b) => a.tick - b.tick || (a.id < b.id ? -1 : 1));
}

const noteSig = (p: PatternView, n: { pad: number; tick: number; velocity: number }) => JSON.stringify([p.sig ?? p.startTick, p.loopTicks, p.offsetTicks, p.kit[n.pad], n.tick, n.velocity, p.groove ?? null]);

/**
 * A deck's take loop as a clip: its events (loop-relative ticks on the deck's grid, which shares the
 * song's PPQ) over its loop length, each pad sounding what `kitOf` says it sounds like now. Pads that
 * cannot be recorded (kitOf → null) are left out; null if nothing is left.
 */
export function clipFromTake(loopTicks: number, events: readonly { pad: number; tick: number; velocity: number }[], kitOf: (pad: number) => KitPad | null, name?: string): ClipSpec | null {
  const kit: Record<number, KitPad> = {};
  const notes: ClipSpec["notes"] = [];
  for (const e of events) {
    const kp = kit[e.pad] ?? kitOf(e.pad);
    if (!kp || !(e.tick >= 0 && e.tick < loopTicks)) continue;
    kit[e.pad] = kp;
    notes.push({ pad: e.pad, tick: e.tick, velocity: e.velocity });
  }
  return notes.length && loopTicks > 0 ? { lengthTicks: loopTicks, loopTicks, notes: notes.sort((a, b) => a.tick - b.tick), kit, name } : null;
}

const clampVel = (v: number) => Math.max(1, Math.min(127, Math.round(v)));
