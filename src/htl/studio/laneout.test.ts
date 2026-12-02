import { describe, expect, it } from "vitest";
import { applyAll, emptyDoc, lanes, normalizeLaneOut, putLane, putLaneOut, type Op } from "./arrangement";
import { Studio } from "./studio";

// A TRACK'S OUTPUT (operator, 2026-12-02: "live effects processing that then get rendered out … routing
// to the racks", "or possible point them to specific chains too"): the song bus, a deck's channel, or
// one chain of a deck's rack — song data, so the room hears the same routing.

describe("LANE OUT — a song track through a deck's rack, live", () => {
  it("master by default; a deck, or one of its chains by name; junk is the song bus", () => {
    expect(normalizeLaneOut(undefined)).toBe("master");
    expect(normalizeLaneOut("A")).toBe("A");
    expect(normalizeLaneOut("B:DRUMS")).toBe("B:DRUMS");
    expect(normalizeLaneOut("C")).toBe("master");
    expect(normalizeLaneOut("A:a:b")).toBe("master");
  });

  it("routing is an edit: the room gets it, undo takes it back", () => {
    let t = 1000;
    const sent: Op[] = [];
    const s = new Studio({ nowServerMs: () => t, stampMs: () => (t += 1), toCtxTime: (ms) => ms / 1000, playBuffer: () => {}, voiceOf: () => null, author: "a", onOps: (o) => sent.push(...o), setInterval: () => 0, clearInterval: () => {} });
    const lane = s.addLane("drums");
    s.setLaneOut(lane, "A:DRUMS");
    expect(s.lanes[0].out).toBe("A:DRUMS");
    const peer = lanes(applyAll(emptyDoc(), sent));
    expect(peer[0].out).toBe("A:DRUMS");
    s.undo();
    expect(s.lanes[0].out).toBe("master");
  });

  it("two people routing two tracks both land (one field per track)", () => {
    const ops = [...putLane("a", { t: 1, author: "x" }, { name: "a", order: 0 }), ...putLane("b", { t: 1, author: "x" }, { name: "b", order: 1 }), ...putLaneOut("a", { t: 5, author: "x" }, "A"), ...putLaneOut("b", { t: 5, author: "y" }, "B:VOX")];
    expect(lanes(applyAll(emptyDoc(), ops)).map((l) => l.out)).toEqual(["A", "B:VOX"]);
    expect(lanes(applyAll(emptyDoc(), [...ops].reverse())).map((l) => l.out)).toEqual(["A", "B:VOX"]);
  });
});
