import { describe, expect, it } from "vitest";
import { fingerprint, type KitPad, type Op } from "./arrangement";
import { PLAY_LEAD_MS, Studio } from "./studio";

// THE HIT GRID (step 4, operator order 680f383b; §7 stage 8 "change the hat on step 7"): editing the hits
// inside a pad clip. A new hit is its own entity so two people adding to one clip both keep theirs.

const BAR = 3840;
const KICK: KitPad = { source: { videoId: "hc", start: 30, end: 30.25 }, srcBpm: 120 };
const HAT: KitPad = { source: { videoId: "hc", start: 31, end: 31.1 }, srcBpm: 120, gain: 0.6 };
const PADS: Record<number, KitPad> = { 9: KICK, 10: HAT };

function rig(n = 1, latency = 40) {
  let now = 1000;
  const wakes: (() => void)[] = [];
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const voices: { at: number; gain: number }[][] = [];
  const boards: Studio[] = [];
  for (let i = 0; i < n; i++) {
    const vs: { at: number; gain: number }[] = [];
    voices.push(vs);
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (_b, at, _o, _d, _r, gain) => void vs.push({ at: Math.round(at * 1000), gain: +gain.toFixed(3) }),
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
      padSource: (p) => PADS[p] ?? null,
      author: `b${i}`,
      onOps: (ops) => {
        for (const o of boards) if (o !== s) inflight.push({ at: now + latency, to: o, ops: JSON.parse(JSON.stringify(ops)) });
      },
      setInterval: (fn) => (wakes.push(fn), wakes.length - 1),
      clearInterval: (h) => void (wakes[h as number] = () => {}),
    });
    boards.push(s);
  }
  return {
    boards,
    at: (ms: number) => {
      while (now < ms) {
        now = Math.min(ms, now + 5);
        for (let k = 0; k < inflight.length; ) {
          if (inflight[k].at <= now) {
            const m = inflight.splice(k, 1)[0];
            m.to.apply(m.ops);
          } else k++;
        }
        for (const w of wakes) w();
      }
    },
    voices,
    get now() {
      return now;
    },
  };
}

const clipOn = (s: Studio) => s.placeClip({ lengthTicks: BAR, loopTicks: BAR, notes: [{ pad: 9, tick: 0, velocity: 100 }, { pad: 9, tick: 1920 + 30, velocity: 100 }], kit: { 9: KICK } }, { lane: s.addLane("d"), startTick: 0 })!;

describe("the hit grid", () => {
  it("add a hit (only for a pad the clip has a sound for), clamped into the loop", () => {
    const [s] = rig().boards;
    const c = clipOn(s);
    expect(s.addNote(c, 10, 240)).toBeNull(); // no hat in this kit yet
    s.setKitPad(c, 10, HAT);
    s.addNote(c, 10, 240);
    s.addNote(c, 10, 99999);
    expect(s.patterns[0].notes.filter((n) => n.pad === 10).map((n) => n.tick)).toEqual([240, BAR - 1]);
  });

  it("remove a RECORDED hit and an ADDED one; velocity on both", () => {
    const [s] = rig().boards;
    const c = clipOn(s);
    const added = s.addNote(c, 9, 960)!;
    const recorded = s.patterns[0].notes.find((n) => n.tick === 0)!.id;
    s.setNoteVelocity(c, recorded, 40);
    s.setNoteVelocity(c, added, 300);
    expect(s.patterns[0].notes.map((n) => [n.tick, n.velocity])).toEqual([[0, 40], [960, 127], [1950, 100]]);
    s.removeNote(c, recorded);
    s.removeNote(c, added);
    expect(s.patterns[0].notes.map((n) => n.tick)).toEqual([1950]);
    s.undo();
    s.undo();
    expect(s.patterns[0].notes).toHaveLength(3);
  });

  it("Q: every hit onto the 1/16 grid, as one edit (one undo)", () => {
    const [s] = rig().boards;
    const c = clipOn(s);
    s.addNote(c, 9, 965);
    s.quantizeClip(c);
    expect(s.patterns[0].notes.map((n) => n.tick)).toEqual([0, 960, 1920]);
    s.undo();
    expect(s.patterns[0].notes.map((n) => n.tick)).toEqual([0, 965, 1950]);
  });

  it("an edited clip PLAYS its edits (added hit, new velocity, shorter loop)", () => {
    const r = rig();
    const [s] = r.boards;
    const c = clipOn(s);
    s.setKitPad(c, 10, HAT);
    s.addNote(c, 10, 960, 50);
    s.setLoop(c, BAR / 2); // the 2nd recorded hit (1950) is now past the loop: silent, kept
    s.play();
    const p0 = r.now + PLAY_LEAD_MS;
    r.at(p0 + 1900);
    expect(r.voices[0].map((v) => [v.at - p0, v.gain])).toEqual([
      [0, 1],
      [500, 0.3], // hat: gain 0.6 × velocity 50/100
      [1000, 1], // the loop is half a bar now
      [1500, 0.3],
    ]);
  });

  it("★ multiplayer: two boards adding hits to ONE clip at the same moment both keep theirs", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    const c = clipOn(a);
    r.at(r.now + 100);
    a.addNote(c, 9, 480);
    b.addNote(c, 9, 1440); // concurrently, before either has heard the other
    r.at(r.now + 100);
    expect(fingerprint(a.doc)).toBe(fingerprint(b.doc));
    expect(a.patterns[0].notes.map((n) => n.tick)).toEqual([0, 480, 1440, 1950]);
  });
});

describe("×2 — Ableton's duplicate loop", () => {
  it("doubles the loop, copies its hits into the new half, grows a short clip; one undo", async () => {
    const { doubleLoop } = await import("../../components/HitGrid");
    const [s] = rig().boards;
    clipOn(s);
    doubleLoop(s, s.patterns[0]);
    const p = s.patterns[0];
    expect([p.loopTicks, p.lengthTicks]).toEqual([2 * BAR, 2 * BAR]);
    expect(p.notes.map((n) => n.tick)).toEqual([0, 1950, BAR, BAR + 1950]);
    s.undo();
    expect([s.patterns[0].loopTicks, s.patterns[0].lengthTicks, s.patterns[0].notes.length]).toEqual([BAR, BAR, 2]);
  });
});
