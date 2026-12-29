import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { putLane, putRegionBlock, putTransport, type Op } from "./arrangement";
import { DAW_LAYER } from "./daw";
import { KitBoard } from "./kitBoard";
import { Studio } from "./studio";

const pad = (videoId: string) => ({ source: { videoId, start: 1, end: 2 } });
function board(author: string, onOps?: (o: Op[]) => void) {
  let t = 1000;
  return new KitBoard({ stampMs: () => ++t, author, onOps });
}

describe("the DAW layer is parked", () => {
  test("off unless the build asks for it, in the site and in the Worker", () => {
    expect(DAW_LAYER).toBe(false);
    expect(readFileSync("wrangler.jsonc", "utf8")).toMatch(/"__HTL_DAW__":\s*"false"/);
    expect(readFileSync("vite.config.ts", "utf8")).toContain('process.env.HTL_DAW === "1"');
  });
  test("nothing live imports the song engine: only AudioEngine, behind the switch", () => {
    const engine = readFileSync("src/htl/audio/AudioEngine.ts", "utf8").replace(/^import type .*$/gm, ""); // types never ship
    expect(engine).toMatch(/this\.daw = DAW_LAYER\s*\? new DawEngine/);
    expect(engine).not.toMatch(/from "\.\.\/studio\/(studio|render|warp|groove|automation|playable)"/);
    expect(readFileSync("src/htl/studio/kitBoard.ts", "utf8")).not.toMatch(/from "\.\/(studio|dawEngine)"/);
  });
});

describe("the kit board alone (what the live site runs)", () => {
  test("two boards: pads loaded at once on each both land on both", () => {
    const wire: [string, Op[]][] = [];
    const a = board("a", (o) => wire.push(["a", o]));
    const b = board("b", (o) => wire.push(["b", o]));
    a.loadPad(0, pad("x"));
    b.loadPad(1, pad("y"));
    for (const [from, ops] of wire) (from === "a" ? b : a).apply(ops);
    expect(Object.keys(a.kit)).toEqual(["0", "1"]);
    expect(b.kit).toEqual(a.kit);
    expect(a.sources.map((s) => s.videoId).sort()).toEqual(["x", "y"]);
  });
  test("undo and redo a pad, one gesture and a batch as one step each", () => {
    const a = board("a");
    a.loadPad(0, pad("x"));
    a.batch(() => (a.loadPad(1, pad("y")), a.loadPad(0, null)));
    expect(Object.keys(a.kit)).toEqual(["1"]);
    a.undo();
    expect(Object.keys(a.kit)).toEqual(["0"]);
    a.redo();
    expect(Object.keys(a.kit)).toEqual(["1"]);
    a.undo();
    a.undo();
    expect(a.kit).toEqual({});
    expect(a.canUndo).toBe(false);
  });
  test("a song from an older board is kept whole and never touched, though nothing plays it", () => {
    const st = { t: 5, author: "old" };
    const song = [
      ...putLane("l", st, { name: "L", order: 0 }),
      ...putRegionBlock("b", st, { lane: "l", startTick: 0, lengthTicks: 960, source: { videoId: "v", start: 0, end: 1 } }),
      ...putTransport(st, { playing: true, anchorServerMs: 0, anchorTick: 0, bpm: 90, num: 4 }),
    ];
    const a = board("a");
    a.apply(song);
    a.loadPad(3, pad("x"));
    expect(a.bpm).toBe(90);
    expect(a.sources.map((s) => s.videoId)).toEqual(["x"]); // its sounds are not fetched
    // A board with the layer on reads the whole song back out of this one's snapshot.
    const on = new Studio({ nowServerMs: () => 0, stampMs: () => 9, toCtxTime: (ms) => ms / 1000, playBuffer: () => {}, voiceOf: () => null, author: "on", setInterval: () => 0, clearInterval: () => {} });
    on.applySnapshot(JSON.parse(JSON.stringify(a.snapshot())));
    expect(on.blocks.map((x) => x.id)).toEqual(["b"]);
    expect(Object.keys(on.kit)).toEqual(["3"]);
    on.stop();
    on.dispose();
  });
});
