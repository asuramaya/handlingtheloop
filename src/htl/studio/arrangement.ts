// THE ARRANGEMENT DOCUMENT — lanes, blocks and recorded notes as one shared object (§3.1, §6).
//
// ★ BUILT MULTIPLAYER FROM THE FIRST COMMIT (§6). Every change is an ABSOLUTE SETPOINT on one field
// of one stably-identified entity — `block/<id>.startTick = 17280`, never "move it right a bar"
// (I2). Each field keeps the write with the highest stamp (server ms, then author) — last-writer-wins
// per field, the simplest correct CRDT. Deleting is a tombstone: `deleted = true` under the same rule,
// so a delete and a concurrent edit resolve the same way on every device.
//
// The property that makes it safe to share, and the one the tests hammer: APPLYING THE SAME SET OF
// OPS IN ANY ORDER YIELDS THE SAME DOCUMENT. Devices never need to agree on delivery order — only on
// the set of ops — which is exactly what an unreliable socket gives you.
//
// ★ A RECORDED NOTE IS ITS OWN ENTITY, not an element of an array on its block. Two people overdubbing
// one loop at once each add notes with their own ids (take.ts: `${author}:${n}`), so both sets merge;
// had the notes been one array field, last-writer-wins would have kept ONE person's take and silently
// dropped the other's.
//
// The document is control data only (I1): sources are SourceRefs, never audio.

import type { Block } from "./block";
import { type LaunchSettings, normalizeLaunch, normalizePlay, type PlaySetpoint } from "./session";
import { type Groove, normalizeGroove } from "./groove";
import { type Envelope, envelopeAt, normalizeEnvelope } from "./automation";
import { normalizeWarp, type WarpMarkers } from "./warp";
import { normalizeTempoAuto, type TempoAuto, unrolledMap } from "./tempo";
import type { SourceRef } from "./source";
import { MAX_BPM, MIN_BPM, PPQ, type SongClockState } from "../clock/songClock";

export interface Stamp {
  readonly t: number; // server ms (ClockSync), so stamps from different devices are comparable
  readonly author: string; // breaks ties deterministically
}

export type Kind = "lane" | "block" | "note" | "song";
export const KINDS: readonly Kind[] = ["lane", "block", "note", "song"];

/** One setpoint. `value: undefined` is not allowed — delete with `field: "deleted", value: true`. */
export interface Op {
  readonly kind: Kind;
  readonly id: string;
  readonly field: string;
  readonly value: unknown;
  readonly stamp: Stamp;
}

interface Cell {
  value: unknown;
  stamp: Stamp;
}

/** kind -> id -> field -> winning cell. Exposed read-only through the views below. */
export interface ArrangementDoc {
  readonly entities: Readonly<Record<Kind, Readonly<Record<string, Readonly<Record<string, Cell>>>>>>;
}

export function emptyDoc(): ArrangementDoc {
  return { entities: { lane: {}, block: {}, note: {}, song: {} } };
}

/** Total order on stamps: time, then author. Equal stamps are the SAME write. */
export function after(a: Stamp, b: Stamp): boolean {
  return a.t !== b.t ? a.t > b.t : a.author > b.author;
}

/** Apply one op. Pure; returns the input unchanged when the op loses. */
export function apply(doc: ArrangementDoc, op: Op): ArrangementDoc {
  if (op.value === undefined) throw new TypeError("op.value must be defined; delete with field 'deleted'");
  if (!KINDS.includes(op.kind)) return doc; // a newer peer's kind this build does not know: ignore, never throw
  const cur = doc.entities[op.kind]?.[op.id]?.[op.field];
  if (cur && !after(op.stamp, cur.stamp)) {
    // Loses, or is the same write delivered twice. Equal stamps with different values would mean an
    // author reused a stamp — resolve deterministically by value so order still cannot matter.
    if (!(cur.stamp.t === op.stamp.t && cur.stamp.author === op.stamp.author && JSON.stringify(op.value) > JSON.stringify(cur.value))) return doc;
  }
  const entity = { ...(doc.entities[op.kind][op.id] ?? {}), [op.field]: { value: op.value, stamp: op.stamp } };
  return { entities: { ...doc.entities, [op.kind]: { ...doc.entities[op.kind], [op.id]: entity } } };
}

export function applyAll(doc: ArrangementDoc, ops: readonly Op[]): ArrangementDoc {
  return ops.reduce(apply, doc);
}

// ── convenience constructors (each returns the absolute setpoints for one intent) ────────────────

const fields = (kind: Kind, id: string, stamp: Stamp, values: Record<string, unknown>): Op[] =>
  Object.entries(values).filter(([, v]) => v !== undefined).map(([field, value]) => ({ kind, id, field, value, stamp }));

export const putLane = (id: string, stamp: Stamp, v: { name: string; order: number }) => fields("lane", id, stamp, v);

/** A track's MIXER: level (linear, 1 = unity), pan (−1 … +1), mute, solo. Song data — the room hears
 *  the same mix — and each a separate field, so two people on two faders never undo each other. */
export interface LaneMix {
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
}
export const MAX_LANE_GAIN = 1.5; // +3.5 dB
export const putLaneMix = (id: string, stamp: Stamp, v: Partial<LaneMix>) => fields("lane", id, stamp, v);

/**
 * What each track actually sounds at: its level, unless it is MUTED or another track is SOLOED (and
 * it is not) — then silent. Pure; live playback and the export both use it.
 */
export function laneLevels(ls: readonly LaneView[], atTick?: number): Map<string, { gain: number; pan: number }> {
  const anySolo = ls.some((l) => l.solo);
  return new Map(ls.map((l) => [l.id, { gain: l.mute || (anySolo && !l.solo) ? 0 : levelOf(l, atTick), pan: panOf(l, atTick) }]));
}

/** A track's level at arrangement tick `atTick`: its automation (if it has one and it is not
 *  overridden), else its fader. */
export function levelOf(l: Pick<LaneView, "gain" | "autoGain" | "autoOff">, atTick?: number): number {
  return l.autoGain && !l.autoOff && atTick !== undefined ? envelopeAt(l.autoGain, atTick) : l.gain;
}

/** A track's pan at arrangement tick `atTick`: its pan automation, else its pan knob. */
export function panOf(l: Pick<LaneView, "pan" | "autoPan" | "autoPanOff">, atTick?: number): number {
  return l.autoPan && !l.autoPanOff && atTick !== undefined ? envelopeAt(l.autoPan, atTick) : l.pan;
}

/** Whether a track's level is being driven by its automation. */
export const automated = (l: Pick<LaneView, "autoGain" | "autoOff">) => !!l.autoGain && !l.autoOff;

export const putRegionBlock = (id: string, stamp: Stamp, v: { lane: string; startTick: number; lengthTicks: number; loopTicks?: number; offsetTicks?: number; source: SourceRef; gain?: number; srcBpm?: number; warp?: WarpMarkers; pitch?: number }) =>
  fields("block", id, stamp, { type: "region", ...v, warp: v.warp?.length ? v.warp : undefined });

/** One pad of a pad clip's kit — what that pad SOUNDED like when the clip was recorded, so the clip
 *  owns its sounds and keeps playing after the deck moves on. A bare SourceRef is accepted (older docs). */
export interface KitPad {
  source: SourceRef;
  /** The source track's tempo: played at songBpm / srcBpm (as region blocks are). */
  srcBpm?: number;
  /** Semitones of varispeed repitch (the pad's PITCH). */
  pitch?: number;
  gain?: number;
  /** TEMPO FREE: plays at its own speed (only its pitch changes it), not stretched to the song's tempo. */
  free?: boolean;
}

/** A pad clip's notes, PACKED: "id,pad,tick,vel;…" (ticks relative to the clip start). One field, not
 *  one entity per note: a 500-hit performance as entities would be ~2000 ops in ONE room message. */
export const MAX_CLIP_NOTES = 2048;
export function packNotes(notes: readonly { id: string; pad: number; tick: number; velocity: number }[]): string {
  return notes.slice(0, MAX_CLIP_NOTES).map((n) => `${n.id},${n.pad},${Math.round(n.tick)},${Math.round(n.velocity)}`).join(";");
}
export function unpackNotes(s: unknown): { id: string; pad: number; tick: number; velocity: number }[] {
  if (typeof s !== "string" || !s) return [];
  const out: { id: string; pad: number; tick: number; velocity: number }[] = [];
  for (const part of s.split(";")) {
    const [id, p, t, v] = part.split(",");
    const pad = Number(p);
    const tick = Number(t);
    const velocity = Number(v);
    if (id && Number.isFinite(pad) && Number.isFinite(tick) && Number.isFinite(velocity)) out.push({ id, pad, tick, velocity });
  }
  return out.slice(0, MAX_CLIP_NOTES);
}

/** A pattern block (a PAD CLIP): recorded notes looping over `loopTicks`, each pad sounding its `kit` entry. */
export const putPatternBlock = (
  id: string,
  stamp: Stamp,
  v: { lane: string; startTick: number; lengthTicks: number; loopTicks: number; offsetTicks?: number; kit: Record<number, KitPad | SourceRef>; notes?: string; name?: string; groove?: Groove | null },
) => fields("block", id, stamp, { type: "pattern", ...v });

export const putNote = (id: string, stamp: Stamp, v: { block: string; pad: number; tick: number; velocity: number }) => fields("note", id, stamp, v);

export const remove = (kind: Kind, id: string, stamp: Stamp): Op[] => [{ kind, id, field: "deleted", value: true, stamp }];

// ── views ────────────────────────────────────────────────────────────────────────────────────────

function live(doc: ArrangementDoc, kind: Kind): [string, Record<string, unknown>][] {
  const out: [string, Record<string, unknown>][] = [];
  for (const [id, cells] of Object.entries(doc.entities[kind])) {
    if (cells.deleted?.value === true) continue;
    const plain: Record<string, unknown> = {};
    for (const [f, c] of Object.entries(cells)) plain[f] = c.value;
    // A placed clip's Z: when it was last PUT somewhere (placed, moved, trimmed from the left, moved to
    // another track) — the clip placed last is on top (session.ts visiblePieces).
    let z: Stamp | null = null;
    for (const f of ["type", "startTick", "lane"]) {
      const c = cells[f];
      if (c && (!z || after(c.stamp, z))) z = c.stamp;
    }
    if (z) plain.__z = `${String(Math.max(0, Math.floor(z.t))).padStart(16, "0")}|${z.author}`;
    out.push([id, plain]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A SESSION clip (it sits in a slot of the launcher, not on the timeline). */
const inSlot = (v: Record<string, unknown>) => typeof v.slot === "number" && Number.isInteger(v.slot) && v.slot >= 0;

export interface LaneView extends LaneMix {
  id: string;
  name: string;
  order: number;
  /** The track's launcher setpoint (session.ts): null = it plays its arrangement. */
  play: PlaySetpoint | null;
  /** Volume AUTOMATION (automation.ts), in arrangement ticks; null = none. */
  autoGain: Envelope | null;
  /** A hand on the fader overrode the automation (Ableton's LED) until it is re-enabled. */
  autoOff: boolean;
  /** PAN automation (−1 … +1), and its override. */
  autoPan: Envelope | null;
  autoPanOff: boolean;
  /** ★ WHERE THE TRACK PLAYS (operator, 2026-12-02: "live effects processing … somehow routing to the
   *  racks"): the song's own bus ("master"), or a DECK's channel — its EQ, its effects rack, its
   *  fader and the crossfader, live, as the deck's own audio goes. */
  out: LaneOut;
}

/** "master" (the song bus), a deck ("A"/"B": its whole channel), or ONE CHAIN of a deck's rack, by
 *  name ("A:DRUMS") — the track enters that chain's devices, then the channel. */
export type LaneOut = "master" | "A" | "B" | `${"A" | "B"}:${string}`;
export const normalizeLaneOut = (v: unknown): LaneOut => (typeof v === "string" && /^(A|B)(:[^:]{1,32})?$/.test(v) ? (v as LaneOut) : "master");
/** Route a track: the song bus, or a deck's channel (its rack, live). */
export const putLaneOut = (id: string, stamp: Stamp, out: LaneOut) => fields("lane", id, stamp, { out });

/** A track's launcher setpoint — one op per launch (session.ts). */
export const putLanePlay = (id: string, stamp: Stamp, play: PlaySetpoint) => fields("lane", id, stamp, { play });

const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

export function lanes(doc: ArrangementDoc): LaneView[] {
  return live(doc, "lane")
    .filter(([, v]) => typeof v.name === "string" && typeof v.order === "number")
    .map(([id, v]) => ({ id, name: v.name as string, order: v.order as number, gain: num(v.gain, 1, 0, MAX_LANE_GAIN), pan: num(v.pan, 0, -1, 1), mute: v.mute === true, solo: v.solo === true, play: normalizePlay(v.play), autoGain: normalizeEnvelope(v.autoGain, MAX_LANE_GAIN), autoOff: v.autoOff === true, autoPan: normalizeEnvelope(v.autoPan, 1, -1), autoPanOff: v.autoPanOff === true, out: normalizeLaneOut(v.out) }))
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

/** Region blocks as scheduler-ready Blocks. A block whose lane is deleted does not play. */
export function regionBlocks(doc: ArrangementDoc): Block[] {
  const laneIds = new Set(lanes(doc).map((l) => l.id));
  return live(doc, "block")
    .filter(([, v]) => v.type === "region" && !inSlot(v) && laneIds.has(v.lane as string) && typeof v.startTick === "number" && (v.lengthTicks as number) > 0 && v.source)
    .map(([id, v]) => regionOf(id, v));
}

function regionOf(id: string, v: Record<string, unknown>): Block {
  return {
      id,
      lane: v.lane as string,
      startTick: v.startTick as number,
      lengthTicks: v.lengthTicks as number,
      loopTicks: v.loopTicks as number | undefined,
      offsetTicks: offsetOf(v),
      source: v.source as SourceRef,
      gain: v.gain as number | undefined,
      pitch: typeof v.pitch === "number" && Number.isFinite(v.pitch) && v.pitch !== 0 ? Math.max(-48, Math.min(48, v.pitch)) : undefined,
      srcBpm: typeof v.srcBpm === "number" && v.srcBpm > 0 ? v.srcBpm : undefined,
      warp: typeof v.srcBpm === "number" && v.srcBpm > 0 ? normalizeWarp(v.warp) : undefined,
      z: v.__z as string | undefined,
    };
}

// ── the song transport: one "song" entity, setpoints in server time ──────────────────────────────
//
// ★ THE TRANSPORT IS DOCUMENT DATA (§6 I3: transport is a function over clockSync, not a stream).
// Play/stop/seek/tempo write the WHOLE transport state under one stamp, so concurrent presses resolve
// by the same total order as every other edit, and a late joiner's snapshot carries it like any block.

export const TRANSPORT_ID = "transport";

export interface TransportFields {
  playing: boolean;
  anchorServerMs: number;
  anchorTick: number;
  bpm: number;
  num: number; // beats per bar (den is 4)
  /**
   * PERFORMANCE time at the anchor (studio.ts): the launcher's clock. It never jumps — a seek, a loop
   * wrap, a stop and a play all keep it continuous — so launched clips keep their phase while the
   * arrangement is moved around under them. Absent (older docs) = the anchor tick.
   */
  perfTick?: number;
  /**
   * A tempo change still TO COME (a scene with a tempo, launched on a line ahead): from the start of
   * bar `nextBar` the song runs at `nextBpm`. A re-anchor settles it (−1 = none pending).
   */
  nextBar?: number;
  nextBpm?: number;
}

export const putTransport = (stamp: Stamp, v: TransportFields) => fields("song", TRANSPORT_ID, stamp, { ...v });

/** The ARRANGEMENT LOOP (loop.ts): on/off and the brace, on the transport entity (its own fields). */
export const putLoop = (stamp: Stamp, v: { on: boolean; start: number; end: number }) => fields("song", TRANSPORT_ID, stamp, { loopOn: v.on, loopStart: v.start, loopEnd: v.end });

/** Performance time minus arrangement time at the anchor (constant between anchors). */
export function perfOffsetOf(doc: ArrangementDoc): number {
  const t = doc.entities.song?.[TRANSPORT_ID];
  const p = t?.perfTick?.value;
  const a = t?.anchorTick?.value;
  return typeof p === "number" && typeof a === "number" ? p - a : 0;
}

export function loopOf(doc: ArrangementDoc): { on: boolean; start: number; end: number } | null {
  const t = doc.entities.song?.[TRANSPORT_ID];
  const st = t?.loopStart?.value;
  const en = t?.loopEnd?.value;
  if (typeof st !== "number" || typeof en !== "number" || !(en > st)) return null;
  return { on: t?.loopOn?.value === true, start: st, end: en };
}

/** The song's TEMPO POINTS (tempo.ts) and whether they are overridden. */
export function tempoAutoOf(doc: ArrangementDoc): { points: TempoAuto | undefined; off: boolean } {
  const t = doc.entities.song?.[TRANSPORT_ID];
  const num = typeof t?.num?.value === "number" && (t.num.value as number) >= 1 && (t.num.value as number) <= 16 ? Math.round(t.num.value as number) : 4;
  return { points: normalizeTempoAuto(t?.tempoAuto?.value, num * PPQ), off: t?.tempoAutoOff?.value === true };
}

/** The tempo the document holds (120 when nobody has set one), without the song's tempo points. */
export function songBpm(doc: ArrangementDoc): number {
  const v = doc.entities.song?.[TRANSPORT_ID]?.bpm?.value;
  return typeof v === "number" ? Math.min(MAX_BPM, Math.max(MIN_BPM, v)) : 120;
}

/** The song clock the document describes (stopped at bar 1, 120 BPM, when nobody has set one). */
export function transportOf(doc: ArrangementDoc): SongClockState {
  const t = doc.entities.song?.[TRANSPORT_ID];
  const v = (f: string) => t?.[f]?.value;
  const bpm = typeof v("bpm") === "number" ? Math.min(MAX_BPM, Math.max(MIN_BPM, v("bpm") as number)) : 120;
  const num = typeof v("num") === "number" && (v("num") as number) >= 1 && (v("num") as number) <= 16 ? Math.round(v("num") as number) : 4;
  const nb = v("nextBar");
  const nbpm = v("nextBpm");
  const next = typeof nb === "number" && nb > 0 && typeof nbpm === "number" ? Math.min(MAX_BPM, Math.max(MIN_BPM, nbpm)) : null;
  const anchor = { serverMs: typeof v("anchorServerMs") === "number" ? (v("anchorServerMs") as number) : 0, tick: typeof v("anchorTick") === "number" ? (v("anchorTick") as number) : 0 };
  const auto = tempoAutoOf(doc);
  return {
    timeSig: { num, den: 4 },
    // The ARRANGEMENT's tempo points, unrolled through the loop brace (tempo.ts) — unless overridden:
    // then the tempo now, and — if a scene's tempo is waiting for its line — the one from that bar on.
    tempoMap:
      auto.points && !auto.off
        ? unrolledMap(auto.points, num * PPQ, loopOf(doc), anchor.tick)
        : next !== null
          ? [{ bar: 0, bpm }, { bar: nb as number, bpm: next }]
          : [{ bar: 0, bpm }],
    playing: v("playing") === true,
    anchor,
  };
}

// ── the snapshot form: compact, and bounded ──────────────────────────────────────────────────────
//
// ★ A late joiner gets the whole document inside the room's board snapshot — one stored value under
// a 128 KiB cap, and an oversized board is not persisted at all (server/room.ts writeSnapshot). So the
// packed form groups each entity's cells by stamp (an edit writes all its fields under one stamp, so an
// entity is usually one group) and the document is capped (MAX_BLOCKS). Merging a packed doc is just
// applying its cells as ops: LWW makes that order-free and idempotent, so no grace window is needed.

export const MAX_BLOCKS = 256;

/** kind -> id -> [stampT, author, {field: value}][] */
export type PackedDoc = Partial<Record<Kind, Record<string, [number, string, Record<string, unknown>][]>>>;

export function packDoc(doc: ArrangementDoc): PackedDoc {
  const out: PackedDoc = {};
  for (const kind of KINDS) {
    const ents = doc.entities[kind] ?? {};
    const k: Record<string, [number, string, Record<string, unknown>][]> = {};
    for (const [id, cells] of Object.entries(ents)) {
      const groups = new Map<string, [number, string, Record<string, unknown>]>();
      for (const [f, c] of Object.entries(cells)) {
        const key = `${c.stamp.t}|${c.stamp.author}`;
        if (!groups.has(key)) groups.set(key, [c.stamp.t, c.stamp.author, {}]);
        groups.get(key)![2][f] = c.value;
      }
      k[id] = [...groups.values()];
    }
    if (Object.keys(k).length) out[kind] = k;
  }
  return out;
}

/** The packed doc as ops (malformed entries skipped, never thrown on). */
/**
 * Two saved copies of a song, MERGED — every cell by its stamp, so neither can wipe the other: a copy
 * that simply lacks a clip adds nothing, while a delete (a newer tombstone) still wins. How the board
 * saves the song to this device (App persistSession): two tabs of the app share one localStorage, and
 * overwriting would let a tab whose song is empty erase the other's (operator's board, 2026-12-01).
 */
export function mergePacked(a: unknown, b: unknown): PackedDoc {
  return packDoc(applyAll(emptyDoc(), [...unpackOps(a), ...unpackOps(b)]));
}

export function unpackOps(p: unknown): Op[] {
  const ops: Op[] = [];
  if (!p || typeof p !== "object") return ops;
  for (const kind of KINDS) {
    const ents = (p as PackedDoc)[kind];
    if (!ents || typeof ents !== "object") continue;
    for (const [id, groups] of Object.entries(ents)) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (!Array.isArray(g) || typeof g[0] !== "number" || typeof g[1] !== "string" || !g[2] || typeof g[2] !== "object") continue;
        for (const [field, value] of Object.entries(g[2])) if (value !== undefined) ops.push({ kind, id, field, value, stamp: { t: g[0], author: g[1] } });
      }
    }
  }
  return ops;
}

/** The setpoints that turn song `now` back into song `was`, unstamped (the host's restore point). What did
 *  not exist then is deleted; a field that had no value goes back to null (false for a kit pad), since LWW
 *  cannot express "missing". The transport and the launcher are performance, not the song: left alone. */
export function diffSong(was: unknown, now: unknown): Omit<Op, "stamp">[] {
  const w = applyAll(emptyDoc(), unpackOps(was)).entities;
  const n = applyAll(emptyDoc(), unpackOps(now)).entities;
  const out: Omit<Op, "stamp">[] = [];
  const nil = (v: unknown) => (v === undefined || v === false ? null : v);
  for (const kind of KINDS)
    for (const id of new Set([...Object.keys(w[kind]), ...Object.keys(n[kind])])) {
      const a = w[kind][id];
      const b = n[kind][id];
      const put = (field: string, value: unknown) => out.push({ kind, id, field, value });
      if (kind !== "song") {
        const wasGone = !a || a.deleted?.value === true;
        const isGone = !b || b.deleted?.value === true;
        if (wasGone) {
          if (!isGone) put("deleted", true);
          continue;
        }
        if (isGone && b) put("deleted", false);
      }
      for (const field of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
        if (field === "deleted" || field === "play") continue;
        if (kind === "song" && id !== KIT_ID && field !== "tempoAuto") continue;
        const v = a?.[field]?.value;
        if (stable(nil(v)) !== stable(nil(b?.[field]?.value))) put(field, v ?? (id === KIT_ID ? false : null));
      }
    }
  return out;
}
/** JSON with sorted keys: two copies of one pad compare equal however each was built. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1))) : x));

/** Live (not deleted) block count — what MAX_BLOCKS bounds. */
export function blockCount(doc: ArrangementDoc): number {
  return Object.values(doc.entities.block).filter((c) => c.deleted?.value !== true).length;
}

export interface PatternView {
  id: string;
  lane: string;
  name?: string;
  startTick: number;
  lengthTicks: number;
  loopTicks: number;
  /** Where in its content the clip begins (a left-edge trim) — see Block.offsetTicks. */
  offsetTicks?: number;
  kit: Record<number, KitPad>;
  notes: { id: string; pad: number; tick: number; velocity: number }[];
  /** Placement order (the clip placed last is on top) — see session.ts visiblePieces. */
  z?: string;
  /** See Block.sig. */
  sig?: string;
  /** The clip's feel (groove.ts): applied at playback, the notes never rewritten. */
  groove?: Groove | null;
}

const offsetOf = (v: Record<string, unknown>): number | undefined => (typeof v.offsetTicks === "number" && Number.isFinite(v.offsetTicks) && v.offsetTicks !== 0 ? v.offsetTicks : undefined);

/** Pattern blocks with their live notes. A note whose block is gone is simply not shown. */
export function patterns(doc: ArrangementDoc): PatternView[] {
  const laneIds = new Set(lanes(doc).map((l) => l.id));
  const byBlock = notesByBlock(doc);
  return live(doc, "block")
    .filter(([, v]) => v.type === "pattern" && !inSlot(v) && laneIds.has(v.lane as string) && (v.loopTicks as number) > 0 && (v.lengthTicks as number) > 0)
    .map(([id, v]) => patternOf(id, v, byBlock));
}

function notesByBlock(doc: ArrangementDoc): Map<string, PatternView["notes"]> {
  const byBlock = new Map<string, PatternView["notes"]>();
  for (const [id, v] of live(doc, "note")) {
    if (typeof v.block !== "string" || typeof v.tick !== "number" || typeof v.pad !== "number") continue;
    if (!byBlock.has(v.block)) byBlock.set(v.block, []);
    byBlock.get(v.block)!.push({ id, pad: v.pad, tick: v.tick, velocity: (v.velocity as number) ?? 100 });
  }
  return byBlock;
}

function patternOf(id: string, v: Record<string, unknown>, byBlock: Map<string, PatternView["notes"]>): PatternView {
  return {
      id,
      lane: v.lane as string,
      startTick: v.startTick as number,
      lengthTicks: v.lengthTicks as number,
      loopTicks: v.loopTicks as number,
      offsetTicks: offsetOf(v),
      groove: normalizeGroove(v.groove),
      name: typeof v.name === "string" ? v.name : undefined,
      kit: normalizeKit(v.kit),
      // Packed notes (a recorded clip) plus any note entities (finer-grained edits), by id.
      notes: [...unpackNotes(v.notes), ...(byBlock.get(id) ?? [])].sort((a, b) => a.tick - b.tick || a.pad - b.pad || (a.id < b.id ? -1 : 1)),
      z: v.__z as string | undefined,
    };
}

// ── the session: clips in slots, and the launcher's settings ──────────────────────────────────────

/** A clip in the launcher: an audio clip or a pad clip, in `slot` (scene row) of its track. */
export type SessionClipView = ((Block & { kind: "audio" }) | (PatternView & { kind: "pads" })) & { slot: number; launch: LaunchSettings; loopTicks: number };

/** Every session clip on a live track. Two clips claiming one slot: the one placed last shows. */
export function sessionClips(doc: ArrangementDoc): SessionClipView[] {
  const laneIds = new Set(lanes(doc).map((l) => l.id));
  const byBlock = notesByBlock(doc);
  const out = new Map<string, SessionClipView>();
  for (const [id, v] of live(doc, "block")) {
    if (!inSlot(v) || !laneIds.has(v.lane as string) || !((v.loopTicks as number) > 0)) continue;
    const base = { slot: v.slot as number, launch: normalizeLaunch(v.launch), loopTicks: v.loopTicks as number };
    let c: SessionClipView | null = null;
    if (v.type === "pattern") c = { ...patternOf(id, v, byBlock), kind: "pads", ...base };
    else if (v.type === "region" && v.source) c = { ...regionOf(id, v), kind: "audio", ...base };
    if (!c) continue;
    const k = `${c.lane}#${c.slot}`;
    const had = out.get(k);
    if (!had || (c.z ?? "") > (had.z ?? "")) out.set(k, c);
  }
  return [...out.values()].sort((a, b) => (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : a.slot - b.slot));
}

export const SESSION_ID = "session";

/** The launcher's settings: how many scenes (rows), and the global launch quantization (null = a bar). */
export interface SessionSettings {
  rows: number;
  quant: number | null;
  /** Scene TEMPOS (Ableton's scene tempo): row → BPM, adopted when that scene launches. */
  tempos: Record<number, number>;
}
export const MAX_SCENES = 64;

export function sessionOf(doc: ArrangementDoc): SessionSettings {
  const e = doc.entities.song?.[SESSION_ID];
  const rows = e?.rows?.value;
  const quant = e?.quant?.value;
  const tempos: Record<number, number> = {};
  for (const [f, c] of Object.entries(e ?? {})) {
    const m = /^tempo(\d+)$/.exec(f);
    if (m && typeof c.value === "number" && c.value >= MIN_BPM && c.value <= MAX_BPM) tempos[Number(m[1])] = c.value;
  }
  return { rows: typeof rows === "number" && rows >= 1 ? Math.min(MAX_SCENES, Math.round(rows)) : 8, quant: typeof quant === "number" && quant >= 0 ? Math.round(quant) : null, tempos };
}
export const putSession = (stamp: Stamp, v: Partial<Omit<SessionSettings, "tempos">>) => fields("song", SESSION_ID, stamp, v);

function normalizeKit(k: unknown): Record<number, KitPad> {
  const out: Record<number, KitPad> = {};
  if (!k || typeof k !== "object") return out;
  for (const [pad, e] of Object.entries(k as Record<string, unknown>)) {
    if (!e || typeof e !== "object") continue;
    const kp = (e as { videoId?: string }).videoId ? { source: e as SourceRef } : (e as KitPad);
    if (kp.source && typeof kp.source.videoId === "string") out[Number(pad)] = kp;
  }
  return out;
}

/** Deterministic fingerprint of the visible arrangement — two devices agree iff these are equal. */
export function fingerprint(doc: ArrangementDoc): string {
  return JSON.stringify({ lanes: lanes(doc), regions: regionBlocks(doc), patterns: patterns(doc), session: sessionClips(doc), settings: sessionOf(doc), loop: loopOf(doc), kit: kitOf(doc) });
}

// ── THE KIT ─────────────────────────────────────────────────────────────────────────────────────
// The board's pads (operator rulings caa94f05 / 929a81ea): 8 banks × 16 pads, each holding a SOUND —
// a reference to a slice of some track, never audio (I1) — with up to 4 layers (usually 1). Song data,
// so the room plays the same kit; ONE FIELD PER PAD, so two people loading two pads never undo each
// other. The library feeds it; a deck grab writes into it; a pad clip snapshots it when recorded.
export const KIT_ID = "kit";
export const KIT_BANKS = 8;
export const KIT_BANK_PADS = 16;
export const KIT_PADS = KIT_BANKS * KIT_BANK_PADS; // 128 — an MPC program
export const KIT_MAX_LAYERS = 4;
/** Kit pad i records into pad clips as pad number KIT_NOTE0 + i (0–23 are the decks' pads). */
export const KIT_NOTE0 = 32;

/** One kit pad: its sound (layer 1) and how it plays, a name, and at most 3 more layers stacked on it. */
export interface BoardPad extends KitPad {
  name?: string;
  /** Layers 2–4, sounding with layer 1 (a stack). */
  layers?: KitPad[];
  /** How it plays (Sampler.ts): one-shot (absent), gate (while held), loop, bounce. */
  mode?: "gate" | "loop" | "bounce";
  /** ★ WHERE IT SOUNDS (operator, 2026-12-11: "routing per sample to existing chains"): "own" = the channel
   *  of the deck whose pad played it; "A" / "B" = that deck's channel (its FX rack, EQ, fader); "master" =
   *  straight to the room. Absent = the default: its own deck's channel, or the master for a sound with a
   *  deck's effects PRINTED in (through the deck that printed them it would get them twice). A choice made
   *  is always kept, a printed one too. Sound only: the TIMING is still the grid of the deck whose pad was
   *  pressed (ruling 3efa87e3).
   *  ★ "A:<chain>" / "B:<chain>" (operator, 2026-12-15: "route into chains inside the deck too"): INTO one
   *  chain of that deck's rack, by NAME (names are what travel between boards, as a chain's do), then on
   *  through the deck's master chain and fader. A name the deck no longer has plays through its channel. */
  route?: KitRoute;
}

/** What a pad keeps when a NEW sound lands on it (a grab, a take, a file): how a press plays it and where it
 *  sounds belong to the pad; gain, pitch, fades and tempo belonged to the sound it replaced. */
export const padKeeps = (p: BoardPad | undefined): Pick<BoardPad, "mode" | "route"> => ({
  ...(p?.mode ? { mode: p.mode } : {}),
  ...(p?.route ? { route: p.route } : {}),
});

/** Where a kit pad sounds: see BoardPad.route. */
export type KitRoute = "own" | "A" | "B" | "master" | `${"A" | "B"}:${string}`;
/** Where a voice actually goes once "own" is resolved. */
export type KitDest = Exclude<KitRoute, "own">;
const isKitRoute = (v: unknown): v is KitRoute =>
  v === "own" || v === "A" || v === "B" || v === "master" || (typeof v === "string" && /^[AB]:./.test(v) && v.length <= 34 && v.trim() === v);
/** A route's deck ("A" / "B"), or null for the master / own. */
export const kitRouteDeck = (r: KitRoute | undefined): "A" | "B" | null => (r && (r[0] === "A" || r[0] === "B") && (r.length === 1 || r[1] === ":") ? (r[0] as "A" | "B") : null);
/** A route's chain name, or null for a whole channel. */
export const kitRouteChain = (r: KitRoute | undefined): string | null => (kitRouteDeck(r) && r!.length > 2 ? r!.slice(2) : null);

const cleanKitPad = (e: unknown): KitPad | null => {
  if (!e || typeof e !== "object") return null;
  const o = e as Record<string, unknown>;
  const s = o.source as SourceRef | undefined;
  if (!s || typeof s.videoId !== "string" || !(Number(s.end) > Number(s.start))) return null;
  const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined);
  const kp: KitPad = { source: s };
  const bpm = num(o.srcBpm, 20, 400);
  const pitch = num(o.pitch, -24, 24);
  const gain = num(o.gain, 0, 2);
  if (bpm !== undefined) kp.srcBpm = bpm;
  if (pitch) kp.pitch = pitch;
  if (gain !== undefined && gain !== 1) kp.gain = gain;
  if (o.free === true) kp.free = true;
  return kp;
};

// ★ THE KIT FOLLOWS THE ACCOUNT (operator, 2026-12-11: the pad matrix "carries over song to song, tied
// to account"). The kit's account copy is its FIELDS WITH THEIR STAMPS, the same ops the room carries, so
// merging two devices' kits is the document's own rule: per pad, the later stamp wins (a cleared pad is a
// `false` that wins the same way). The server merges with this function too (server/kit.ts).

/** The kit's fields as stamped ops (what the account stores). */
export function kitFieldOps(doc: ArrangementDoc): Op[] {
  const e = doc.entities.song?.[KIT_ID];
  if (!e) return [];
  return Object.entries(e)
    .filter(([f]) => /^p\d+$/.test(f) && Number(f.slice(1)) < KIT_PADS)
    .map(([field, c]) => ({ kind: "song" as const, id: KIT_ID, field, value: c.value, stamp: c.stamp }));
}

/** Two kits' stamped ops merged: per pad, the later stamp. Junk (not a kit field, a bad stamp) is dropped. */
export function mergeKitOps(...sets: readonly (readonly Op[])[]): Op[] {
  const best = new Map<string, Op>();
  for (const ops of sets)
    for (const o of ops) {
      if (!o || o.kind !== "song" || o.id !== KIT_ID || !/^p\d+$/.test(o.field) || Number(o.field.slice(1)) >= KIT_PADS) continue;
      if (!o.stamp || !Number.isFinite(o.stamp.t) || typeof o.stamp.author !== "string") continue;
      const value = o.value === false ? false : normalizeBoardPad(o.value);
      if (value === null) continue;
      const cur = best.get(o.field);
      if (!cur || after(o.stamp, cur.stamp)) best.set(o.field, { kind: "song", id: KIT_ID, field: o.field, value, stamp: { t: o.stamp.t, author: o.stamp.author.slice(0, 64) } });
    }
  return [...best.values()].sort((a, b) => Number(a.field.slice(1)) - Number(b.field.slice(1)));
}

/** Where layer `l` of kit pad `p` sounds when played by `caller` (the pressing deck's channel, or the
 *  master): the pad's chosen route; without one, a printed sound on the master and any other on the caller's. */
export function kitRoute(p: Pick<BoardPad, "route">, l: Pick<KitPad, "source">, caller?: "A" | "B" | "master"): KitDest {
  const own = caller ?? "master";
  if (p.route === "own") return own;
  if (p.route) return p.route;
  return l.source.fx ? "master" : own;
}

/** The route a pad plays on as the editor shows it: its choice, else its default (kitRoute). */
export function kitRouteShown(p: Pick<BoardPad, "route" | "source">): KitRoute {
  return p.route ?? (p.source.fx ? "master" : "own");
}

export function normalizeBoardPad(v: unknown): BoardPad | null {
  const base = cleanKitPad(v);
  if (!base) return null;
  const o = v as Record<string, unknown>;
  const out: BoardPad = { ...base };
  if (typeof o.name === "string" && o.name.trim()) out.name = o.name.trim().slice(0, 40);
  if (o.mode === "gate" || o.mode === "loop" || o.mode === "bounce") out.mode = o.mode;
  if (isKitRoute(o.route)) out.route = o.route;
  const layers = Array.isArray(o.layers) ? o.layers.map(cleanKitPad).filter((x): x is KitPad => !!x).slice(0, KIT_MAX_LAYERS - 1) : [];
  if (layers.length) out.layers = layers;
  return out;
}

/** Load (or empty, with null) kit pad `i`. Empty is `false` on the wire (the wire drops nulls). */
export const putKitPad = (stamp: Stamp, i: number, pad: BoardPad | null): Op[] =>
  Number.isInteger(i) && i >= 0 && i < KIT_PADS ? [{ kind: "song", id: KIT_ID, field: `p${i}`, value: (pad && normalizeBoardPad(pad)) || false, stamp }] : [];

/** The kit: pad index → its sound (empty pads absent). */
export function kitOf(doc: ArrangementDoc): Record<number, BoardPad> {
  const e = doc.entities.song?.[KIT_ID];
  const out: Record<number, BoardPad> = {};
  if (!e) return out;
  for (const [f, c] of Object.entries(e)) {
    const m = /^p(\d+)$/.exec(f);
    if (!m) continue;
    const i = Number(m[1]);
    const p = i < KIT_PADS ? normalizeBoardPad(c.value) : null;
    if (p) out[i] = p;
  }
  return out;
}

/** Every layer of a kit pad, layer 1 first. */
export const padLayers = (p: BoardPad): KitPad[] => [{ source: p.source, srcBpm: p.srcBpm, pitch: p.pitch, gain: p.gain, ...(p.free ? { free: true } : {}) }, ...(p.layers ?? [])];
