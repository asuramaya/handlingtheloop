import { describe, expect, it } from "vitest";
import { applyAll, emptyDoc, fingerprint, putLane, putRegionBlock, putTransport, type Op } from "./arrangement";
import { decodeSongOps, encodeSongOps } from "./songWire";

const st = (t: number, author = "a") => ({ t, author });

describe("songWire — song edits survive the trip as a board intent's string arg", () => {
  it("round-trips lanes, blocks (with their source object) and the transport", () => {
    const ops: Op[] = [
      ...putLane("a:lane0", st(1), { name: "melody", order: 0 }),
      ...putRegionBlock("a:blk1", st(2), { lane: "a:lane0", startTick: 3840, lengthTicks: 7680, loopTicks: 3840, source: { videoId: "terraBeppin", start: 10, end: 12.4, stems: ["vocals"] }, srcBpm: 100 }),
      ...putTransport(st(3), { playing: true, anchorServerMs: 1234.5, anchorTick: 0, bpm: 120, num: 4 }),
      { kind: "block", id: "a:blk1", field: "deleted", value: true, stamp: st(4, "b") },
    ];
    expect(decodeSongOps(encodeSongOps(ops))).toEqual(ops);
    // …and applying the decoded ops gives the same document.
    expect(fingerprint(applyAll(emptyDoc(), decodeSongOps(encodeSongOps(ops))))).toBe(fingerprint(applyAll(emptyDoc(), ops)));
  });

  it("malformed or foreign input decodes to nothing (or skips the bad entries), never throws", () => {
    for (const bad of [undefined, 7, "", "{", "{}", "[1,2]", '[["lane"]]', '[["ghost","x","f",1,1,"a"]]', '[["lane","x","f",null,1,"a"]]']) expect(decodeSongOps(bad)).toEqual([]);
    const mixed = `[["lane","x","name","ok",5,"a"],["nope"],["lane","y","name","fine",6,"b"]]`;
    expect(decodeSongOps(mixed).map((o) => o.id)).toEqual(["x", "y"]);
  });
});
