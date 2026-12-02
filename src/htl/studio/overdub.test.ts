import { describe, expect, it } from "vitest";
import { KIT_NOTE0, type Op } from "./arrangement";
import { Studio } from "./studio";

// OVERDUB — the MPC's loop record (operator, 2026-12-01: "the capture/record in real time into a bar
// for the case where we're composing"). 120 BPM: a beat is 500 ms, a bar 2000 ms, PPQ 960.
const BEAT = 960;
let t = 0;
const board = (author = "a", onOps?: (ops: Op[]) => void) =>
  new Studio({ nowServerMs: () => t, stampMs: () => t + 0.001 * Math.random(), toCtxTime: (ms) => ms / 1000, playBuffer: () => () => {}, voiceOf: () => null, author, onOps, setInterval: () => 0, clearInterval: () => {} });

const kick = { name: "kick", source: { videoId: "k", start: 1, end: 1.2 }, srcBpm: 120 };
const snare = { name: "snare", source: { videoId: "s", start: 2, end: 2.2 }, srcBpm: 120 };

function setup(onOps?: (ops: Op[]) => void) {
  t = 10_000;
  const s = board("a", onOps);
  s.setTempo(120);
  s.loadPad(0, kick);
  s.loadPad(1, snare);
  const clip = s.insertPadClip(s.addLane("beat"), 0, 4 * BEAT)!;
  expect(s.overdub(clip)).toBe(true);
  const anchor = s.clock.anchor.serverMs;
  return { s, clip, anchor };
}
const notes = (s: Studio, clip: string) => s.patterns.find((p) => p.id === clip)!.notes.map((n) => [n.pad - KIT_NOTE0, n.tick]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);

describe("OVERDUB: a pad clip loops and every pass adds what you play", () => {
  it("a stopped song COUNTS IN one bar: the loop starts a bar later, braced on the clip", () => {
    const { s, anchor } = setup();
    expect(anchor - 10_000).toBeGreaterThanOrEqual(2000);
    expect(s.loop).toEqual({ on: true, start: 0, end: 4 * BEAT });
    expect(s.clock.playing).toBe(true);
  });

  it("★ a hit lands IN THE CLIP, on the grid, once its moment has passed — the next pass plays it", () => {
    const { s, clip, anchor } = setup();
    t = anchor + 510; // 10 ms late for beat 2
    s.recordHit(KIT_NOTE0 + 0);
    expect(notes(s, clip)).toEqual([[0, BEAT]]); // corrected onto beat 2, already written
    t = anchor + 990; // 10 ms early for beat 3: not written yet (it would sound twice this pass)
    s.recordHit(KIT_NOTE0 + 1);
    expect(notes(s, clip)).toEqual([[0, BEAT]]);
    t = anchor + 1010; // its moment went by
    s.recordHit(KIT_NOTE0 + 0); // (any later activity flushes it — so does the scheduler's wake)
    expect(notes(s, clip)).toEqual([[0, BEAT], [0, 2 * BEAT], [1, 2 * BEAT]]);
  });

  it("the NEXT PASS adds to it: a hit on a step already there is kept once, a new one joins", () => {
    const { s, clip, anchor } = setup();
    t = anchor + 500;
    s.recordHit(KIT_NOTE0 + 0);
    t = anchor + 2000 + 500 + 5; // pass 2, the same kick again, and a snare on beat 4
    s.recordHit(KIT_NOTE0 + 0);
    t = anchor + 2000 + 1500 + 3;
    s.recordHit(KIT_NOTE0 + 1);
    s.stopOverdub();
    expect(notes(s, clip)).toEqual([[0, BEAT], [1, 3 * BEAT]]);
  });

  it("the count-in's last sixteenth is the downbeat; earlier is just the count", () => {
    const { s, clip, anchor } = setup();
    t = anchor - 1000;
    s.recordHit(KIT_NOTE0 + 1);
    t = anchor - 60;
    s.recordHit(KIT_NOTE0 + 0);
    s.stopOverdub();
    expect(notes(s, clip)).toEqual([[0, 0]]);
  });

  it("stop: the brace goes back, the song plays on, the clip owns its sounds", () => {
    const { s, clip, anchor } = setup();
    t = anchor + 500;
    s.recordHit(KIT_NOTE0 + 1);
    s.stopOverdub();
    expect(s.overdubbing).toBeNull();
    expect(s.loop?.on ?? false).toBe(false);
    expect(s.clock.playing).toBe(true);
    expect(s.patterns.find((p) => p.id === clip)!.kit[KIT_NOTE0 + 1].source.videoId).toBe("s");
  });

  it("the room gets every hit (note entities: two people overdubbing one clip both keep theirs)", () => {
    const sent: Op[] = [];
    const { s, clip, anchor } = setup((ops) => sent.push(...ops));
    const peer = board("b");
    t = anchor + 505;
    s.recordHit(KIT_NOTE0 + 0);
    peer.apply(sent);
    // the peer overdubs a snare into the same clip, the same pass
    t = anchor + 1500;
    const sentB: Op[] = [];
    const pb = board("b", (ops) => sentB.push(...ops));
    pb.apply(sent);
    pb.addNote(clip, KIT_NOTE0 + 0, 3 * BEAT);
    s.apply(sentB);
    peer.apply(sentB);
    expect(notes(s, clip)).toEqual(notes(peer, clip));
    expect(notes(s, clip)).toEqual([[0, BEAT], [0, 3 * BEAT]]);
  });
});
