import { describe, expect, it } from "vitest";
import { envelopeAt, normalizeEnvelope, setPoint } from "./automation";
import { fingerprint, laneLevels, type Op } from "./arrangement";
import { renderSong, type RenderContext } from "./render";
import { Studio } from "./studio";

const BAR = 3840;

describe("envelopes", () => {
  const e = normalizeEnvelope([[BAR, 1], [0, 0], [2 * BAR, 0.5]])!;
  it("sorted, straight lines between points, flat outside them", () => {
    expect(e).toEqual([[0, 0], [BAR, 1], [2 * BAR, 0.5]]);
    expect([envelopeAt(e, -5), envelopeAt(e, BAR / 2), envelopeAt(e, 1.5 * BAR), envelopeAt(e, 9 * BAR)]).toEqual([0, 0.5, 0.75, 0.5]);
  });
  it("one point per tick: set moves it, null removes it; the last removed = no envelope", () => {
    expect(setPoint(e, BAR, 0.2)).toEqual([[0, 0], [BAR, 0.2], [2 * BAR, 0.5]]);
    expect(setPoint([[5, 1]], 5, null)).toBeNull();
  });
});

function rig(n = 1) {
  let now = 1000;
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const boards: Studio[] = [];
  for (let i = 0; i < n; i++) {
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: () => {},
      voiceOf: () => null,
      author: `b${i}`,
      onOps: (ops) => {
        for (const o of boards) if (o !== s) inflight.push({ at: now + 40, to: o, ops: JSON.parse(JSON.stringify(ops)) });
      },
      setInterval: () => 0,
      clearInterval: () => {},
    });
    boards.push(s);
  }
  return {
    boards,
    at: (ms: number) => {
      while (now < ms) {
        now += 5;
        for (let k = 0; k < inflight.length; ) {
          if (inflight[k].at <= now) {
            const m = inflight.splice(k, 1)[0];
            m.to.apply(m.ops);
          } else k++;
        }
      }
    },
    get now() {
      return now;
    },
  };
}

describe("track volume automation", () => {
  it("the track's level follows its envelope in arrangement time — round the loop brace too", () => {
    const r = rig();
    const [s] = r.boards;
    const id = s.addLane("t");
    s.setAutoPoint(id, 0, 0);
    s.setAutoPoint(id, BAR, 1);
    s.setLoopBrace({ on: true, start: 0, end: BAR });
    s.play(0);
    const t0 = s.clock.anchor.serverMs;
    expect(s.laneLevelAt(id, t0 + 1000)).toBeCloseTo(0.5, 3); // half-way through bar 1
    expect(s.laneLevelAt(id, t0 + 3000)).toBeCloseTo(0.5, 3); // half-way through pass 2
  });

  it("★ a hand on the fader OVERRIDES the automation (for the room); Re-Enable brings it back", () => {
    const r = rig(2);
    const [A, B] = r.boards;
    const id = A.addLane("t");
    A.setAutoPoint(id, 0, 0.25);
    r.at(r.now + 100);
    B.setLaneMix(id, { gain: 0.9 }); // the other board grabs the fader
    r.at(r.now + 100);
    expect(fingerprint(A.doc)).toBe(fingerprint(B.doc));
    expect(A.lanes[0].autoOff).toBe(true);
    expect(laneLevels(A.lanes, 0).get(id)!.gain).toBe(0.9); // the fader, not the envelope
    A.reEnableAutomation();
    r.at(r.now + 100);
    expect(laneLevels(B.lanes, 0).get(id)!.gain).toBe(0.25);
  });

  it("drawing a point re-enables an overridden envelope; mute still silences an automated track", () => {
    const [s] = rig().boards;
    const id = s.addLane("t");
    s.setAutoPoint(id, 0, 0.5);
    s.setLaneMix(id, { gain: 1 });
    expect(s.lanes[0].autoOff).toBe(true);
    s.setAutoPoint(id, BAR, 0.8);
    expect(s.lanes[0].autoOff).toBe(false);
    s.setLaneMix(id, { mute: true });
    expect(laneLevels(s.lanes, 0).get(id)!.gain).toBe(0);
  });

  it("the export rides the envelope's breakpoints exactly", async () => {
    const [s] = rig().boards;
    const id = s.addLane("t");
    s.placeRegion(id, 0, { videoId: "v", start: 0, end: 2 }, 120);
    s.setAutoPoint(id, 0, 0);
    s.setAutoPoint(id, BAR, 1);
    const ramps: [string, number, number][] = [];
    const node = (extra: object) => ({ connect: (x: unknown) => x, ...extra });
    const ctx: RenderContext = {
      destination: {} as AudioNode,
      createGain: () =>
        node({
          gain: {
            value: 1,
            setValueAtTime: (v: number, t: number) => void ramps.push(["set", +v.toFixed(3), +t.toFixed(3)]),
            linearRampToValueAtTime: (v: number, t: number) => void ramps.push(["ramp", +v.toFixed(3), +t.toFixed(3)]),
          },
        }) as unknown as GainNode,
      createBufferSource: () => node({ buffer: null, playbackRate: { value: 1 }, start: () => {} }) as unknown as AudioBufferSourceNode,
      startRendering: async () => ({}) as AudioBuffer,
    };
    const lane = s.lanes[0];
    await renderSong({
      blocks: s.blocks,
      clock: s.clock,
      bpm: 120,
      mix: laneLevels(s.lanes),
      auto: new Map([[id, lane.autoGain!.map(([t, v]) => [(t * 60) / 120 / 960, v] as [number, number])]]),
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
      makeContext: () => ctx,
    });
    expect(ramps).toEqual([
      ["set", 0, 0],
      ["ramp", 0, 0],
      ["ramp", 1, 2],
    ]);
  });
});

describe("track PAN automation (the same machinery)", () => {
  it("left of centre survives (−1 … +1); the pan knob overrides only the PAN envelope", () => {
    const [s] = rig().boards;
    const id = s.addLane("t");
    s.setAutoPoint(id, 0, -1, undefined, "pan");
    s.setAutoPoint(id, BAR, 1, undefined, "pan");
    s.setAutoPoint(id, 0, 0.5); // a volume point too
    expect(s.lanes[0].autoPan).toEqual([[0, -1], [BAR, 1]]);
    expect(laneLevels(s.lanes, BAR / 2).get(id)).toEqual({ gain: 0.5, pan: 0 });
    s.setLaneMix(id, { pan: 0.3 });
    expect([s.lanes[0].autoPanOff, s.lanes[0].autoOff]).toEqual([true, false]);
    expect(laneLevels(s.lanes, 0).get(id)!.pan).toBe(0.3);
    s.reEnableAutomation(id);
    expect(laneLevels(s.lanes, 0).get(id)!.pan).toBe(-1);
  });

  it("the export rides the pan envelope too", async () => {
    const [s] = rig().boards;
    const id = s.addLane("t");
    s.placeRegion(id, 0, { videoId: "v", start: 0, end: 2 }, 120);
    s.setAutoPoint(id, 0, -1, undefined, "pan");
    s.setAutoPoint(id, BAR, 1, undefined, "pan");
    const pans: [string, number, number][] = [];
    const node = (extra: object) => ({ connect: (x: unknown) => x, ...extra });
    const ctx: RenderContext = {
      destination: {} as AudioNode,
      createGain: () => node({ gain: { value: 1, setValueAtTime: () => {}, linearRampToValueAtTime: () => {} } }) as unknown as GainNode,
      createStereoPanner: () =>
        node({
          pan: {
            value: 0,
            setValueAtTime: (v: number, t: number) => void pans.push(["set", v, t]),
            linearRampToValueAtTime: (v: number, t: number) => void pans.push(["ramp", v, t]),
          },
        }) as unknown as StereoPannerNode,
      createBufferSource: () => node({ buffer: null, playbackRate: { value: 1 }, start: () => {} }) as unknown as AudioBufferSourceNode,
      startRendering: async () => ({}) as AudioBuffer,
    };
    await renderSong({
      blocks: s.blocks,
      clock: s.clock,
      bpm: 120,
      mix: laneLevels(s.lanes),
      autoPan: new Map([[id, s.lanes[0].autoPan!.map(([t, v]) => [(t * 60) / 120 / 960, v] as [number, number])]]),
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
      makeContext: () => ctx,
    });
    expect(pans).toEqual([
      ["set", -1, 0],
      ["ramp", -1, 0],
      ["ramp", 1, 2],
    ]);
  });
});

