import { describe, expect, it } from "vitest";
import { applyAll, emptyDoc, kitOf, packDoc, putKitPad, putLane, unpackOps, diffSong, type Op } from "../studio/arrangement";
import type { DeckSnapshot, SessionSnapshot } from "./session";
import { anyDiff, boardDiff, chainChanged, cueSlotsChanged, cuesChanged, masterChanged, pointStep, rackChains, rackChanged, same, withChain } from "./restorePoint";

const guest = (o = {}) => ({ host: false, joined: true, controlling: false, stage: false, ...o });
const me = { host: true, joined: true, controlling: true, stage: false };

describe("when a restore point is taken", () => {
  it("at the first guest with control, never for listeners, knocks or my own devices", () => {
    expect(pointStep([me, me], true, false)).toBeNull();
    expect(pointStep([me, guest()], true, false)).toBeNull();
    expect(pointStep([me, guest({ joined: false, controlling: true })], true, false)).toBeNull();
    expect(pointStep([me, guest({ controlling: true })], true, false)).toBe("take");
    expect(pointStep([me, guest({ stage: true })], true, false)).toBe("take");
  });
  it("once per session: a second grant, or a reload, keeps it; the end frees the next", () => {
    expect(pointStep([me, guest({ controlling: true }), guest({ controlling: true })], true, true)).toBeNull();
    expect(pointStep([], true, true)).toBeNull(); // reloading: still engaged, the roster not here yet
    expect(pointStep([me, guest({ controlling: true })], false, true)).toBeNull(); // the host stepped out, guests stay
    expect(pointStep([], false, true)).toBe("end");
  });
});

const deck = (o: Partial<DeckSnapshot> = {}): DeckSnapshot =>
  ({ videoId: "v", name: "", artist: "", bpm: 120, duration: 60, tempo: 0, trim: 1, level: 1, eqLow: 0, eqMid: 0, eqHigh: 0, filter: 0, eqBypass: false, keylock: true, quantize: true, cuePoint: 0, hotCues: [1, null], hotLoops: [null, { active: false, start: 2, end: 4, beats: 4 }], loop: null, loopInPoint: null, position: 0, playing: false, fx: [{ kind: "comp", bypassed: false, params: { mix: 1 } }], fxChains: [{ name: "VOX", stems: 4, devices: [{ kind: "reverb", bypassed: false, params: { mix: 0.5 } }] }, { name: "DRUM", stems: 1, devices: [] }], ...o });

describe("what differs from the point", () => {
  it("an unchanged board offers nothing, playheads and rounding included", () => {
    const now = deck({ position: 30, playing: true, fx: [{ kind: "comp", bypassed: false, params: { mix: 1.00000001 } }] });
    expect([masterChanged(deck(), now), rackChanged(deck(), now), cuesChanged(deck(), now), chainChanged(deck(), now, "VOX")]).toEqual([false, false, false, false]);
    expect(same({ a: null }, {})).toBe(true);
  });
  it("a chain is its own item; the master's covers its EQ", () => {
    const now = deck({ fxChains: [{ name: "VOX", stems: 4, devices: [] }, { name: "DRUM", stems: 1, devices: [] }] });
    expect([chainChanged(deck(), now, "VOX"), chainChanged(deck(), now, "DRUM"), masterChanged(deck(), now), rackChanged(deck(), now)]).toEqual([true, false, false, true]);
    expect(masterChanged(deck(), deck({ eqLow: -6 }))).toBe(true);
    expect(chainChanged(deck(), now, "MADE LATER")).toBe(false);
  });
  it("a chain taking its stem back takes it from whoever has it now", () => {
    const now = [{ name: "VOX", stems: 0, devices: [] }, { name: "NEW", stems: 6, devices: [] }];
    expect(withChain(deck().fxChains!, now, "VOX")).toEqual([deck().fxChains![0], { name: "NEW", stems: 2, devices: [] }]);
  });
  it("AUTO's own chain is neither a change nor taken away", () => {
    const auto = { name: "AUTO", stems: 0, devices: [] };
    const now = [...deck().fxChains!, auto];
    expect(rackChanged(deck(), deck({ fxChains: now }))).toBe(false);
    expect(rackChains(deck().fxChains, now)).toEqual(now);
  });
  it("cues: only the slots that moved, and only for the same track", () => {
    expect(cueSlotsChanged(deck(), deck({ hotCues: [9, 5], hotLoops: [null, null] }))).toEqual([
      { slot: 0, cue: 1, loop: null },
      { slot: 1, cue: null, loop: { start: 2, end: 4, beats: 4 } },
    ]);
    expect(cuesChanged(deck(), deck({ videoId: "other", hotCues: [9, null] }))).toBe(false);
  });
  it("the whole board leaves a playing deck's track and faders alone", () => {
    const b = (A: DeckSnapshot, o = {}) => ({ decks: { A, B: deck() }, crossfade: 0, zoom: { A: 1, B: 1 }, ...o }) as SessionSnapshot;
    const now = b(deck({ videoId: "other", level: 0.2 }), { crossfade: 1 });
    expect(anyDiff(boardDiff(b(deck()), now, { A: true, B: false }))).toBe(false);
    const d = boardDiff(b(deck()), now, { A: false, B: false });
    expect([d.crossfade, d.A.track, d.A.controls, d.B.track]).toEqual([true, true, true, false]);
  });
});

describe("what the whole board also brings back (operator, 2026-12-25)", () => {
  const b = (A: DeckSnapshot, o = {}) => ({ decks: { A, B: deck() }, crossfade: 0, zoom: { A: 1, B: 1 }, ...o }) as SessionSnapshot;
  const stop = { A: false, B: false };
  const take = (events: string) => ({ vid: "v", startTick: 0, loopTicks: 3840, phase: "idle", events });
  it("the tempo range and the SYNC / KEY roles, once both decks are stopped", () => {
    const was = b(deck(), { tempoRange: 8, syncSlave: "B", keySlave: null });
    const now = b(deck(), { tempoRange: 16, syncSlave: null, keySlave: "A" });
    expect(boardDiff(was, now, stop)).toMatchObject({ range: true, roles: true });
    expect(anyDiff(boardDiff(was, now, { A: false, B: true }))).toBe(false);
    expect(anyDiff(boardDiff(b(deck()), now, stop))).toBe(false); // a point from before these were in it
  });
  it("a deck's loop when it is stopped; its pad loop either way; neither from another track", () => {
    const loop = { active: true, start: 1, end: 3, beats: 4 };
    const was = b(deck({ loop }), { takes: { A: take("a1,3,0,100;a2,5,960,80"), B: null } });
    const now = b(deck(), { takes: { A: take("a1,3,0,100"), B: null } });
    expect(boardDiff(was, now, stop).A).toMatchObject({ loop: true, take: true });
    expect(boardDiff(was, now, { A: true, B: false }).A).toMatchObject({ loop: false, take: true });
    const other = boardDiff(was, b(deck({ videoId: "x" }), { takes: { A: null, B: null } }), stop).A;
    expect(other).toMatchObject({ track: true, loop: false, take: false });
    const again = b(deck({ loop }), { takes: { A: { ...take("a2,5,960,80;a1,3,0,100"), phase: "overdub" }, B: null } });
    expect(anyDiff(boardDiff(was, again, stop))).toBe(false); // the same hits in another order, recording or not
  });
});

describe("the song put back", () => {
  const at = (t: number, author = "a") => ({ t, author });
  const pad = (n: string) => ({ source: { videoId: "v", start: 0, end: 1 }, name: n });
  it("two boards end on the old song: a changed pad, an added one, a cleared one, a new track", () => {
    const was = applyAll(emptyDoc(), [...putKitPad(at(1), 0, pad("OLD")), ...putKitPad(at(1), 1, pad("GONE")), ...putLane("l1", at(1), { name: "one", order: 0 })]);
    const edits = [...putKitPad(at(5, "g"), 0, pad("NEW")), ...putKitPad(at(5, "g"), 1, null), ...putKitPad(at(5, "g"), 7, pad("ADDED")), ...putLane("l2", at(5, "g"), { name: "two", order: 1 })];
    const now = applyAll(was, edits);
    const ops: Op[] = diffSong(packDoc(was), packDoc(now)).map((o) => ({ ...o, stamp: at(9, "host") }));
    const other = applyAll(applyAll(emptyDoc(), unpackOps(packDoc(now))), JSON.parse(JSON.stringify(ops)));
    for (const doc of [applyAll(now, ops), other]) {
      expect(kitOf(doc)).toEqual(kitOf(was));
      expect(doc.entities.lane.l2.deleted.value).toBe(true);
      expect(diffSong(packDoc(was), packDoc(doc))).toEqual([]);
    }
  });
  it("the transport is not the song", () => {
    const was = emptyDoc();
    const now = applyAll(was, [{ kind: "song", id: "transport", field: "bpm", value: 99, stamp: at(3) }]);
    expect(diffSong(packDoc(was), packDoc(now))).toEqual([]);
  });
});
