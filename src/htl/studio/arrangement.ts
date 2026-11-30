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
import type { SourceRef } from "./source";

export interface Stamp {
  readonly t: number; // server ms (ClockSync), so stamps from different devices are comparable
  readonly author: string; // breaks ties deterministically
}

export type Kind = "lane" | "block" | "note";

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
  return { entities: { lane: {}, block: {}, note: {} } };
}

/** Total order on stamps: time, then author. Equal stamps are the SAME write. */
export function after(a: Stamp, b: Stamp): boolean {
  return a.t !== b.t ? a.t > b.t : a.author > b.author;
}

/** Apply one op. Pure; returns the input unchanged when the op loses. */
export function apply(doc: ArrangementDoc, op: Op): ArrangementDoc {
  if (op.value === undefined) throw new TypeError("op.value must be defined; delete with field 'deleted'");
  const cur = doc.entities[op.kind][op.id]?.[op.field];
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

export const putRegionBlock = (id: string, stamp: Stamp, v: { lane: string; startTick: number; lengthTicks: number; loopTicks?: number; source: SourceRef; gain?: number }) =>
  fields("block", id, stamp, { type: "region", ...v });

/** A pattern block: recorded notes looping over `loopTicks`, each pad sounding a SourceRef from `kit`. */
export const putPatternBlock = (id: string, stamp: Stamp, v: { lane: string; startTick: number; lengthTicks: number; loopTicks: number; kit: Record<number, SourceRef> }) =>
  fields("block", id, stamp, { type: "pattern", ...v });

export const putNote = (id: string, stamp: Stamp, v: { block: string; pad: number; tick: number; velocity: number }) => fields("note", id, stamp, v);

export const remove = (kind: Kind, id: string, stamp: Stamp): Op[] => [{ kind, id, field: "deleted", value: true, stamp }];

// ── views ────────────────────────────────────────────────────────────────────────────────────────

function live(doc: ArrangementDoc, kind: Kind): [string, Record<string, unknown>][] {
  const out: [string, Record<string, unknown>][] = [];
  for (const [id, cells] of Object.entries(doc.entities[kind])) {
    if (cells.deleted?.value === true) continue;
    const plain: Record<string, unknown> = {};
    for (const [f, c] of Object.entries(cells)) plain[f] = c.value;
    out.push([id, plain]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export interface LaneView {
  id: string;
  name: string;
  order: number;
}

export function lanes(doc: ArrangementDoc): LaneView[] {
  return live(doc, "lane")
    .filter(([, v]) => typeof v.name === "string" && typeof v.order === "number")
    .map(([id, v]) => ({ id, name: v.name as string, order: v.order as number }))
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

/** Region blocks as scheduler-ready Blocks. A block whose lane is deleted does not play. */
export function regionBlocks(doc: ArrangementDoc): Block[] {
  const laneIds = new Set(lanes(doc).map((l) => l.id));
  return live(doc, "block")
    .filter(([, v]) => v.type === "region" && laneIds.has(v.lane as string) && typeof v.startTick === "number" && (v.lengthTicks as number) > 0 && v.source)
    .map(([id, v]) => ({
      id,
      lane: v.lane as string,
      startTick: v.startTick as number,
      lengthTicks: v.lengthTicks as number,
      loopTicks: v.loopTicks as number | undefined,
      source: v.source as SourceRef,
      gain: v.gain as number | undefined,
    }));
}

export interface PatternView {
  id: string;
  lane: string;
  startTick: number;
  lengthTicks: number;
  loopTicks: number;
  kit: Record<number, SourceRef>;
  notes: { id: string; pad: number; tick: number; velocity: number }[];
}

/** Pattern blocks with their live notes. A note whose block is gone is simply not shown. */
export function patterns(doc: ArrangementDoc): PatternView[] {
  const laneIds = new Set(lanes(doc).map((l) => l.id));
  const byBlock = new Map<string, PatternView["notes"]>();
  for (const [id, v] of live(doc, "note")) {
    if (typeof v.block !== "string" || typeof v.tick !== "number" || typeof v.pad !== "number") continue;
    if (!byBlock.has(v.block)) byBlock.set(v.block, []);
    byBlock.get(v.block)!.push({ id, pad: v.pad, tick: v.tick, velocity: (v.velocity as number) ?? 100 });
  }
  return live(doc, "block")
    .filter(([, v]) => v.type === "pattern" && laneIds.has(v.lane as string) && (v.loopTicks as number) > 0 && (v.lengthTicks as number) > 0)
    .map(([id, v]) => ({
      id,
      lane: v.lane as string,
      startTick: v.startTick as number,
      lengthTicks: v.lengthTicks as number,
      loopTicks: v.loopTicks as number,
      kit: (v.kit as Record<number, SourceRef>) ?? {},
      notes: (byBlock.get(id) ?? []).sort((a, b) => a.tick - b.tick || a.pad - b.pad || (a.id < b.id ? -1 : 1)),
    }));
}

/** Deterministic fingerprint of the visible arrangement — two devices agree iff these are equal. */
export function fingerprint(doc: ArrangementDoc): string {
  return JSON.stringify({ lanes: lanes(doc), regions: regionBlocks(doc), patterns: patterns(doc) });
}
