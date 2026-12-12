// ★ GLBL MOVES INTO THE KIT (operator, 2026-12-11: "yes and yes, remove both" — the GLBL bank goes, and
// the kit follows the account). The account's GLBL clips land on BANK H, once: slot g<n> on bank H's pad
// n+1 (deck A's 1–8, then deck B's), or the next free pad of bank H, or any free pad. A clip already on a
// kit pad (a move that stopped half way) is not placed twice. Pure, so the placement is testable.
import { KIT_BANK_PADS, KIT_PADS, padLayers, type BoardPad } from "./arrangement";
import { clipVid } from "./source";

export const GLBL_BANK = 7; // H

export interface GlobalRow {
  id: string;
  pad: string; // "g0".."g11"
  name: string;
  durationMs: number | null;
}

export function planGlobalMove(rows: readonly GlobalRow[], kit: Readonly<Record<number, BoardPad>>): { row: GlobalRow; kit: number | null }[] {
  const taken = new Set(Object.keys(kit).map(Number));
  const onKit = new Set(Object.values(kit).flatMap((p) => padLayers(p).map((l) => l.source.videoId)));
  const bankH = Array.from({ length: KIT_BANK_PADS }, (_, k) => GLBL_BANK * KIT_BANK_PADS + k);
  const free = () => bankH.find((k) => !taken.has(k)) ?? Array.from({ length: KIT_PADS }, (_, k) => k).find((k) => !taken.has(k)) ?? null;
  const out: { row: GlobalRow; kit: number | null }[] = [];
  for (const row of [...rows].filter((r) => /^g\d+$/.test(r.pad)).sort((a, b) => Number(a.pad.slice(1)) - Number(b.pad.slice(1)))) {
    if (onKit.has(clipVid(row.id))) {
      out.push({ row, kit: null }); // already moved: only the server row is left to convert
      continue;
    }
    const want = GLBL_BANK * KIT_BANK_PADS + Number(row.pad.slice(1));
    const k = want < (GLBL_BANK + 1) * KIT_BANK_PADS && !taken.has(want) ? want : free();
    if (k == null) break; // a full kit: the rest wait (they stay GLBL rows on the server, moved next time)
    taken.add(k);
    out.push({ row, kit: k });
  }
  return out;
}
