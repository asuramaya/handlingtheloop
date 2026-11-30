import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clampOutputOffsetMs, loadOutputOffsetMs, onOutputOffsetChange, outputOffsetKey, saveOutputOffsetMs } from "./outputOffset";

// The hand-entered output delay for a device that reports none (operator, 2026-11-18: Bluetooth
// outputs that report 0 latency). See outputOffset.ts.

const mapKV = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

describe("output offset storage", () => {
  it("defaults to 0, and each output keeps its own", () => {
    const kv = mapKV();
    expect(loadOutputOffsetMs("", kv)).toBe(0);
    saveOutputOffsetMs("bt-headset", 180, kv);
    saveOutputOffsetMs("", 0, kv);
    expect(loadOutputOffsetMs("bt-headset", kv)).toBe(180);
    expect(loadOutputOffsetMs("", kv)).toBe(0);
    expect(kv.m.has(outputOffsetKey(""))).toBe(false); // 0 is the absence of a value, not a stored 0
  });
  it("clamps to 0..500 ms and refuses junk", () => {
    expect(clampOutputOffsetMs(-40)).toBe(0);
    expect(clampOutputOffsetMs(9999)).toBe(500);
    expect(clampOutputOffsetMs(Number.NaN)).toBe(0);
    const kv = mapKV();
    kv.m.set(outputOffsetKey("x"), "garbage");
    expect(loadOutputOffsetMs("x", kv)).toBe(0);
  });
  it("blocked storage (a private window) still applies the value for this session, and never throws", () => {
    const blocked = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(() => saveOutputOffsetMs("airpods", 210, blocked)).not.toThrow();
    expect(loadOutputOffsetMs("airpods", blocked)).toBe(210);
    expect(loadOutputOffsetMs("airpods", null)).toBe(210);
  });
  it("tells the engine when it moves", () => {
    let n = 0;
    const off = onOutputOffsetChange(() => n++);
    saveOutputOffsetMs("bt", 100, mapKV());
    off();
    saveOutputOffsetMs("bt", 120, mapKV());
    expect(n).toBe(1);
  });
});

describe("the offset reaches both ends of a session", () => {
  // Both the anchor's tick (what it HEARS) and a guest's follow (its own latency) read
  // engine.audibleLatency(); the offset is added there, so neither can miss it.
  it("AudioEngine.audibleLatency adds it; the tick sender and the follower both read audibleLatency", () => {
    const engine = readFileSync(new URL("./AudioEngine.ts", import.meta.url), "utf8");
    const body = engine.slice(engine.indexOf("audibleLatency(): number {"), engine.indexOf("audibleLatency(): number {") + 400);
    expect(body).toMatch(/\+ this\.outputOffsetS/);
    const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
    expect(app).toMatch(/deck\.position\(\) - engine\.audibleLatency\(\) \* rate/); // the tick
    expect(app).toMatch(/engine\.setOutputOffsetMs\(loadOutputOffsetMs\(settings\.audioOutputId\)\)/);
    const follow = readFileSync(new URL("../../App/useSessionSync.ts", import.meta.url), "utf8");
    expect(follow).toMatch(/engine\.audibleLatency\(\) \* rate/); // the follower
  });
});
