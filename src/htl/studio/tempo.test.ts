import { describe, expect, it } from "vitest";
import { msAtTick } from "../clock/songClock";
import { arrangementMap, normalizeTempoAuto, setTempoPoint, splitHit, tempoAt, tempoCuts, unrolledMap } from "./tempo";
import { Studio } from "./studio";
import { fingerprint, type Op } from "./arrangement";
import { renderSong, type RenderContext } from "./render";

const BAR = 3840;

describe("tempo points", () => {
  it("normalize: on bar lines, one per bar, in range, sorted; garbage → none", () => {
    expect(normalizeTempoAuto([[BAR + 100, 90], [0, 120], [BAR, 95], [2 * BAR, 9999], ["x"]], BAR)).toEqual([[0, 120], [BAR, 95], [2 * BAR, 400]]);
    expect(normalizeTempoAuto([], BAR)).toBeUndefined();
    expect(setTempoPoint([[0, 120]], BAR * 1.4, 90, BAR)).toEqual([[0, 120], [BAR, 90]]);
    expect(setTempoPoint([[0, 120]], 0, null, BAR)).toBeUndefined();
  });
  it("steps: the last point at or before; before the first, the first; the map keeps only CHANGES", () => {
    const a = [[BAR, 90], [2 * BAR, 90], [3 * BAR, 140]] as const;
    expect([tempoAt(a, 0), tempoAt(a, BAR), tempoAt(a, 3 * BAR + 5)]).toEqual([90, 90, 140]);
    expect(arrangementMap(a, BAR)).toEqual([{ bar: 0, bpm: 90 }, { bar: 3, bpm: 140 }]);
  });
  it("★ round the loop brace the map plays the brace's own tempo curve again, every pass", () => {
    const a = [[0, 120], [BAR, 90], [2 * BAR, 150]] as const; // the brace [0, 2 bars): 120 then 90
    const m = unrolledMap(a, BAR, { on: true, start: 0, end: 2 * BAR }, 0);
    expect(m.slice(0, 5)).toEqual([{ bar: 0, bpm: 120 }, { bar: 1, bpm: 90 }, { bar: 2, bpm: 120 }, { bar: 3, bpm: 90 }, { bar: 4, bpm: 120 }]);
    expect(m.some((p) => p.bpm === 150)).toBe(false); // past the brace is never reached
    // A brace off the bar lines changes tempo where it wraps (a fractional bar).
    const off = unrolledMap([[0, 120], [BAR, 90]], BAR, { on: true, start: BAR / 2, end: 1.5 * BAR }, 0);
    expect(off.slice(0, 4)).toEqual([{ bar: 0, bpm: 120 }, { bar: 1, bpm: 90 }, { bar: 1.5, bpm: 120 }, { bar: 2, bpm: 90 }]);
    // One tempo inside the brace: no unrolling.
    expect(unrolledMap([[0, 120], [4 * BAR, 90]], BAR, { on: true, start: 0, end: 2 * BAR }, 0)).toEqual([{ bar: 0, bpm: 120 }]);
  });
  it("a hit across a tempo change is cut there: each piece starts further into the content", () => {
    expect(tempoCuts([{ bar: 0, bpm: 120 }, { bar: 2, bpm: 90 }], BAR, 0, 4 * BAR)).toEqual([2 * BAR]);
    expect(splitHit({ tick: BAR, maxTicks: 4 * BAR, into: 100 }, [2 * BAR, 9 * BAR])).toEqual([
      { tick: BAR, maxTicks: BAR, into: 100 },
      { tick: 2 * BAR, maxTicks: 3 * BAR, into: 100 + BAR },
    ]);
  });
});

function rig(n = 2) {
  let now = 1000;
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const boards: Studio[] = [];
  const played: { board: number; at: number; off: number; rate: number }[] = [];
  const wakes: (() => void)[] = [];
  for (let i = 0; i < n; i++) {
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (_b, at, off, _d, rate) => void played.push({ board: i, at: +at.toFixed(4), off: +off.toFixed(4), rate: +rate.toFixed(4) }),
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
      author: `b${i}`,
      onOps: (ops) => {
        for (const o of boards) if (o !== s) inflight.push({ at: now + 40, to: o, ops: JSON.parse(JSON.stringify(ops)) });
      },
      setInterval: (fn) => (wakes.push(fn), 0),
      clearInterval: () => {},
    });
    boards.push(s);
  }
  const at = (ms: number) => {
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
  };
  return { boards, played, at, now: () => now };
}

describe("arrangement tempo in the room", () => {
  it("★ a tempo point written WHILE playing: no jump, both boards agree, and bar 2 runs at the new tempo", () => {
    const r = rig();
    const [A, B] = r.boards;
    A.setTempo(120);
    A.play(0);
    r.at(r.now() + 1000);
    const before = A.positionTick;
    A.setTempoPoint(0, 90); // the tempo NOW changes (the map's past with it)…
    A.setTempoPoint(2 * BAR, 60); // …and from bar 3: 60
    expect(Math.abs(A.positionTick - before)).toBeLessThan(1); // the playhead did not move
    r.at(r.now() + 100);
    expect(fingerprint(A.doc)).toBe(fingerprint(B.doc));
    expect(B.tempoAutomated).toBe(true);
    // Bar 3 takes 4 s at 60 BPM; bar 2, at 90, 2⅔ s.
    const c = B.clock;
    expect(msAtTick(c, 3 * BAR) - msAtTick(c, 2 * BAR)).toBeCloseTo(4000, 6);
    expect(msAtTick(c, 2 * BAR) - msAtTick(c, BAR)).toBeCloseTo(8000 / 3, 6);
    expect(Math.abs(A.positionTick - B.positionTick)).toBeLessThan(1);
  });

  it("★ a hand on the tempo OVERRIDES the points for the room; Re-Enable brings them back, with no jump", () => {
    const r = rig();
    const [A, B] = r.boards;
    A.setTempoPoint(0, 100);
    A.setTempoPoint(BAR, 140);
    A.play(0);
    r.at(r.now() + 3000);
    expect(A.bpm).toBe(140); // past bar 2
    B.setTempo(90);
    r.at(r.now() + 100);
    expect([A.tempoOverridden, A.bpm]).toEqual([true, 90]);
    const before = A.positionTick;
    A.reEnableAutomation();
    expect(Math.abs(A.positionTick - before)).toBeLessThan(1);
    r.at(r.now() + 100);
    expect([B.tempoAutomated, B.bpm]).toEqual([true, 140]);
  });

  it("undo takes a tempo point back — while playing, with no jump; the hand's tempo is not an edit", () => {
    const r = rig(1);
    const [A] = r.boards;
    A.setTempo(120);
    A.play(0);
    r.at(r.now() + 1000);
    A.setTempoPoint(0, 80);
    r.at(r.now() + 500);
    const before = A.positionTick;
    A.undo();
    expect(Math.abs(A.positionTick - before)).toBeLessThan(1);
    expect(A.tempoPoints).toEqual([]);
    expect(A.bpm).toBe(120);
    A.redo();
    expect(A.tempoPoints).toEqual([[0, 80]]);
  });

  it("a SCENE's tempo overrides the points too", () => {
    const r = rig(1);
    const [A] = r.boards;
    A.setTempoPoint(0, 100);
    A.setTempoPoint(BAR, 140);
    A.setSceneTempo(0, 80);
    A.play(0);
    r.at(r.now() + 500);
    A.launchScene(0);
    r.at(r.now() + 5000);
    expect([A.tempoOverridden, A.bpm]).toEqual([true, 80]);
  });

  it("★ an audio clip across a tempo change is re-voiced AT the change, at the new rate, further in", () => {
    const r = rig(1);
    const [A] = r.boards;
    const lane = A.addLane("t");
    A.placeRegion(lane, 0, { videoId: "v", start: 0, end: 16 }, 120); // 8 bars of a 120 BPM take, varispeed
    A.setTempoPoint(0, 120);
    A.setTempoPoint(2 * BAR, 60);
    A.play(0);
    const t0 = A.clock.anchor.serverMs / 1000;
    r.at(r.now() + 4300);
    expect(r.played.map((p) => [+(p.at - t0).toFixed(3), p.off, p.rate])).toEqual([
      [0, 0, 1], // bars 1–2 at 120: the take's own speed
      [4, 4, 0.5], // from bar 3 at 60: half speed, 4 s into the take, starting exactly at the change
    ]);
  });

  it("round the loop brace the tempo follows the POSITION: pass 2 plays bar 1's tempo again", () => {
    const r = rig(1);
    const [A] = r.boards;
    A.setTempoPoint(0, 120);
    A.setTempoPoint(BAR, 60);
    A.setLoopBrace({ on: true, start: 0, end: 2 * BAR });
    A.play(0);
    r.at(r.now() + 2000 + 4000 + 500); // bar 1 (2 s) + bar 2 (4 s) + into the next pass
    expect(A.positionTick).toBeLessThan(BAR);
    expect(A.bpm).toBe(120);
  });

  it("the EXPORT renders the tempo changes: a clip on bar 3 starts after 2 bars at 120 + … at the map's time", async () => {
    const [A] = rig(1).boards;
    const lane = A.addLane("t");
    A.placeRegion(lane, 2 * BAR, { videoId: "v", start: 0, end: 2 }, 120);
    A.setTempoPoint(0, 120);
    A.setTempoPoint(BAR, 60);
    const starts: number[] = [];
    let len = 0;
    const node = (extra: object) => ({ connect: (x: unknown) => x, ...extra });
    const ctx: RenderContext = {
      destination: {} as AudioNode,
      createGain: () => node({ gain: { value: 1, setValueAtTime: () => {}, linearRampToValueAtTime: () => {} } }) as unknown as GainNode,
      createBufferSource: () => node({ buffer: null, playbackRate: { value: 1 }, start: (t: number) => void starts.push(t) }) as unknown as AudioBufferSourceNode,
      startRendering: async () => ({}) as AudioBuffer,
    };
    await renderSong({
      blocks: A.blocks,
      clock: A.exportClock,
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
      makeContext: (_c, n) => ((len = n), ctx),
    });
    expect(starts).toEqual([2 + 4]); // bar 1 at 120 (2 s) + bar 2 at 60 (4 s)
    expect(len).toBe(48000 * (2 + 4 + 4)); // …and bar 3 at 60: 10 s
  });
});
