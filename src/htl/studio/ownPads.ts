// KEEP A PAD (docs/session-state.md): while you are on someone else's board (a room, a recorded set) your
// own is set aside as a snapshot, and keeping a pad writes it into THAT song, not the one on show. The only
// write to your own state a visit allows. Pure: App owns where the snapshot sits and the account copy.
import { applyAll, emptyDoc, type BoardPad, kitFieldOps, kitOf, type Op, packDoc, type PackedDoc, putKitPad, unpackOps } from "./arrangement";

const docOf = (song: unknown) => applyAll(emptyDoc(), song ? unpackOps(song) : []);

/** The pads of a set-aside song. */
export const padsOfSong = (song: unknown): Record<number, BoardPad> => kitOf(docOf(song));

/** `song` with kit pad `i` set to `pad` (null empties it). The stamp always wins over the pad that was
 *  there, whatever this device's clock says, so the merge with the saved and account copies keeps it. */
export function songWithPad(song: unknown, i: number, pad: BoardPad | null, nowMs: number, author: string): { song: PackedDoc; ops: Op[] } {
  const doc = docOf(song);
  const had = kitFieldOps(doc).find((o) => o.field === `p${i}`);
  const ops = putKitPad({ t: Math.max(nowMs, (had?.stamp.t ?? 0) + 1), author }, i, pad);
  return { song: packDoc(applyAll(doc, ops)), ops };
}
