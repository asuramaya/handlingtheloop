import { describe, expect, it } from "vitest";
import { chopPlan, deckGrab, fitTempo, shelfClip, shelfItem, stemsPhrase } from "./shelf";
import { Studio } from "./studio";

const BAR = 3840;
// A 120 BPM track whose first downbeat is at 0.25 s: bars at 0.25, 2.25, 4.25 …
const grid = { bpm: 120, firstBeat: 0.25, interval: 0.5, beatsPerBar: 4, downbeat: 0, beats: Float32Array.from({ length: 64 }, (_, k) => 0.25 + k * 0.5) };

describe("the sounds shelf", () => {
  it("a deck's grab: its LOOP if it has one, else bars from the BAR the playhead is in (the track's own downbeats)", () => {
    expect(deckGrab(grid, 3.1, { start: 1, end: 3 }, 60, 1)).toEqual({ start: 1, end: 3 });
    expect(deckGrab(grid, 3.1, null, 60, 1)).toEqual({ start: 2.25, end: 4.25 }); // mid-bar 2 → bar 2
    expect(deckGrab(grid, 3.1, null, 60, 4)).toEqual({ start: 2.25, end: 10.25 });
    expect(deckGrab(grid, 3.1, null, 5, 4)).toEqual({ start: 0.25, end: 5 }); // too long to fit: as much as the track holds
    // A deck that played to its END (found making a beat: a 0.5 s sliver): step back to whole bars inside it.
    expect(deckGrab(grid, 29.9, null, 30, 1)).toEqual({ start: 26.25, end: 28.25 });
    // A deck at 0:00 — before its first downbeat (0.25 s): the first WHOLE bar, never a clamped short one.
    const late = { ...grid, firstBeat: 0.25, downbeat: 0, beats: undefined };
    expect(deckGrab(late, 0, null, 60, 1)).toEqual({ start: 0.25, end: 2.25 });
  });

  it("stems, in words — the card and the track name say the same", () => {
    expect([stemsPhrase(undefined), stemsPhrase(["drums"]), stemsPhrase(["bass", "vocals", "other"]), stemsPhrase(["drums", "bass"])]).toEqual(["", "drums only", "no drums", "drums+bass"]);
  });

  it("the tempo is FITTED so a slice is whole beats (it loops without creeping); a one-shot keeps the track's", () => {
    expect(fitTempo(2.01, 120)).toBe(119.403); // a bar on a drifting grid: exactly 4 beats
    expect(fitTempo(2, 120)).toBe(120);
    expect(fitTempo(0.3, 120)).toBe(120); // 0.6 of a beat: not a loop
  });

  it("a clip from the shelf LOOPS its slice, filling at least the bars asked for, in whole repeats", () => {
    const one = shelfItem("A:bars:1", "A", "Deck A", "1 bar", "v", { start: 2.25, end: 4.25 }, 120);
    expect(shelfClip(one, { lane: "l", startTick: BAR }, BAR, 4)).toMatchObject({ kind: "audio", startTick: BAR, loopTicks: BAR, lengthTicks: 4 * BAR, srcBpm: 120 });
    const three = shelfItem("A:loop", "A", "Deck A", "loop", "v", { start: 0, end: 1.5 }, 120); // 3 beats
    expect(shelfClip(three, { lane: "l", startTick: 0 }, BAR, 1)).toMatchObject({ loopTicks: 2880, lengthTicks: 5760 }); // 2 repeats ≥ 1 bar
  });

  it("★ in the song, a dropped deck bar sits on the grid and loops — and the room gets it like any clip", () => {
    const s = new Studio({ nowServerMs: () => 0, stampMs: () => 0, toCtxTime: (ms) => ms / 1000, playBuffer: () => {}, voiceOf: () => null, author: "a", setInterval: () => 0, clearInterval: () => {} });
    const lane = s.addLane("t");
    const item = shelfItem("A:bars:1", "A", "Deck A", "1 bar", "v", deckGrab(grid, 3.1, null, 60, 1)!, 120);
    const id = s.paste(shelfClip(item, { lane, startTick: 0 }, BAR, 4), { lane, startTick: 0 })!;
    expect(s.blocks.find((b) => b.id === id)).toMatchObject({ startTick: 0, lengthTicks: 4 * BAR, loopTicks: BAR, source: { videoId: "v", start: 2.25, end: 4.25 } });
  });

  it("★ the CHOP: each hit a pad, a note where it fell — the downbeat kept, doubled hits merged, 16 at most", () => {
    // A 120 BPM bar (2 s): hits on 1, the "and" of 2, 3, and a flam 20 ms after 3 (one hit).
    const p = chopPlan([0.75, 1.0, 1.02], 2, 120);
    expect(p.ticks).toEqual([0, 1440, 1920]); // the downbeat (invisible to the detector) is a hit
    expect(p.hits).toEqual([{ start: 0, end: 0.75 }, { start: 0.75, end: 1.0 }, { start: 1.0, end: 2 }]);
    expect(p.loopTicks).toBe(BAR);
    const many = chopPlan(Array.from({ length: 40 }, (_, i) => i * 0.05), 2, 120);
    expect(many.hits).toHaveLength(16);
    expect(chopPlan([0.01, 0.5], 2, 120).ticks).toEqual([19, 960]); // a hit right at the start: no extra one
  });
});
