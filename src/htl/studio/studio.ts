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
  applyAll,
  blockCount,
  emptyDoc,
  lanes,
  packDoc,
  putLane,
  putRegionBlock,
  putTransport,
  regionBlocks,
  remove,
  transportOf,
  unpackOps,
} from "./arrangement";
import { type Block, blockEvents } from "./block";
import type { SourceRef } from "./source";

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
  lookaheadMs?: number;
  wakeMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

type Hit = ClockEvent & { block: Block; maxTicks: number };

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
  /** The song position now, in ticks. */
  get positionTick(): number {
    return tickAt(this.clock, this.d.nowServerMs());
  }
  /** Every distinct source the song needs — what the bake layer should warm. */
  get sources(): SourceRef[] {
    const seen = new Set<string>();
    const out: SourceRef[] = [];
    for (const b of this.blocks) {
      const k = JSON.stringify(b.source);
      if (!seen.has(k)) (seen.add(k), out.push(b.source));
    }
    return out;
  }

  // ── transport (local) ──────────────────────────────────────────────────────────────────────────

  play(fromTick?: number): void {
    const c = this.clock;
    const at = this.earliest() + PLAY_LEAD_MS;
    this.edit(putTransport(this.stamp(), { playing: true, anchorServerMs: at, anchorTick: fromTick ?? tickAt(c, this.d.nowServerMs()), bpm: this.bpm, num: c.timeSig.num }));
  }
  stop(): void {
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

  /** Copy a block to right after itself (the "copy/repeat" move). Returns the new block's id. */
  duplicateBlock(id: string): string | null {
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
    return blockEvents([...blocks.values()], from, to).map((e) => ({ id: e.id, tick: e.tick, block: blocks.get(e.blockId)!, maxTicks: e.maxTicks }));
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
    const entry = { stop: () => stop?.(), endsAt, sig: blockSig(h.block) };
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
