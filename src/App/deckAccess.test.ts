import { describe, test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { deckAccess } from "./deckAccess";
import type { Deck } from "../htl/audio/Deck";
import type { DeckId } from "../htl/room/protocol";

// The guard lives in the accessor (deckAccess.ts). These pin the two things that make that true:
// the accessor refuses, and the input modules cannot get a deck any other way.
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const midi = readFileSync(new URL("./useMidiRouting.ts", import.meta.url), "utf8");

const fakeEngine = () => {
  const A = { name: "A" } as unknown as Deck;
  const B = { name: "B" } as unknown as Deck;
  return { deck: (id: DeckId) => (id === "A" ? A : B), A, B };
};

describe("deckAccess", () => {
  test("drive() hands out only a deck this device may drive", () => {
    const e = fakeEngine();
    const d = deckAccess(e, (id) => id === "A"); // a stage DJ holding deck A
    expect(d.drive("A")).toBe(e.A);
    expect(d.drive("B")).toBeNull();
  });

  test("the gate is read at the moment of access, not when the accessor was built", () => {
    const e = fakeEngine();
    let mine: DeckId | null = null;
    const d = deckAccess(e, (id) => id === mine);
    expect(d.drive("A")).toBeNull();
    mine = "A"; // granted later in the session
    expect(d.drive("A")).toBe(e.A);
  });

  test("local() is never gated: a listener's own jog feel still applies", () => {
    const e = fakeEngine();
    const d = deckAccess(e, () => false);
    expect(d.local("A")).toBe(e.A);
    expect(d.local("B")).toBe(e.B);
  });
});

describe("the input modules do not reach around the accessor", () => {
  test("the controller routing has no raw deck access at all", () => {
    // Every deck it touches comes from decks.drive or decks.local. The whole file is input, so there
    // is no applier here to exempt.
    expect(midi).not.toMatch(/\bengine\.(?:deck\s*\(|deckA\b|deckB\b)/);
    expect(midi).toMatch(/decks\.drive\(/);
  });

  test("the drive permission is read only inside the accessor", () => {
    // A bare `canDriveDeckRef.current(id)` at a call site is the old shape: a check sitting next to
    // a deck the code already holds, which the next edit can step around. Only the construction
    // of the accessor may read it.
    for (const [name, src] of [["App.tsx", app], ["useMidiRouting.ts", midi]] as const) {
      const reads = src.split("\n").filter((l) => /canDriveDeckRef\.current\(/.test(l));
      expect(reads.length, `${name} never builds the accessor`).toBe(1);
      expect(reads[0], `${name} reads the drive permission outside deckAccess`).toMatch(/deckAccess\(engine,/);
    }
  });

  test("the lock-screen / headphone transport goes through the accessor and announces itself", () => {
    const at = app.indexOf('ms.setActionHandler("play"');
    expect(at).toBeGreaterThan(-1);
    const block = app.slice(app.lastIndexOf("const transport = ", at), at);
    expect(block).toMatch(/decks\.drive\(id\)/);
    expect(block).toMatch(/emitRef\.current\(transportNow\(/);
    expect(app.slice(at, app.indexOf("\n", app.indexOf('ms.setActionHandler("pause"', at)))).not.toMatch(/engine\.deck/);
  });

  test("this device's own feel is set through local(), on both decks", () => {
    for (const m of ["setJogPhysics", "setBendStrength", "setBendMax", "setVinylSpeed", "setBackSpinLength", "setSlip"]) {
      expect(app, m).not.toMatch(new RegExp(`engine\\.deck(?:A|B|\\s*\\([^)]*\\))\\.${m}\\(`));
    }
    expect(app).toMatch(/const d = decks\.local\(id\);\n\s*d\.setJogPhysics/);
  });
});
