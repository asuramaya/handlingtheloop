import { describe, expect, it } from "vitest";
import { GLBL_BANK, planGlobalMove } from "./globalMove";
import { KIT_BANK_PADS, type BoardPad } from "./arrangement";

const H = GLBL_BANK * KIT_BANK_PADS;
const row = (n: number, id = `id${n}`) => ({ id, pad: `g${n}`, name: `s${n}`, durationMs: 1000 });
const pad = (videoId: string): BoardPad => ({ source: { videoId, start: 0, end: 1 } });

describe("GLBL moves into bank H", () => {
  it("slot g<n> lands on bank H pad n+1", () => {
    expect(planGlobalMove([row(0), row(3)], {}).map((p) => p.kit)).toEqual([H, H + 3]);
  });
  it("never over a pad the kit already has: the next free pad of bank H, then anywhere", () => {
    const kit: Record<number, BoardPad> = { [H]: pad("trk"), [H + 1]: pad("trk") };
    expect(planGlobalMove([row(0)], kit)[0].kit).toBe(H + 2);
    const full: Record<number, BoardPad> = {};
    for (let k = 0; k < KIT_BANK_PADS; k++) full[H + k] = pad("trk");
    expect(planGlobalMove([row(0)], full)[0].kit).toBe(0);
  });
  it("a clip already on a pad (a move cut short) is not placed twice", () => {
    expect(planGlobalMove([row(0, "abc")], { 5: pad("clip:abc") })).toEqual([{ row: row(0, "abc"), kit: null }]);
  });
  it("only GLBL slots move, in slot order", () => {
    const rows = [row(2), { ...row(9), pad: "c:lib" }, row(1)];
    expect(planGlobalMove(rows, {}).map((p) => p.row.pad)).toEqual(["g1", "g2"]);
  });
});
