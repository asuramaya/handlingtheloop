import { describe, expect, it } from "vitest";
import { onsetIndex, WARP_CAL_AT_SEC, warpSpeed, warpTrim } from "./warp";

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
});
