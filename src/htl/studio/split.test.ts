import { describe, expect, it } from "vitest";
import { blockHitAt } from "./block";
import { Studio } from "./studio";

const BAR = 3840;
let t = 1000;
const board = () =>
  new Studio({ nowServerMs: () => t, stampMs: () => (t += 1), toCtxTime: (ms) => ms / 1000, playBuffer: () => {}, voiceOf: () => null, author: "a", setInterval: () => 0, clearInterval: () => {} });

describe("split (Ableton's Ctrl+E) and insert pad clip", () => {
  it("★ a split clip plays EXACTLY what the one clip did — every tick, the same content — and is one undo", () => {
    const s = board();
    const lane = s.addLane("t");
    const id = s.placeRegion(lane, 0, { videoId: "v", start: 0, end: 2 }, 120, 4)!; // a 1-bar loop × 4
    const before = s.blocks.find((b) => b.id === id)!;
    const was = [100, BAR + 7, 2.5 * BAR, 3.9 * BAR].map((tk) => blockHitAt(before, tk)!).map((h, i) => [100, BAR + 7, 2.5 * BAR, 3.9 * BAR][i] - h.tick + h.into);
    const right = s.splitBlock(id, 2.5 * BAR)!;
    expect(s.blocks).toHaveLength(2);
    const [l, r] = [s.blocks.find((b) => b.id === id)!, s.blocks.find((b) => b.id === right)!];
    expect([l.startTick, l.lengthTicks, r.startTick, r.lengthTicks]).toEqual([0, 2.5 * BAR, 2.5 * BAR, 1.5 * BAR]);
    const now = [100, BAR + 7, 2.5 * BAR, 3.9 * BAR].map((tk) => {
      const b = tk < 2.5 * BAR ? l : r;
      const h = blockHitAt(b, tk)!;
      return tk - h.tick + h.into;
    });
    expect(now.map((x) => x % BAR)).toEqual(was.map((x) => x % BAR)); // the same place in the loop
    s.undo();
    expect(s.blocks.map((b) => [b.startTick, b.lengthTicks])).toEqual([[0, 4 * BAR]]);
  });

  it("a split outside the clip does nothing", () => {
    const s = board();
    const id = s.placeRegion(s.addLane("t"), BAR, { videoId: "v", start: 0, end: 2 }, 120)!;
    expect(s.splitBlock(id, 0)).toBeNull();
    expect(s.splitBlock(id, 2 * BAR)).toBeNull();
    expect(s.blocks).toHaveLength(1);
  });

  it("insert an EMPTY pad clip — a 1-bar loop to fill in, from scratch", () => {
    const s = board();
    const lane = s.addLane("drums");
    const id = s.insertPadClip(lane, 2 * BAR, BAR)!;
    const p = s.patterns.find((x) => x.id === id)!;
    expect([p.startTick, p.lengthTicks, p.loopTicks, p.notes.length, Object.keys(p.kit).length]).toEqual([2 * BAR, BAR, BAR, 0, 0]);
  });
});
