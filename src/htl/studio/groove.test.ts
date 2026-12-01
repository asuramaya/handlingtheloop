import { describe, expect, it } from "vitest";
import { grooveTick, normalizeGroove } from "./groove";
import type { KitPad, Op } from "./arrangement";
import { PLAY_LEAD_MS, Studio } from "./studio";

const S16 = 240;
const g = (v: object) => normalizeGroove({ base: S16, ...v })!;

describe("groove: a clip's feel, applied at playback", () => {
  it("SWING (MPC measure): every second 1/16 moves later; 66% is a triplet feel; the beat lines stay", () => {
    const sw = g({ swing: 66 });
    expect([0, 240, 480, 720, 960].map((t) => grooveTick(t, sw, 1, 0))).toEqual([0, 317, 480, 797, 960]);
    expect(grooveTick(120, sw, 1, 0)).toBe(158); // between the lines: stretched with them, not snapped
    expect(normalizeGroove({ swing: 50 })).toBeNull(); // straight = no groove
  });
  it("QUANTIZE pulls toward the line (100% = onto it)", () => {
    expect(grooveTick(250, g({ quantize: 100 }), 1, 0)).toBe(240);
    expect(grooveTick(260, g({ quantize: 50 }), 1, 0)).toBe(250);
  });
  it("★ RANDOM: different every pass, the same for every board, never more than ±½ a step", () => {
    const r = g({ random: 100 });
    const passA = [0, 1, 2, 3, 4, 5].map((k) => grooveTick(960, r, 12345, k));
    const passB = [0, 1, 2, 3, 4, 5].map((k) => grooveTick(960, r, 12345, k));
    expect(passA).toEqual(passB); // board A and board B
    expect(new Set(passA).size).toBeGreaterThan(3); // it breathes
    for (const t of passA) expect(Math.abs(t - 960)).toBeLessThanOrEqual(S16 / 2);
  });
});

describe("groove in the song", () => {
  const KICK: KitPad = { source: { videoId: "k", start: 0, end: 0.1 }, srcBpm: 120 };
  function rig(n = 1) {
    let now = 1000;
    const wakes: (() => void)[] = [];
    const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
    const heard: number[][] = [];
    const boards: Studio[] = [];
    for (let i = 0; i < n; i++) {
      const h: number[] = [];
      heard.push(h);
      const s: Studio = new Studio({
        nowServerMs: () => now,
        stampMs: () => now,
        toCtxTime: (ms) => ms / 1000,
        playBuffer: (_b, at) => void h.push(Math.round(at * 1000)),
        voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
        padSource: () => KICK,
        author: `b${i}`,
        onOps: (ops) => {
          for (const o of boards) if (o !== s) inflight.push({ at: now + 40, to: o, ops: JSON.parse(JSON.stringify(ops)) });
        },
        setInterval: (fn) => (wakes.push(fn), wakes.length - 1),
        clearInterval: () => {},
      });
      boards.push(s);
    }
    return {
      boards,
      heard,
      at: (ms: number) => {
        while (now < ms) {
          now += 5;
          for (let k = 0; k < inflight.length; ) {
            if (inflight[k].at <= now) {
              const m = inflight.splice(k, 1)[0];
              m.to.apply(m.ops);
            } else k++;
          }
          for (const w of wakes) w();
        }
      },
      get now() {
        return now;
      },
    };
  }
  const clip = (s: Studio) => s.placeClip({ lengthTicks: 3840, loopTicks: 960, notes: [0, 240, 480, 720].map((tick) => ({ pad: 9, tick, velocity: 100 })), kit: { 9: KICK } }, { lane: s.addLane("d"), startTick: 0 })!;

  it("a swung clip plays swung (16ths at 120 BPM: 125 ms straight; the 2nd of each pair 33 ms late at 66%)", () => {
    const r = rig();
    const [s] = r.boards;
    s.setGroove(clip(s), { swing: 66 });
    s.play(0);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 600);
    expect(r.heard[0].map((t) => t - t0).filter((t) => t < 500)).toEqual([0, 165, 250, 415]);
  });

  it("★ multiplayer: a random groove set on one board is heard identically on the other", () => {
    const r = rig(2);
    const [A] = r.boards;
    const c = clip(A);
    A.setGroove(c, { random: 80, swing: 58 });
    r.at(r.now + 100);
    A.play(0);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 4100);
    expect(r.heard[1]).toEqual(r.heard[0]);
    expect(r.heard[0].length).toBeGreaterThan(12);
  });

  it("taking the groove off brings the notes back exactly (nothing was rewritten)", () => {
    const r = rig();
    const [s] = r.boards;
    const c = clip(s);
    s.setGroove(c, { swing: 75, random: 50 });
    s.setGroove(c, null);
    expect(s.patterns[0].groove).toBeNull();
    expect(s.patterns[0].notes.map((n) => n.tick)).toEqual([0, 240, 480, 720]);
  });
});
