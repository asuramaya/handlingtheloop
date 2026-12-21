import { describe, expect, it } from "vitest";
import { EMPTY_EJECT_MS, decideEmptyEject } from "./sessionFollow";

describe("decideEmptyEject — the anchor's (or a replayed set's) deck is empty", () => {
  it("a replay empties the deck at once: its log says exactly when the deck was empty", () => {
    expect(decideEmptyEject({ loadedId: "abc", emptyForMs: 0, replay: true })).toBe(true);
  });
  it("a live follower waits out an anchor's reload (it ticks vid:null while its own board restores)", () => {
    expect(decideEmptyEject({ loadedId: "abc", emptyForMs: 2500, replay: false })).toBe(false);
    expect(decideEmptyEject({ loadedId: "abc", emptyForMs: EMPTY_EJECT_MS - 1, replay: false })).toBe(false);
    expect(decideEmptyEject({ loadedId: "abc", emptyForMs: EMPTY_EJECT_MS, replay: false })).toBe(true);
  });
  it("nothing loaded, nothing to eject", () => {
    expect(decideEmptyEject({ loadedId: null, emptyForMs: 60_000, replay: true })).toBe(false);
    expect(decideEmptyEject({ loadedId: "", emptyForMs: 60_000, replay: false })).toBe(false);
  });
});
