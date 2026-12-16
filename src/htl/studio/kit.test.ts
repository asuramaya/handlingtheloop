import { describe, expect, it } from "vitest";
import { applyAll, emptyDoc, fingerprint, KIT_PADS, kitFieldOps, kitOf, kitRoute, kitRouteChain, padKeeps, kitRouteDeck, kitRouteShown, mergeKitOps, normalizeBoardPad, putKitPad, type Op } from "./arrangement";
import { decodeSongOps, encodeSongOps } from "./songWire";
import { Studio } from "./studio";
import { SourceAcquirer } from "./acquire";
import { accountKitOps } from "../media/kitSync";
import { clipIdOf, clipVid, isClip, isLocalClip } from "./source";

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


  it("the kit's sounds are warmed with the song's", () => {
    const s = board();
    s.loadPad(40, { ...kick, layers: [snare] });
    expect(s.sources.map((x) => x.start).sort()).toEqual([3, 5]);
  });


  it("two boards: a CLIP on a pad (a recording / an import) crosses the room, and its re-point to the stored id lands", () => {
    const wireB: Op[][] = [];
    const A = board("a", (ops) => wireB.push(decodeSongOps(JSON.parse(JSON.stringify(encodeSongOps(ops))))));
    const B = board("b");
    const local = clipVid("local-123");
    A.loadPad(9, { name: "vox", source: { videoId: local, start: 0, end: 2.5 } });
    // Uploaded: A re-points the pad at the library id, keeping what was edited meanwhile.
    A.loadPad(9, { ...A.kit[9], gain: 0.5, source: { ...A.kit[9].source, videoId: clipVid("abc") } });
    for (const ops of wireB) B.apply(ops);
    expect(fingerprint(B.doc)).toBe(fingerprint(A.doc));
    expect(B.kit[9].source.videoId).toBe("clip:abc");
    expect(B.kit[9].gain).toBe(0.5);
    expect(isClip(B.kit[9].source.videoId) && !isLocalClip(B.kit[9].source.videoId)).toBe(true);
    expect(clipIdOf(B.kit[9].source.videoId)).toBe("abc");
  });

  it("a clip in memory plays before it is acquired or baked (the acquirer reads it like a cached track)", async () => {
    const buf = { duration: 2, length: 96000, numberOfChannels: 1, sampleRate: 48000 } as unknown as AudioBuffer;
    const acq = new SourceAcquirer({ deckFor: () => null, deckRegion: async () => null, cached: (v) => (v === "clip:x" ? buf : null), decode: async () => buf });
    const got = await acq.regionPcm("clip:x", 0.5, 1.5);
    expect(got?.buffer).toBe(buf);
    expect(got?.duration).toBe(1);
    expect(await acq.regionPcm("clip:x", 0, 1, ["drums"])).toBeNull(); // no stems of its own
  });

  it("ROUTING per pad: its own chain, else the pressing deck's; a printed sound on the master", () => {
    const fx = { chain: [{ kind: "eq", params: {} }] };
    const printed = { source: { ...kick.source, fx } };
    expect(kitRoute({}, kick, "A")).toBe("A"); // as pads always did
    expect(kitRoute({}, printed, "A")).toBe("master"); // a printed sound defaults to the master
    expect(kitRoute({ route: "B" }, kick, "A")).toBe("B");
    expect(kitRoute({ route: "master" }, kick, "B")).toBe("master");
    expect(kitRoute({ route: "B" }, printed, "A")).toBe("B"); // a choice is kept, printed or not
    expect(kitRoute({ route: "own" }, printed, "A")).toBe("A");
    expect(kitRouteShown({ ...printed })).toBe("master");
    expect(kitRouteShown({ ...kick })).toBe("own");
    expect(normalizeBoardPad({ ...kick, route: "B" })!.route).toBe("B");
    expect(normalizeBoardPad({ ...kick, route: "C" })!.route).toBeUndefined();
  });

  it("a NEW sound on a pad keeps how it plays and where it sounds, not the old sound's own settings", () => {
    expect(padKeeps({ ...kick, mode: "loop", route: "A:CHAIN 1", gain: 0.5, pitch: 3 })).toEqual({ mode: "loop", route: "A:CHAIN 1" });
    expect(padKeeps({ ...kick })).toEqual({});
    expect(padKeeps(undefined)).toEqual({});
  });

  it("ROUTING into a chain of a deck: kept by name, resolved as given, junk refused", () => {
    expect(kitRoute({ route: "A:CHAIN 1" }, kick, "B")).toBe("A:CHAIN 1");
    expect(normalizeBoardPad({ ...kick, route: "B:VERB" })!.route).toBe("B:VERB");
    expect(normalizeBoardPad({ ...kick, route: "B:A: odd" })!.route).toBe("B:A: odd"); // a name may hold a colon
    for (const bad of ["A:", "C:VERB", "master:X", " A:X", `A:${"x".repeat(40)}`, 7]) expect(normalizeBoardPad({ ...kick, route: bad })!.route).toBeUndefined();
    expect([kitRouteDeck("A:VERB"), kitRouteChain("A:VERB")]).toEqual(["A", "VERB"]);
    expect([kitRouteDeck("B"), kitRouteChain("B")]).toEqual(["B", null]);
    expect([kitRouteDeck("master"), kitRouteDeck("own"), kitRouteChain("own")]).toEqual([null, null, null]);
  });

  it("two boards: a pad's route crosses the room, and going back to its own deck clears it everywhere", () => {
    const wire: Op[][] = [];
    const A = board("a", (ops) => wire.push(decodeSongOps(JSON.parse(JSON.stringify(encodeSongOps(ops))))));
    const B = board("b");
    A.loadPad(2, { ...kick, route: "B" });
    for (const ops of wire.splice(0)) B.apply(ops);
    expect(B.kit[2].route).toBe("B");
    A.loadPad(2, { ...A.kit[2], route: undefined });
    for (const ops of wire.splice(0)) B.apply(ops);
    expect(B.kit[2].route).toBeUndefined();
    expect(fingerprint(B.doc)).toBe(fingerprint(A.doc));
  });

  it("two boards: a pad routed INTO a chain crosses the room by the chain's name, and back to the channel", () => {
    const wire: Op[][] = [];
    const A = board("a", (ops) => wire.push(decodeSongOps(JSON.parse(JSON.stringify(encodeSongOps(ops))))));
    const B = board("b");
    A.loadPad(4, { ...kick, route: "A:CHAIN 1" });
    for (const ops of wire.splice(0)) B.apply(ops);
    expect(B.kit[4].route).toBe("A:CHAIN 1");
    expect(kitRoute(B.kit[4], B.kit[4], "B")).toBe("A:CHAIN 1"); // the other board sends it to the same chain
    A.loadPad(4, { ...A.kit[4], route: "A" });
    for (const ops of wire.splice(0)) B.apply(ops);
    expect(B.kit[4].route).toBe("A");
    expect(fingerprint(B.doc)).toBe(fingerprint(A.doc));
  });

  it("THE ACCOUNT'S KIT: a new device adopts it, and the room hears the pads that won with their own stamps", () => {
    const home = board("dev1");
    home.loadPad(0, kick);
    home.loadPad(7, snare);
    const account = mergeKitOps(kitFieldOps(home.doc));
    const sent: Op[][] = [];
    const fresh = board("dev2", (ops) => sent.push(ops));
    fresh.loadPad(7, { ...snare, name: "newer snare" }); // this device changed pad 7 later
    const won = fresh.adopt(account);
    expect(won.map((o) => o.field)).toEqual(["p0"]); // pad 7 here is newer and stays
    expect(fresh.kit[0].name).toBe("kick");
    expect(fresh.kit[7].name).toBe("newer snare");
    expect(sent.at(-1)!.map((o) => o.field)).toEqual(["p0"]);
    expect(sent.at(-1)![0].stamp).toEqual(account[0].stamp); // its own stamp, not a new one
  });

  it("a pad holding a clip only this device has is not put on the account", () => {
    const b = board();
    b.loadPad(1, { name: "rec", source: { videoId: clipVid("local-9"), start: 0, end: 1 } });
    b.loadPad(2, { name: "up", source: { videoId: clipVid("abc"), start: 0, end: 1 } });
    expect(accountKitOps(kitFieldOps(b.doc)).map((o) => o.field)).toEqual(["p2"]);
  });
});
