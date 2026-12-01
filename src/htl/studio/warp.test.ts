import { describe, expect, it } from "vitest";
import { onsetIndex, WARP_CAL_AT_SEC, warpSpeed, warpTrim } from "./warp";
import { Studio } from "./studio";

describe("warp", () => {
  it("the ratio: song tempo over the clip's, rounded so tempos share bakes; none when it is 1 or out of range", () => {
    expect(warpSpeed(100, 120)).toBe(0.833);
    expect(warpSpeed(120, 120)).toBeNull();
    expect(warpSpeed(120.02, 120)).toBeNull();
    expect(warpSpeed(100, undefined)).toBeNull();
    expect(warpSpeed(500, 100)).toBeNull(); // the engine's ceiling is 4×
  });
  it("the trim: where the source's start lands, from the calibration impulse", () => {
    const sr = 48000;
    // The impulse sits WARP_CAL_AT_SEC after the pad; at speed 0.5 it lands twice as far out.
    expect(warpTrim(10_000 + (WARP_CAL_AT_SEC * sr) / 0.5, 0.5, sr)).toBe(10_000);
    expect(onsetIndex(Float32Array.from([0, 0.1, 0.5, 0.9]))).toBe(2);
    expect(onsetIndex(new Float32Array(4))).toBe(-1);
  });
  it("an AUDIO clip plays its warp once baked (rate 1); before that, varispeed; a pad hit never", () => {
    const played: { rate: number; dur: number }[] = [];
    let warped: AudioBuffer | null = null;
    let now = 1000;
    const wakes: (() => void)[] = [];
    const s = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (buf, _at, _o, _d, rate) => void played.push({ rate: +rate.toFixed(3), dur: +buf.duration.toFixed(3) }),
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
      warpedOf: () => warped,
      padSource: () => ({ source: { videoId: "k", start: 0, end: 0.2 }, srcBpm: 120 }),
      author: "a",
      setInterval: (fn) => (wakes.push(fn), 0),
      clearInterval: () => {},
    });
    s.setTempo(100);
    const lane = s.addLane("t");
    s.placeRegion(lane, 0, { videoId: "v", start: 10, end: 12 }, 120, 4);
    s.placeClip({ lengthTicks: 3840, loopTicks: 3840, notes: [{ pad: 9, tick: 0, velocity: 100 }], kit: { 9: { source: { videoId: "k", start: 0, end: 0.2 }, srcBpm: 120 } } }, { lane: s.addLane("pads"), startTick: 0 }); // its own track (on the same one, the newer clip would cover the audio)
    const run = (ms: number) => {
      while (now < ms) {
        now += 5;
        for (const w of wakes) w();
      }
    };
    s.play(0);
    run(now + 400);
    expect(played.map((p) => p.rate)).toEqual([0.833, 0.833]); // both varispeed: nothing warped yet
    warped = { duration: 2.4 } as unknown as AudioBuffer; // the warp lands (2 s at 120 → 2.4 s at 100)
    run(now + 4000);
    expect(played.slice(2).map((p) => [p.rate, p.dur])).toContainEqual([1, 2.4]); // the audio clip, warped
    expect(played.slice(2).filter((p) => p.dur === 0.2).every((p) => p.rate === 0.833)).toBe(true); // the pad, varispeed
  });
});
