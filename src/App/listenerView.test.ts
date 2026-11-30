import { describe, expect, it } from "vitest";
import type { Intent } from "@htl/room";
import { focusOf, fxKindOf, fxSlotOf, VIEW_BOARD_ID } from "./listenerFocus";

// ★ THE DRIVER'S VIEW (operator, 2026-11-16: "when i opened eq it would not load the detailed view on
// the iphone"). A host opening a device panel, or riding the EQ's detail, opens that panel for a
// following listener; the three EQ gains stay board work.
describe("focusOf / fxKindOf: what panel the host is looking at", () => {
  it("a host's view names the panel; closing it is the deck", () => {
    const open = { kind: "board", deck: "B", id: VIEW_BOARD_ID, arg: "fx:eq" } as Intent;
    const closed = { kind: "board", deck: "B", id: VIEW_BOARD_ID, arg: "perform" } as Intent;
    expect(focusOf(open)).toEqual({ deck: "B", fx: true });
    expect(fxKindOf(open)).toBe("eq");
    expect(focusOf(closed)).toEqual({ deck: "B", fx: false });
    expect(fxKindOf(closed)).toBeUndefined();
  });
  it("a view names the exact device, so the chain comes with it; older views name only a kind", () => {
    const exact = { kind: "board", deck: "A", id: VIEW_BOARD_ID, arg: "fx:eq:5" } as Intent;
    expect(fxKindOf(exact)).toBe("eq");
    expect(fxSlotOf(exact)).toBe(5);
    expect(fxSlotOf({ kind: "board", deck: "A", id: VIEW_BOARD_ID, arg: "fx:eq" } as Intent)).toBeUndefined();
    expect(fxSlotOf({ kind: "board", deck: "A", id: VIEW_BOARD_ID, arg: "perform" } as Intent)).toBeUndefined();
  });
  it("the EQ's detail knobs are its panel; its three gains are the board", () => {
    for (const param of ["eqMidFreq", "eqLowQ", "eqHpFreq", "eqHighShape", "eqMix", "eqOut"]) {
      const i = { kind: "control", deck: "A", param, value: 1 } as Intent;
      expect(focusOf(i), param).toEqual({ deck: "A", fx: true });
      expect(fxKindOf(i), param).toBe("eq");
    }
    for (const param of ["eqLow", "eqMid", "eqHigh", "level", "filter"]) {
      const i = { kind: "control", deck: "A", param, value: 1 } as Intent;
      expect(focusOf(i), param).toEqual({ deck: "A", fx: false });
      expect(fxKindOf(i), param).toBeUndefined();
    }
  });
});
