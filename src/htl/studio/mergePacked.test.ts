import { describe, expect, it } from "vitest";
import { fingerprint, mergePacked, unpackOps } from "./arrangement";
import { Studio } from "./studio";

let t = 1000;
const board = (author: string) =>
  new Studio({ nowServerMs: () => t, stampMs: () => (t += 1), toCtxTime: (ms) => ms / 1000, playBuffer: () => {}, voiceOf: () => null, author, setInterval: () => 0, clearInterval: () => {} });

describe("saving the song to this device MERGES (two tabs never wipe each other)", () => {
  it("★ a tab with an EMPTY song adds nothing — the saved song survives it", () => {
    const mine = board("a");
    mine.placeRegion(mine.addLane("drums"), 0, { videoId: "v", start: 0, end: 2 }, 120);
    const saved = mine.snapshot();
    const otherTab = board("b"); // an old tab: never restored, nothing in it
    const merged = mergePacked(saved, otherTab.snapshot());
    const back = board("c");
    back.applySnapshot(merged);
    expect(fingerprint(back.doc)).toBe(fingerprint(mine.doc));
    expect(back.blocks).toHaveLength(1);
  });

  it("a real DELETE still wins (a newer tombstone), whichever copy is merged first", () => {
    const mine = board("a");
    const id = mine.placeRegion(mine.addLane("drums"), 0, { videoId: "v", start: 0, end: 2 }, 120)!;
    const before = mine.snapshot();
    mine.removeBlock(id);
    const after = mine.snapshot();
    for (const merged of [mergePacked(before, after), mergePacked(after, before)]) {
      const back = board("c");
      back.applySnapshot(merged);
      expect(back.blocks).toHaveLength(0);
    }
    expect(unpackOps(mergePacked(before, after)).length).toBeGreaterThan(0);
  });
});
