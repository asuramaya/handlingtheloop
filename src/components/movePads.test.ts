import { describe, expect, it } from "vitest";
import { DEFAULT_BINDINGS } from "@htl/state/keybinds";
import { MOVE_PADS } from "./movePads";
import { fireFxPadArg, fxPadPress, fxPadRelease, padsForDeck } from "./fxPads";
import type { Deck } from "@htl/audio";

// FX2 (operator, 2026-12-24): key lock · tempo range · key range · free, then the stems (2026-11-15),
// SHIFT solos. The wire's "@moves:0-3" stay FREEZE · SPIN · BRAKE · CUT, for sets recorded before.
function fakeDeck(padMode = "fx2") {
  const held = new Set<string>();
  return {
    padMode,
    calls: [] as string[],
    cut: false,
    paused: false,
    moveDown(k: string, commit = false) { this.calls.push(`down ${k}${commit ? " commit" : ""}`); held.add(k); },
    moveUp(k: string) { this.calls.push(`up ${k}`); held.delete(k); },
    moveHeld: (k: string) => held.has(k),
    setCut(on: boolean) { this.cut = on; },
    get cutting(): boolean { return this.cut; },
    cutPause(on: boolean) { this.paused = on; this.calls.push(`pause ${on}`); },
    get cutPaused(): boolean { return this.paused; },
    stemControlsReady: true,
    muted: new Set<string>(),
    toggleStem(n: string) { this.calls.push(`toggle ${n}`); if (this.muted.has(n)) this.muted.delete(n); else this.muted.add(n); },
    soloStem(n: string) { this.calls.push(`solo ${n}`); },
    stemActive(n: string) { return !this.muted.has(n); },
  };
}
const D = (d: ReturnType<typeof fakeDeck>) => d as unknown as Deck;

describe("FX2: key and tempo on 1-3, 4 free, the stems on 5-8", () => {
  it("the bank", () => {
    expect(padsForDeck(D(fakeDeck())).map((p) => p?.label ?? null)).toEqual(["LOCK", "BPM ±", "KEY ±", null, "DRUMS", "BASS", "VOCAL", "INST"]);
  });

  it("pads 1-3 name the board button they press, with or without SHIFT, and send nothing themselves", () => {
    ["keylock", "tempoRange", "pitchRange"].forEach((action, i) => {
      for (const shift of [false, true]) {
        const d = fakeDeck();
        expect(fxPadPress(D(d), "Y", i, shift)).toEqual({ fired: false, action });
        expect(fxPadPress(D(d), "Y", i, shift)).toMatchObject({ repeat: true }); // a held key does not run through the ranges
        expect(fxPadRelease(D(d), "Y", i)).toBe(false);
        expect(d.calls).toEqual([]);
      }
    });
    expect(Object.keys(DEFAULT_BINDINGS)).toEqual(expect.arrayContaining(["keylock", "tempoRange", "pitchRange"]));
  });

  it("the free pad does nothing", () => {
    expect(fxPadPress(D(fakeDeck()), "Z", 3)).toEqual({ fired: false });
  });
});

describe("a set recorded when 1-4 were the moves still plays them", () => {
  it("both layers: the slip or the commit, by pad number", () => {
    const d = fakeDeck("cue");
    fireFxPadArg(D(d), "@moves:1", true);
    fireFxPadArg(D(d), "@moves:1", false);
    fireFxPadArg(D(d), "@moves:2!", true);
    fireFxPadArg(D(d), "@moves:2!", false);
    fireFxPadArg(D(d), "@moves:6", true);
    fireFxPadArg(D(d), "@moves:6", false);
    expect(d.calls).toEqual(["down spin", "up spin", "down brake commit", "up brake", "toggle vocals"]);
  });

  it("a move pad lights while its move sounds", () => {
    const d = fakeDeck();
    const brake = MOVE_PADS[2]!;
    brake.on(D(d));
    expect(brake.active!(D(d))).toBe(true);
    brake.off!(D(d));
    expect(brake.active!(D(d))).toBe(false);
  });
});

describe("FX2 pads 5-8: the stems (operator, 2026-11-15)", () => {
  const NAMES = ["drums", "bass", "vocals", "other"];
  it("each pad switches its stem in and out, and lights while it plays", () => {
    NAMES.forEach((n, k) => {
      const d = fakeDeck();
      const pad = MOVE_PADS[4 + k]!;
      expect(pad.active!(D(d))).toBe(true);
      fxPadPress(D(d), "S", 4 + k);
      fxPadRelease(D(d), "S", 4 + k);
      expect(d.calls).toEqual([`toggle ${n}`]);
      expect(pad.active!(D(d))).toBe(false); // out
      fxPadPress(D(d), "S", 4 + k);
      fxPadRelease(D(d), "S", 4 + k);
      expect(pad.active!(D(d))).toBe(true); // back in
    });
  });
  it("SHIFT solos that stem", () => {
    const d = fakeDeck();
    fxPadPress(D(d), "T", 6, true);
    fxPadRelease(D(d), "T", 6);
    expect(d.calls).toEqual(["solo vocals"]);
  });
  it("does nothing while the stems are not ready (no separated track)", () => {
    const d = fakeDeck();
    d.stemControlsReady = false;
    fxPadPress(D(d), "S", 4);
    expect(d.calls).toEqual([]);
    expect(MOVE_PADS[4]!.active!(D(d))).toBe(false);
  });
});
