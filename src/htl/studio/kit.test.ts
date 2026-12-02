import { describe, expect, it } from "vitest";
import { applyAll, emptyDoc, fingerprint, KIT_NOTE0, KIT_PADS, kitOf, normalizeBoardPad, putKitPad, type Op } from "./arrangement";
import { decodeSongOps, encodeSongOps } from "./songWire";
import { Studio } from "./studio";

let t = 1000;
const board = (author = "a", onOps?: (ops: Op[]) => void) =>
  new Studio({ nowServerMs: () => t, stampMs: () => (t += 1), toCtxTime: (ms) => ms / 1000, playBuffer: () => {}, voiceOf: () => null, author, onOps, setInterval: () => 0, clearInterval: () => {} });

const kick = { name: "kick", source: { videoId: "trk", start: 3, end: 3.3, stems: ["drums" as const] }, srcBpm: 100 };
const snare = { name: "snare", source: { videoId: "trk", start: 5, end: 5.4 }, srcBpm: 100 };

describe("THE KIT — 8 banks × 16 pads, song data", () => {
  it("a pad holds a sound by REFERENCE; one field per pad, so two people loading two pads both land", () => {
    const a = putKitPad({ t: 5, author: "a" }, 0, kick);
    const b = putKitPad({ t: 5, author: "b" }, 17, snare);
    const ab = applyAll(emptyDoc(), [...a, ...b]);
    const ba = applyAll(emptyDoc(), [...b, ...a]);
    expect(fingerprint(ab)).toBe(fingerprint(ba));
    expect(Object.keys(kitOf(ab))).toEqual(["0", "17"]);
    expect(kitOf(ab)[17].name).toBe("snare");
  });

  it("emptying a pad survives the wire (which drops nulls) and wins by stamp", () => {
    const load = putKitPad({ t: 5, author: "a" }, 3, kick);
    const clear = putKitPad({ t: 6, author: "b" }, 3, null);
    const wire = decodeSongOps(JSON.parse(JSON.stringify(encodeSongOps([...clear, ...load]))));
    expect(wire).toHaveLength(2);
    expect(kitOf(applyAll(emptyDoc(), wire))[3]).toBeUndefined();
  });

  it("128 pads, up to 4 layers; junk is not a pad", () => {
    expect(putKitPad({ t: 1, author: "a" }, KIT_PADS, kick)).toEqual([]);
    const p = normalizeBoardPad({ ...kick, layers: [snare, snare, snare, snare], pitch: 99 })!;
    expect(p.layers).toHaveLength(3);
    expect(p.pitch).toBe(24);
    expect(normalizeBoardPad({ source: { videoId: "x", start: 2, end: 1 } })).toBeNull();
    expect(normalizeBoardPad(false)).toBeNull();
  });

  it("loadPad is an edit: the room gets it, undo takes it back, freePad finds the next hole", () => {
    const sent: Op[] = [];
    const s = board("a", (ops) => sent.push(...ops));
    s.loadPad(0, kick);
    s.loadPad(1, snare);
    expect(s.freePad()).toBe(2);
    expect(s.freePad(1)).toBe(2);
    const peer = board("b");
    peer.apply(sent);
    expect(peer.kit[1].name).toBe("snare");
    s.undo();
    expect(s.kit[1]).toBeUndefined();
    expect(s.kit[0].name).toBe("kick");
    s.redo();
    expect(s.kit[1].name).toBe("snare");
  });

  it("the kit's sounds are warmed with the song's", () => {
    const s = board();
    s.loadPad(40, { ...kick, layers: [snare] });
    expect(s.sources.map((x) => x.start).sort()).toEqual([3, 5]);
  });

  it("★ a kit pad played while recording lands in the pad clip, owning its sound", () => {
    const s = board();
    s.loadPad(5, kick);
    const lane = s.addLane("beat");
    s.arm(lane);
    expect(s.record()).toBe(true);
    t += 600;
    expect(s.recordHit(KIT_NOTE0 + 5)).not.toBeNull();
    expect(s.recordHit(KIT_NOTE0 + 6)).toBeNull(); // an empty pad has nothing to record
    const clip = s.stopRecording();
    const p = s.patterns.find((x) => x.id === clip)!;
    expect(p.notes.map((n) => n.pad)).toEqual([KIT_NOTE0 + 5]);
    expect(p.kit[KIT_NOTE0 + 5].source.start).toBe(3);
  });
});
