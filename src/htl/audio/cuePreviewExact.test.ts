import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { stripComments } from "../testing/sourceScan";

// Cue drumming (operator, 2026-12-01: "when i spam it the sample jumps forward instead of letting me
// play play play"). A held cue / hot cue starts a paused deck EXACTLY at its mark. Deck.play() without
// `exact` phase-snaps a synced deck to the other deck (up to half a beat off the mark), so every tap
// started past the mark. A real Deck needs an AudioContext, so this reads the source.
describe("a cue preview plays from the mark itself", () => {
  test("previewHold starts with play({ exact: true })", () => {
    const src = stripComments(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "Deck.ts"), "utf8"));
    const body = src.slice(src.indexOf("previewHold(pos: number)"), src.indexOf("previewCommit()"));
    expect(body).toMatch(/this\.play\(\{\s*exact:\s*true\s*\}\)/);
    expect(body).not.toMatch(/this\.play\(\)/);
  });
});
