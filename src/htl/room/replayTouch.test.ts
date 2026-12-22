import { describe, expect, it } from "vitest";
import { decideOwnLoad, deckStateMoved, fieldHeld } from "./snapshotRepair";

// Playing along with a recorded set (operator, 2026-12-21; docs/session-state.md): the board stays
// open, the set's next MOVE or a seek may override a change, and a mere heartbeat may not.
describe("your own track over a replay's", () => {
  const own = { vid: "mine", at: 0, over: "sets" };
  it("the set keeps driving its own track while yours loads", () => {
    expect(decideOwnLoad({ own, tickVid: "sets", loadedId: "sets", now: 10 })).toBe("none");
  });
  it("yours stays as long as the set leaves the deck alone, with no 30 s window", () => {
    expect(decideOwnLoad({ own, tickVid: "sets", loadedId: "mine", now: 10 })).toBe("hold");
    expect(decideOwnLoad({ own, tickVid: "sets", loadedId: "mine", now: 9e6 })).toBe("hold");
  });
  it("the set's next track takes the deck back", () => {
    expect(decideOwnLoad({ own, tickVid: "next", loadedId: "mine", now: 10 })).toBe("expire");
    expect(decideOwnLoad({ own, tickVid: null, loadedId: "mine", now: 10 })).toBe("expire");
  });
  it("a deck the set has empty can hold yours", () => {
    const o = { vid: "mine", at: 0, over: null };
    expect(decideOwnLoad({ own: o, tickVid: null, loadedId: "mine", now: 10 })).toBe("hold");
    expect(decideOwnLoad({ own: o, tickVid: "next", loadedId: "mine", now: 10 })).toBe("expire");
  });
  it("a room load is untouched by any of this", () => {
    const room = { vid: "mine", at: 0 };
    expect(decideOwnLoad({ own: room, tickVid: "old", loadedId: "mine", now: 10 })).toBe("hold");
    expect(decideOwnLoad({ own: room, tickVid: "old", loadedId: "mine", now: 40_000 })).toBe("expire");
  });
});

describe("a touched control in a replay", () => {
  it("is not taken back by a later recorded board", () => {
    expect(fieldHeld({ touchedAt: 0, now: 60_000, own: null, snapVid: "x", replay: true })).toBe(true);
    expect(fieldHeld({ touchedAt: 0, now: 60_000, own: null, snapVid: "x" })).toBe(false);
    expect(fieldHeld({ touchedAt: undefined, now: 60_000, own: null, snapVid: "x", replay: true })).toBe(false);
  });
  it("a heartbeat is not a move: only the playhead differs", () => {
    expect(deckStateMoved({ position: 1, playing: true, eqLow: 0 }, { position: 9, playing: false, eqLow: 0 })).toBe(false);
    expect(deckStateMoved({ position: 1, playing: true, eqLow: 0 }, { position: 1, playing: true, eqLow: -6 })).toBe(true);
  });
});
