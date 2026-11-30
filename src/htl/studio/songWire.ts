// SONG WIRE — studio edits on the room's board intent (id SONG_ACTION, sent on deck A: the song is
// board-wide, like the crossfader switch). The arg is the edit's arrangement ops as JSON. Ops are
// per-field LWW setpoints on server-time stamps (arrangement.ts), so delivery order, redelivery and
// replay never matter. A malformed or foreign message decodes to [] — never throws.

import { KINDS, type Kind, type Op } from "./arrangement";

export const SONG_ACTION = "song";

export function encodeSongOps(ops: readonly Op[]): string {
  return JSON.stringify(ops.map((o) => [o.kind, o.id, o.field, o.value, o.stamp.t, o.stamp.author]));
}

export function decodeSongOps(arg: unknown): Op[] {
  if (typeof arg !== "string") return [];
  let raw: unknown;
  try {
    raw = JSON.parse(arg);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: Op[] = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length !== 6) continue;
    const [kind, id, field, value, t, author] = r;
    if (!KINDS.includes(kind as Kind) || typeof id !== "string" || typeof field !== "string" || value === undefined || value === null || typeof t !== "number" || typeof author !== "string") continue;
    out.push({ kind: kind as Kind, id, field, value, stamp: { t, author } });
  }
  return out;
}
