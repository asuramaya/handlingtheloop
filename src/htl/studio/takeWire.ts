// TAKE WIRE — how a take loop crosses the room (multiplayer from commit one, docs/daw-layer.md §6).
//
// ★ CONTROL DATA ONLY. No audio crosses: a take is a loop range plus a list of (pad, tick, velocity)
// events, and every board voices them from ITS OWN copy of the deck's track, exactly as a region
// pad's trigger already does. ★ ABSOLUTE SETPOINTS ON STABLE IDS (§6 I2): every op names what it sets
// — a recorded event carries its author-minted id, an undo carries the ids it removed, a REC carries
// the loop's range — so applying an op twice, or in a replay, or on top of a snapshot that already
// had it, changes nothing. Take NUMBERS are per-device counters and never cross.
//
// It rides the room's board-agnostic `board` intent (protocol.ts: {deck, id, phase?, arg?}) under one
// id, TAKE_ACTION, with the op encoded into the scalar `arg` — so the protocol, the room server and
// the session recorder need no change, and the per-deck gate (canDriveIntent) applies as for any
// deck gesture. Note repeat crosses as REPEAT_ACTION (down = hold, up = release).
//
// Ticks are the DECK CLOCK's (tick 0 = the track's detected downbeat; deckClock.ts). Two devices
// agree on them when they agree on the track's beatgrid, which the pooled `track_analysis` grid
// normally guarantees (App/gridReuse.ts). A device that derived its own grid could differ — known
// risk, flagged in docs/daw-layer.md §11.

import type { Division } from "../clock/noteRepeat";
import type { TakePhase } from "./take";

export const TAKE_ACTION = "take";
export const REPEAT_ACTION = "padRepeat";

export interface WireEvent {
  id: string;
  pad: number;
  tick: number;
  velocity: number;
}

export type TakeOp =
  | { t: "rec"; startTick: number; loopTicks: number } // REC: lay/keep the range, clear it, record
  | { t: "hit"; ev: WireEvent } // one recorded event
  | { t: "del"; ids: string[] } // undo / a retracted repeat
  | { t: "mode"; phase: TakePhase } // overdub / punch out
  | { t: "clear" } // drop the loop entirely
  | { t: "put"; take: TakeSnapshot }; // the whole take at once (the host's restore); an older board ignores it

/** A whole take, for a late joiner (the board snapshot). Keyed by the track it was played over.
 *  `events` is PACKED ("id,pad,tick,vel;…", see packEvents): the board snapshot is one stored value
 *  under the room's 128 KiB cap (DO_VALUE_CAP), and an oversized board is not persisted AT ALL, so a
 *  take must never be what costs the whole board its persistence. */
export interface TakeSnapshot {
  vid: string;
  startTick: number;
  loopTicks: number;
  phase: TakePhase;
  events: string;
}

/** The most events one take holds. A full take refuses more hits (the REC button shows it). Sized so
 *  two full takes stay a small fraction of the snapshot cap: ~22 bytes an event packed. */
export const MAX_TAKE_EVENTS = 1024;

export function packEvents(events: readonly WireEvent[]): string {
  return events.map((e) => `${e.id},${e.pad},${e.tick},${e.velocity}`).join(";");
}
export function unpackEvents(s: unknown): WireEvent[] {
  if (typeof s !== "string" || !s) return [];
  const out: WireEvent[] = [];
  for (const part of s.split(";")) {
    const [id, p, t, v] = part.split(",");
    const pad = num(p);
    const tick = num(t);
    const velocity = num(v);
    if (id && pad !== null && tick !== null && velocity !== null) out.push({ id, pad, tick, velocity });
  }
  return out.slice(0, MAX_TAKE_EVENTS);
}

const SEP = "|";
const num = (s: string | undefined): number | null => {
  if (s === undefined || s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const PHASES: readonly TakePhase[] = ["idle", "recording", "overdub"];

export function encodeTakeOp(op: TakeOp): string {
  switch (op.t) {
    case "rec":
      return ["rec", op.startTick, op.loopTicks].join(SEP);
    case "hit":
      return ["hit", op.ev.id, op.ev.pad, op.ev.tick, op.ev.velocity].join(SEP);
    case "del":
      return ["del", ...op.ids].join(SEP);
    case "mode":
      return ["mode", op.phase].join(SEP);
    case "clear":
      return "clear";
    case "put": // the packed events hold no SEP
      return ["put", op.take.vid, op.take.startTick, op.take.loopTicks, op.take.phase, op.take.events].join(SEP);
  }
}

/** Decode a received op. Anything malformed is null — a peer's bad message must never throw here. */
export function decodeTakeOp(arg: unknown): TakeOp | null {
  if (typeof arg !== "string") return null;
  const [k, ...f] = arg.split(SEP);
  switch (k) {
    case "rec": {
      const s = num(f[0]);
      const l = num(f[1]);
      return s !== null && l !== null && l > 0 ? { t: "rec", startTick: s, loopTicks: l } : null;
    }
    case "hit": {
      const pad = num(f[1]);
      const tick = num(f[2]);
      const velocity = num(f[3]);
      return f[0] && pad !== null && tick !== null && velocity !== null ? { t: "hit", ev: { id: f[0], pad, tick, velocity } } : null;
    }
    case "del":
      return f.length ? { t: "del", ids: f.filter(Boolean) } : null;
    case "mode":
      return PHASES.includes(f[0] as TakePhase) ? { t: "mode", phase: f[0] as TakePhase } : null;
    case "clear":
      return { t: "clear" };
    case "put": {
      const s = num(f[1]);
      const l = num(f[2]);
      if (!f[0] || s === null || l === null || l <= 0 || !PHASES.includes(f[3] as TakePhase)) return null;
      return { t: "put", take: { vid: f[0], startTick: s, loopTicks: l, phase: f[3] as TakePhase, events: f[4] ?? "" } };
    }
    default:
      return null;
  }
}

/** Note repeat's hold: `${pad}|${division}|${swing}`. */
export function encodeRepeat(pad: number, division: Division, swing: number): string {
  return [pad, division, swing].join(SEP);
}
export function decodeRepeat(arg: unknown): { pad: number; division: Division; swing: number } | null {
  if (typeof arg !== "string") return null;
  const [p, d, s] = arg.split(SEP);
  const pad = num(p);
  const swing = num(s) ?? 50;
  const ok = ["1/4", "1/4T", "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T"].includes(d);
  return pad !== null && ok ? { pad, division: d as Division, swing } : null;
}
