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
  type PatternView,
  putLane,
  putPatternBlock,
  putRegionBlock,
  putTransport,
  regionBlocks,
  remove,
  transportOf,
  unpackOps,
} from "./arrangement";
import { type Block, blockEvents } from "./block";
import type { SourceRef } from "./source";
import { quantizeTick, TC_DEFAULT } from "../clock/timingCorrect";
import { ticksPerBar } from "../clock/songClock";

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
  /** Sound `buf` at ctx time `at`, from `offsetSec` into it, for `durSec` of buffer time, at `rate`. */
  playBuffer: (buf: AudioBuffer, at: number, offsetSec: number, durSec: number, rate: number, gain: number) => (() => void) | void;
  /** This board's baked audio for a source, or null if not (yet) baked here. Synchronous. */
  voiceOf: (source: SourceRef) => AudioBuffer | null;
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

type Hit = ClockEvent & { block: Block; maxTicks: number; sig?: string };

/** A recording in progress (this device's: arm and record are LOCAL state, like Ableton's arm). */
interface Recording {
  lane: string;
  startTick: number;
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

/** Where a new clip lands. Defaults: the ARMED track (else a new one), at the playhead's bar. */
export interface ClipTarget {
  lane?: string;
  startTick?: number;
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
  private readonly voices = new Map<string, { stop: () => void; endsAt: number; sig: string }>();
  private transportSig = "";
  private armedLane: string | null = null;
  private rec: Recording | null = null;
  private recSeq = 0;
  private heard: Heard[] = [];

  constructor(private readonly d: StudioDeps) {
    this.lookahead = d.lookaheadMs ?? LANE_LOOKAHEAD_MS;
    this.scheduler = new Scheduler<Hit>({
      nowServerMs: d.nowServerMs,
      toCtxTime: d.toCtxTime,
      state: () => this.clock,
      events: () => this.hits(),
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
  get bpm(): number {
    return bpmAt(this.clock, 0);
  }
  get lanes() {
    return lanes(this.docState);
  }
  get blocks(): Block[] {
    return regionBlocks(this.docState);
  }
  /** Pad clips (pattern blocks) with their notes and kits. */
  get patterns(): PatternView[] {
    return patterns(this.docState);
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
  /** The song position now, in ticks. */
  get positionTick(): number {
    return tickAt(this.clock, this.d.nowServerMs());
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
    return out;
  }

  // ── transport (local) ──────────────────────────────────────────────────────────────────────────

  play(fromTick?: number): void {
    const c = this.clock;
    const at = this.earliest() + PLAY_LEAD_MS;
    this.edit(putTransport(this.stamp(), { playing: true, anchorServerMs: at, anchorTick: fromTick ?? tickAt(c, this.d.nowServerMs()), bpm: this.bpm, num: c.timeSig.num }));
  }
  stop(): void {
    if (this.rec) this.stopRecording();
    const c = this.clock;
    const now = this.d.nowServerMs();
    this.edit(putTransport(this.stamp(), { playing: false, anchorServerMs: now, anchorTick: tickAt(c, now), bpm: this.bpm, num: c.timeSig.num }));
  }
  seek(tick: number): void {
    const c = this.clock;
    // While playing, the jump lands PLAY_LEAD_MS out, like a start, so every board makes it together.
    const at = c.playing ? this.earliest() + PLAY_LEAD_MS : this.d.nowServerMs();
    this.edit(putTransport(this.stamp(), { playing: c.playing, anchorServerMs: at, anchorTick: Math.max(0, tick), bpm: this.bpm, num: c.timeSig.num }));
  }
  setTempo(bpm: number): void {
    const c = this.clock;
    const now = this.d.nowServerMs();
    // Re-anchored at now, so the playhead does not jump: only the rate from here on changes.
    this.edit(putTransport(this.stamp(), { playing: c.playing, anchorServerMs: now, anchorTick: tickAt(c, now), bpm, num: c.timeSig.num }));
  }

  // ── editing (local) ────────────────────────────────────────────────────────────────────────────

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

  /** Stretch or shrink a block; a looping block repeats its source to fill the new length. */
  resizeBlock(id: string, lengthTicks: number): void {
    if (!(lengthTicks > 0)) return;
    this.edit([{ kind: "block", id, field: "lengthTicks", value: Math.round(lengthTicks), stamp: this.stamp() }]);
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
    this.rec = { lane, startTick: Math.max(0, tickAt(c, Math.max(this.d.nowServerMs(), c.anchor.serverMs))), notes: [], kit: {} };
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
    const kp = this.d.padSource?.(pad);
    if (!kp) return null;
    const velocity = opts.velocity ?? 100;
    const n = this.recSeq++;
    const c = this.clock;
    const songTick = c.playing && atServerMs >= c.anchor.serverMs ? tickAt(c, atServerMs) : null;
    const wasEmpty = this.heard.length === 0;
    this.heard.push({ n, pad, atMs: atServerMs, songTick, grid: opts.grid ?? null, velocity, kit: kp });
    if (this.heard.length > MAX_CLIP_NOTES) this.heard.splice(0, this.heard.length - MAX_CLIP_NOTES);
    const r = this.rec;
    if (r) {
      const tick = quantizeTick(tickAt(c, atServerMs), TC_DEFAULT);
      // (earlier than this is the count-in, not the take)
      if (tick >= r.startTick - PPQ / 8) {
        r.kit[pad] ??= kp;
        r.notes.push({ n, pad, tick: Math.max(r.startTick, tick), velocity });
      }
    }
    if (wasEmpty) this.d.onChange?.(); // CAPTURE just became possible
    return n;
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
  placeClip(spec: ClipSpec, at: ClipTarget = {}): string | null {
    if (spec.notes.length === 0 || blockCount(this.docState) >= MAX_BLOCKS) return null;
    const lane = at.lane ?? this.armed ?? this.addLane(spec.name ?? `Track ${this.lanes.length + 1}`);
    const id = this.mint("clip");
    const notes = spec.notes.slice(-MAX_CLIP_NOTES).map((x, i) => ({ id: `${i}`, pad: x.pad, tick: Math.max(0, Math.round(x.tick)), velocity: x.velocity }));
    this.edit(
      putPatternBlock(id, this.stamp(), {
        lane,
        startTick: Math.max(0, Math.round(at.startTick ?? this.playheadBar())),
        lengthTicks: Math.max(1, Math.round(spec.lengthTicks)),
        loopTicks: Math.max(1, Math.round(spec.loopTicks)),
        kit: spec.kit,
        notes: packNotes(notes),
        name: spec.name,
      }),
    );
    return id;
  }

  /** End the take: lay it down as one pad clip on the armed track, starting on the bar where the take
   *  began, a whole number of bars long, looping over itself. Returns the clip id (null if empty). */
  stopRecording(): string | null {
    const r = this.rec;
    this.rec = null;
    if (!r || r.notes.length === 0 || blockCount(this.docState) >= MAX_BLOCKS) {
      this.d.onChange?.();
      return null;
    }
    const bar = ticksPerBar(this.clock.timeSig);
    const start = Math.floor(r.startTick / bar) * bar;
    const endTick = Math.max(tickAt(this.clock, this.d.nowServerMs()), ...r.notes.map((x) => x.tick + 1));
    const length = Math.max(bar, Math.ceil((endTick - start) / bar) * bar);
    const id = this.mint("clip");
    const notes = r.notes.map((x, i) => ({ id: `${i}`, pad: x.pad, tick: x.tick - start, velocity: x.velocity }));
    this.edit(putPatternBlock(id, this.stamp(), { lane: r.lane, startTick: start, lengthTicks: length, loopTicks: length, kit: r.kit, notes: packNotes(notes) }));
    return id;
  }

  /** Copy a block to right after itself (the "copy/repeat" move). Returns the new block's id. */
  duplicateBlock(id: string): string | null {
    const p = this.patterns.find((x) => x.id === id);
    if (p) {
      if (blockCount(this.docState) >= MAX_BLOCKS) return null;
      const nid = this.mint("clip");
      this.edit(putPatternBlock(nid, this.stamp(), { lane: p.lane, startTick: p.startTick + p.lengthTicks, lengthTicks: p.lengthTicks, loopTicks: p.loopTicks, kit: p.kit, notes: packNotes(p.notes), name: p.name }));
      return nid;
    }
    const b = this.blocks.find((x) => x.id === id);
    if (!b || blockCount(this.docState) >= MAX_BLOCKS) return null;
    const nid = this.mint("blk");
    this.edit(putRegionBlock(nid, this.stamp(), { lane: b.lane, startTick: b.startTick + b.lengthTicks, lengthTicks: b.lengthTicks, loopTicks: b.loopTicks, source: b.source, gain: b.gain, srcBpm: b.srcBpm }));
    return nid;
  }

  removeBlock(id: string): void {
    this.edit(remove("block", id, this.stamp()));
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

  private edit(ops: Op[]): void {
    this.docState = applyAll(this.docState, ops);
    this.d.onOps?.(ops);
    this.changed();
  }

  /** Every block hit in the scheduler's window, with the block it belongs to. */
  private hits(): Hit[] {
    const c = this.clock;
    if (!c.playing) return [];
    const now = this.d.nowServerMs();
    const from = tickAt(c, now);
    const to = tickAt(c, now + this.lookahead + (this.d.wakeMs ?? WAKE_MS) * 2);
    const blocks = new Map(this.blocks.map((b) => [b.id, b]));
    const region = blockEvents([...blocks.values()], from, to).map((e) => ({ id: e.id, tick: e.tick, block: blocks.get(e.blockId)!, maxTicks: e.maxTicks }));
    return [...region, ...padClipHits(this.patterns, from, to)];
  }

  /** Sound one hit at ctx time `at`, `intoTicks` into it (a chase starts a voice mid-block). */
  private voice(h: Hit, at: number, serverMs: number, intoTicks: number): (() => void) | void {
    const buf = this.d.voiceOf(h.block.source);
    if (!buf) return; // not baked here yet: silent this pass, never late (I4)
    const plan = voicePlan(h.block, h.maxTicks, intoTicks, this.bpm, buf.duration);
    if (!plan) return;
    const { offsetSec, durSec, rate } = plan;
    const stop = this.d.playBuffer(buf, at, offsetSec, durSec, rate, h.block.gain ?? 1);
    const endsAt = serverMs + (durSec / rate) * 1000;
    const entry = { stop: () => stop?.(), endsAt, sig: h.sig ?? blockSig(h.block) };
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
    const tsig = JSON.stringify([c.playing, c.anchor, c.tempoMap]);
    for (const [id, v] of this.voices) if (v.endsAt <= now) this.voices.delete(id);
    if (tsig !== this.transportSig) {
      this.transportSig = tsig;
      this.stopAll();
    } else {
      const live = new Map(this.blocks.map((b) => [b.id, blockSig(b)]));
      for (const p of this.patterns) for (const n of p.notes) live.set(`${p.id}~${n.id}`, noteSig(p, n));
      for (const [id, v] of this.voices) {
        const blockId = id.slice("block:".length, id.lastIndexOf("@"));
        if (live.get(blockId) !== v.sig) {
          v.stop();
          this.voices.delete(id);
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
    for (const b of this.blocks) {
      if (nowTick < b.startTick || nowTick >= b.startTick + b.lengthTicks) continue;
      const step = b.loopTicks && b.loopTicks > 0 ? b.loopTicks : b.lengthTicks;
      const k = Math.floor((nowTick - b.startTick) / step);
      const hitTick = b.startTick + k * step;
      const id = `block:${b.id}@${hitTick}`;
      if (this.voices.has(id)) continue;
      const maxTicks = Math.min(step, b.startTick + b.lengthTicks - hitTick);
      this.voice({ id, tick: hitTick, block: b, maxTicks }, this.d.toCtxTime(now), now, nowTick - hitTick);
    }
  }
}

/**
 * How one block hit sounds: where in the baked audio it starts, for how long, at what rate. Shared by
 * live playback and the offline RENDER (render.ts), so an exported file cannot drift from what plays.
 * `intoTicks` > 0 = starting mid-hit (a chase). Null when nothing would sound.
 */
export function voicePlan(block: Block, maxTicks: number, intoTicks: number, bpm: number, bufDuration: number): { offsetSec: number; durSec: number; rate: number } | null {
  const rate = block.srcBpm ? bpm / block.srcBpm : 1;
  const songSecPerTick = 60 / bpm / PPQ;
  const offsetSec = intoTicks * songSecPerTick * rate;
  const durSec = Math.min(bufDuration - offsetSec, (maxTicks - intoTicks) * songSecPerTick * rate);
  return durSec > 0.001 ? { offsetSec, durSec, rate } : null;
}

/** A source's length on the song grid: its duration in SOURCE BEATS, in ticks. */
export function naturalTicks(source: SourceRef, srcBpm: number): number {
  return Math.round(((source.end - source.start) * srcBpm * PPQ) / 60);
}

const blockSig = (b: Block) => JSON.stringify([b.startTick, b.lengthTicks, b.loopTicks, b.source, b.gain, b.srcBpm]);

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
    for (let base = p.startTick + Math.max(0, Math.floor((from - p.startTick) / p.loopTicks)) * p.loopTicks; base < Math.min(end, to); base += p.loopTicks) {
      for (const n of p.notes) {
        if (n.tick >= p.loopTicks) continue;
        const t = base + n.tick;
        if (t < from || t >= to || t >= end) continue;
        const kp = p.kit[n.pad];
        if (!kp) continue;
        const srcBpm = kp.srcBpm ? kp.srcBpm / 2 ** ((kp.pitch ?? 0) / 12) : undefined;
        const block: Block = { id: `${p.id}~${n.id}`, lane: p.lane, startTick: t, lengthTicks: end - t, source: kp.source, srcBpm, gain: (kp.gain ?? 1) * (n.velocity / 100) };
        out.push({ id: `block:${p.id}~${n.id}@${t}`, tick: t, block, maxTicks: end - t, sig: noteSig(p, n) });
      }
    }
  }
  return out.sort((a, b) => a.tick - b.tick || (a.id < b.id ? -1 : 1));
}

const noteSig = (p: PatternView, n: { pad: number; tick: number; velocity: number }) => JSON.stringify([p.startTick, p.lengthTicks, p.loopTicks, p.kit[n.pad], n.tick, n.velocity]);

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
