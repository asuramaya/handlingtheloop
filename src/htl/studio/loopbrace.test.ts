import { describe, expect, it } from "vitest";
import { fingerprint, type KitPad, type Op } from "./arrangement";
import { PLAY_LEAD_MS, Studio } from "./studio";

// THE LOOP BRACE (loop.ts) and PERFORMANCE TIME: the arrangement position wraps inside the brace while
// song time — and the launcher's own clock — run on, never jumping. 120 BPM: a bar is 2 s (3840 ticks).

const BAR = 3840;
const src = (start: number, len = 2) => ({ videoId: "t", start, end: start + len });
const KICK: KitPad = { source: { videoId: "k", start: 0, end: 0.2 }, srcBpm: 120 };

type V = { at: number; off: number; src: number; stopped: number | null };

function rig(n = 1, latency = 40) {
  let now = 1000;
  const wakes: (() => void)[] = [];
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const voices: V[][] = [];
  const boards: Studio[] = [];
  for (let i = 0; i < n; i++) {
    const vs: V[] = [];
    voices.push(vs);
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (buf, at, off) => {
        const v: V = { at: Math.round(at * 1000), off: +off.toFixed(3), src: (buf as unknown as { s: number }).s, stopped: null };
        vs.push(v);
        return (atCtx?: number) => void (v.stopped = Math.round((atCtx ?? now / 1000) * 1000));
      },
      voiceOf: (sr) => ({ duration: sr.end - sr.start, s: sr.start }) as unknown as AudioBuffer,
      padSource: () => KICK,
      random: () => 0.5,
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
    heard: (i: number, t0: number, until = Infinity) =>
      voices[i].filter((v) => (v.stopped === null || v.stopped > v.at) && v.at - t0 < until).map((v) => [v.at - t0, v.src, v.off]),
    get now() {
      return now;
    },
  };
}

/** Bars 1, 2, 3: one 1-bar clip each (sources at 10, 20, 30 s). */
function three(s: Studio) {
  const t = s.addLane("t");
  s.placeRegion(t, 0, src(10), 120);
  s.placeRegion(t, BAR, src(20), 120);
  s.placeRegion(t, 2 * BAR, src(30), 120);
  return t;
}

describe("the arrangement loop", () => {
  it("★ plays into the brace, then round it — forever, with no message at the wrap", () => {
    const r = rig();
    const [s] = r.boards;
    three(s);
    s.setLoopBrace({ on: true, start: BAR, end: 3 * BAR }); // bars 2–3
    s.play(0);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 12100);
    expect(r.heard(0, t0, 12100).map((v) => v.slice(0, 2))).toEqual([
      [0, 10],
      [2000, 20],
      [4000, 30],
      [6000, 20], // wrapped
      [8000, 30],
      [10000, 20],
      [12000, 30],
    ]);
    expect(s.positionTick).toBeGreaterThanOrEqual(BAR);
    expect(s.positionTick).toBeLessThan(3 * BAR);
  });

  it("a clip that spans the brace's start re-enters MID-content on every pass", () => {
    const r = rig();
    const [s] = r.boards;
    const t = s.addLane("t");
    s.paste({ kind: "audio", lane: t, startTick: 0, lengthTicks: 2 * BAR, source: src(40, 4), srcBpm: 120 }); // a 2-bar one-shot from bar 1
    s.setLoopBrace({ on: true, start: BAR, end: 2 * BAR }); // bar 2 only
    s.play(0);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 6100);
    expect(r.heard(0, t0, 6100)).toEqual([
      [0, 40, 0],
      [4000, 40, 2], // pass 1: from 2 s into the clip
      [6000, 40, 2], // pass 2
    ]);
  });

  it("▶ with the loop on and the playhead PAST the brace starts at the brace (not silence past it)", () => {
    const r = rig();
    const [s] = r.boards;
    three(s);
    s.setLoopBrace({ on: true, start: 0, end: 2 * BAR });
    s.seek(6 * BAR); // a click on the timeline put the playhead out there
    s.play();
    r.at(r.now + PLAY_LEAD_MS + 100);
    expect(s.positionTick).toBeLessThan(2 * BAR);
    s.stop();
    s.play(6 * BAR); // asked for explicitly: honoured (Live: past the brace plays on)
    r.at(r.now + PLAY_LEAD_MS + 100);
    expect(s.positionTick).toBeGreaterThan(6 * BAR);
  });

  it("moving the brace while playing never makes the playhead jump", () => {
    const r = rig();
    const [s] = r.boards;
    three(s);
    s.setLoopBrace({ on: true, start: BAR, end: 3 * BAR });
    s.play(0);
    r.at(r.now + PLAY_LEAD_MS + 7000); // pass 2, 1.5 bars in → position bar 2.5
    const before = s.positionTick;
    s.setLoopBrace({ start: 0, end: 4 * BAR });
    expect(Math.abs(s.positionTick - before)).toBeLessThan(10);
  });

  it("★ RECORDING round the loop: one clip, the brace's span, every pass overdubbed into it", () => {
    const r = rig();
    const [s] = r.boards;
    const t = s.addLane("drums");
    s.arm(t);
    s.setLoopBrace({ on: true, start: 0, end: BAR });
    s.record(); // starts the song
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 5);
    s.recordHit(9); // beat 1, pass 1
    r.at(t0 + 2505);
    s.recordHit(9); // beat 2, pass 2
    r.at(t0 + 4005);
    s.recordHit(9); // beat 1 again, pass 3 — the same note: kept once
    r.at(t0 + 4600);
    s.stopRecording();
    const [clip] = s.patterns;
    expect([clip.startTick, clip.lengthTicks]).toEqual([0, BAR]);
    expect(clip.notes.map((n) => n.tick)).toEqual([0, 960]);
  });
});

describe("★ PERFORMANCE time: the launcher never jumps when the arrangement does", () => {
  it("seeking the arrangement under a launched clip keeps the clip on its own phase", () => {
    const r = rig();
    const [s] = r.boards;
    const t = three(s);
    const c = s.toSlot(s.placeRegion(t, 10 * BAR, src(50), 120)!, t, 0)!;
    const t2 = s.addLane("other");
    s.placeRegion(t2, 0, src(60), 120, 8);
    s.launch(c); // with the song: the clip from 0
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 3000); // 1.5 bars in
    s.seek(6 * BAR); // the arrangement jumps
    r.at(t0 + 6100);
    const clip = r.heard(0, t0, 6100).filter((v) => v[1] === 50);
    expect(clip.map((v) => v[0])).toEqual([0, 2000, 4000, 6000]); // never re-phased by the seek
  });

  it("STOP silences launched clips; their tracks stay the launcher's (Ableton) until Back to Arrangement", () => {
    const r = rig();
    const [s] = r.boards;
    const t = three(s);
    const c = s.toSlot(s.placeRegion(t, 10 * BAR, src(50), 120)!, t, 0)!;
    s.launch(c);
    r.at(r.now + 1000);
    s.stop();
    expect(s.trackState(t)).toMatchObject({ playing: null, arrangement: false });
    s.seek(0);
    s.play();
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 2100);
    expect(r.heard(0, t0, 2100).filter((v) => (v[0] as number) >= 0)).toEqual([]); // still the launcher's, stopped
    s.backToArrangement();
    r.at(t0 + 4100);
    expect(r.heard(0, t0, 4100).map((v) => v[1])).toContain(20);
  });
});

describe("★ multiplayer", () => {
  it("one board sets the brace; both wrap the same way", () => {
    const r = rig(2, 40);
    const [A, B] = r.boards;
    three(A);
    A.setLoopBrace({ on: true, start: BAR, end: 3 * BAR });
    r.at(r.now + 100);
    A.play(0);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 8100);
    expect(fingerprint(B.doc)).toBe(fingerprint(A.doc));
    expect(r.heard(1, t0, 8100)).toEqual(r.heard(0, t0, 8100));
    expect(r.heard(1, t0, 8100).map((v) => v[1])).toEqual([10, 20, 30, 20, 30]);
  });
});
