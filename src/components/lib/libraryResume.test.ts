import { afterEach, describe, expect, it } from "vitest";
import { drawerAfterSide, loadSide, NARROW_LIBRARY_PX, pickRevealSource, resolveCursor, saveSide, scrollToShow, selectorHold, selectorPress } from "./libraryResume";

// Operator, 2026-11-18, on board-only library navigation (hold BROWSE closes the library, the select
// button reopens it, encoder + LOAD): "does not resume where i left, position and side need work".
// These are the rules the panel and the track table follow; scripts/libresumelab drives the same
// path in a real browser from the FLX4's own bytes (0x96 0x41 select, 0xB6 0x40 browse).

// The board's select button, as App routes it: a press (note on), and when held, a hold after it.
function board(open = false, sourceNav = false) {
  let did: "opened" | "flipped" | null = null;
  return {
    get state() {
      return { open, sourceNav };
    },
    press() {
      const n = selectorPress({ open, sourceNav });
      did = n.did;
      open = true;
      sourceNav = n.sourceNav;
    },
    hold() {
      this.press(); // a hold starts with a press
      const h = selectorHold(sourceNav, did);
      did = null;
      sourceNav = h.sourceNav;
      if (h.close) open = false;
    },
    closeOnScreen() {
      open = false; // chin button, Escape, backdrop, another panel taking the slot
    },
    openOnScreen() {
      open = true;
    },
  };
}

describe("side: the select button reopens the library on the side it was left", () => {
  it("left on the tracks: hold closes, press reopens on the tracks", () => {
    const b = board();
    b.press();
    expect(b.state).toEqual({ open: true, sourceNav: false });
    b.hold();
    expect(b.state).toEqual({ open: false, sourceNav: false });
    b.press();
    expect(b.state).toEqual({ open: true, sourceNav: false });
  });

  it("left on the sources: hold closes, press reopens on the sources", () => {
    const b = board();
    b.press();
    b.press(); // flip to sources
    b.hold();
    expect(b.state).toEqual({ open: false, sourceNav: true });
    b.press();
    expect(b.state).toEqual({ open: true, sourceNav: true });
  });

  it("a hold on a CLOSED library leaves it open on the side it was left (the press opened it)", () => {
    const b = board(false, true);
    b.hold();
    expect(b.state).toEqual({ open: true, sourceNav: true });
  });

  it("closed and opened on screen, the side is untouched", () => {
    const b = board();
    b.press();
    b.press();
    b.closeOnScreen();
    b.openOnScreen();
    expect(b.state).toEqual({ open: true, sourceNav: true });
    b.closeOnScreen();
    b.press(); // and the board's press on a library closed on screen only opens it
    expect(b.state).toEqual({ open: true, sourceNav: true });
  });
});

describe("side: the sources drawer follows the side, even after the panel is gone", () => {
  it("entering the sources always shows them", () => {
    expect(drawerAfterSide(true, false, 390)).toBe(true);
    expect(drawerAfterSide(true, false, null)).toBe(true);
  });

  it("back on the tracks, a narrow library (drawer over the list) closes it", () => {
    expect(drawerAfterSide(false, true, 390)).toBe(false);
    expect(drawerAfterSide(false, true, NARROW_LIBRARY_PX - 1)).toBe(false);
  });

  it("a wide library keeps its sidebar column as it was", () => {
    expect(drawerAfterSide(false, true, 1100)).toBe(true);
    expect(drawerAfterSide(false, false, 1100)).toBe(false);
  });

  it("★ the width is the LAST MEASURED one: the hold closes the panel in the same step", () => {
    // The bug: with no element to measure the library read as wide, and a phone reopened on its
    // tracks with the drawer still over them. The caller passes the remembered width; only a
    // library never measured at all (null) falls back to leaving the drawer alone.
    expect(drawerAfterSide(false, true, 390)).toBe(false);
    expect(drawerAfterSide(false, true, null)).toBe(true);
  });
});

describe("row: the cursor comes back on its TRACK, not its index", () => {
  const keys = ["a", "b", "c", "d", "e"];

  it("the saved track, wherever it now sits", () => {
    expect(resolveCursor(keys, "c", 2)).toBe(2);
    expect(resolveCursor([...keys].reverse(), "c", 0)).toBe(2); // re-sorted / reordered
    expect(resolveCursor(["x", ...keys], "c", 2)).toBe(3); // a track added above it
    expect(resolveCursor(["a", "c", "d", "e"], "c", 2)).toBe(1); // a track removed above it
  });

  it("a track that is gone: the row that followed it (now at its old index)", () => {
    expect(resolveCursor(["a", "b", "d", "e"], "c", 2)).toBe(2); // -> d
  });

  it("gone from the end of the list: the last row", () => {
    expect(resolveCursor(["a", "b", "c", "d"], "e", 4)).toBe(3);
  });

  it("gone, from a blob written before the index was saved: the top", () => {
    expect(resolveCursor(keys, "zz", undefined)).toBe(0);
  });

  it("no cursor, or nothing to put it on: no cursor", () => {
    expect(resolveCursor(keys, null, undefined)).toBe(-1);
    expect(resolveCursor(keys, null, -1)).toBe(-1);
    expect(resolveCursor([], "c", 2)).toBe(-1);
  });
});

describe("position: the scroll you left, with the cursor row on screen", () => {
  // 40px rows, row 0 at 30px into the content (under 30px of column headings), a 400px viewport.
  const geo = { rowH: 40, rowsTop: 30, top: 30, viewH: 400 };

  it("★ a row already visible leaves the restored scroll exactly where it was", () => {
    // Row 20 is at 30 + 800 = 830 in content; at scrollTop 500 it sits at 330..370 of 400.
    expect(scrollToShow(20, 500, geo)).toBe(500);
  });

  it("a row under the bottom edge scrolls it up into view, with a row to spare", () => {
    // At 0, row 20 is at 830..870: 470 past the bottom, + one row.
    expect(scrollToShow(20, 0, geo)).toBe(510);
  });

  it("a row hidden under the headings scrolls down to it", () => {
    // At 900, row 20 is at -70..-30, above the 30px headings.
    expect(scrollToShow(20, 900, geo)).toBe(900 - (30 + 70 + 40));
  });

  it("★ a row on the edge, re-measured a fraction past it, stays put (no one-row jump on reopen)", () => {
    // Row 20 bottom exactly at the 400px edge at scrollTop 470; 0.3px past it at 470.3.
    expect(scrollToShow(20, 470, geo)).toBe(470);
    expect(scrollToShow(20, 469.7, geo)).toBe(469.7);
    // A real cut-off (a whole pixel and more) still scrolls.
    expect(scrollToShow(20, 460, geo)).toBe(460 + 10 + 40);
  });

  it("never scrolls above the top, and no cursor moves nothing", () => {
    expect(scrollToShow(0, 20, geo)).toBe(0);
    expect(scrollToShow(-1, 777, geo)).toBe(777);
  });
});

describe("the side survives a reload and a new visit (localStorage)", () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  afterEach(() => {
    if (real) Object.defineProperty(globalThis, "localStorage", real);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });
  const stub = (value: unknown) => Object.defineProperty(globalThis, "localStorage", { configurable: true, value });

  it("round-trips", () => {
    const m = new Map<string, string>();
    stub({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) });
    expect(loadSide()).toBe(false);
    saveSide(true);
    expect(loadSide()).toBe(true);
    saveSide(false);
    expect(loadSide()).toBe(false);
  });

  it("storage that throws (blocked, private mode) is the tracks, and a save is a no-op", () => {
    stub({
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    });
    expect(loadSide()).toBe(false);
    expect(() => saveSide(true)).not.toThrow();
  });

  it("no storage at all is the tracks", () => {
    stub(undefined);
    expect(loadSide()).toBe(false);
  });
});

describe("SHIFT + LOAD: which source shows the deck's track", () => {
  const none = { inCurrent: false, inCollection: false, playlistsWith: [] as string[], inCommunity: false };

  it("the list you are in, when it holds the track (no jump between sources)", () => {
    expect(pickRevealSource({ ...none, inCurrent: true, inCollection: true, inCommunity: true })).toBe("current");
  });

  it("else the Collection, else the first playlist holding it, else Community", () => {
    expect(pickRevealSource({ ...none, inCollection: true, playlistsWith: ["p1"], inCommunity: true })).toBe("collection");
    expect(pickRevealSource({ ...none, playlistsWith: ["p2", "p3"], inCommunity: true })).toEqual({ playlistId: "p2" });
    expect(pickRevealSource({ ...none, inCommunity: true })).toBe("community");
  });

  it("no source holds it: stay where you are", () => {
    expect(pickRevealSource(none)).toBeNull();
  });
});
