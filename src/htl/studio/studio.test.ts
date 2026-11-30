import { describe, expect, it } from "vitest";
import { Baker, copyRegion, memoryKv, type BakeDeps, type RegionPcmLike } from "./bake";
import { blockEvents, sourcesOf, type Block } from "./block";
import { bakeKey, fromRegion, normalizeSource, type SourceRef } from "./source";
import { PPQ } from "../clock/songClock";

// ── fakes ────────────────────────────────────────────────────────────────────────────────────────
const SR = 48000;
// A structural stand-in for AudioBuffer: cast once at this boundary rather than threading typed-array
// generics (Float32Array<ArrayBuffer> vs <ArrayBufferLike>) through every fake below.
function fakeBuffer(channels: Float32Array[], sampleRate = SR): AudioBuffer {
  return { numberOfChannels: channels.length, sampleRate, length: channels[0]?.length ?? 0, duration: (channels[0]?.length ?? 0) / sampleRate, getChannelData: (c: number) => channels[c] } as unknown as AudioBuffer;
}
/** A "track" whose sample i holds the value i, so copied regions can be checked exactly. */
const ramp = (seconds: number) => Float32Array.from({ length: seconds * SR }, (_, i) => i);

function deps(opts: { tracks: Record<string, number>; shared?: boolean; noStems?: boolean; unfetchable?: string[] }) {
  const log: string[] = [];
  const live: Record<string, Float32Array> = {};
  const d: BakeDeps = {
    async acquire(v) {
      log.push(`acquire ${v}`);
      if (opts.unfetchable?.includes(v) || !(v in opts.tracks)) return false;
      live[v] = ramp(opts.tracks[v]);
      return true;
    },
    async regionPcm(v, start, end, stems): Promise<RegionPcmLike | null> {
      log.push(`extract ${v} ${start}-${end}`);
      if (stems?.length && opts.noStems) return null;
      const data = live[v];
      if (!data) return null;
      if (opts.shared) return { buffer: fakeBuffer([data]), offset: start, duration: end - start, shared: true };
      return { buffer: fakeBuffer([data.slice(start * SR, end * SR)]), offset: 0, duration: end - start, shared: false };
    },
    release(v) { log.push(`release ${v}`); delete live[v]; },
    toBuffer: (channels, sampleRate) => fakeBuffer(channels, sampleRate),
  };
  return { d, log, live };
}
const src = (videoId: string, start: number, end: number, stems?: SourceRef["stems"]): SourceRef => ({ videoId, start, end, stems });

// ── source refs ──────────────────────────────────────────────────────────────────────────────────
describe("SourceRef — a block owns what it plays", () => {
  it("pins a region pad's slice, reading the legacy single-stem field", () => {
    expect(fromRegion("vid", { start: 1, end: 2, stems: ["drums"] })).toEqual({ videoId: "vid", start: 1, end: 2, stems: ["drums"] });
    expect(fromRegion("vid", { start: 1, end: 2, stem: "vocals" })).toEqual({ videoId: "vid", start: 1, end: 2, stems: ["vocals"] });
    expect(fromRegion("vid", { start: 2, end: 1 })).toBeNull();
    expect(fromRegion("", { start: 0, end: 1 })).toBeNull();
  });

  it("normalizes so the same audio has one form: stem order, duplicates, and all-four = full mix", () => {
    expect(normalizeSource(src("v", 1, 2, ["vocals", "drums", "drums"]))).toEqual(src("v", 1, 2, ["drums", "vocals"]));
    expect(normalizeSource(src("v", 1, 2, ["other", "vocals", "bass", "drums"]))).toEqual({ videoId: "v", start: 1, end: 2 });
    expect(normalizeSource(src("v", 1, 2, []))).toEqual({ videoId: "v", start: 1, end: 2 });
  });

  it("bake keys are content addresses: same meaning -> same key; anything that changes the audio -> new key", async () => {
    const a = await bakeKey(src("v", 1, 2, ["bass", "drums"]));
    expect(await bakeKey(src("v", 1, 2, ["drums", "bass"]))).toBe(a);
    expect(await bakeKey(src("v", 1.0000000001, 2, ["drums", "bass"]))).toBe(a); // sub-µs dust
    expect(await bakeKey(src("v", 1, 2.5, ["drums", "bass"]))).not.toBe(a);
    expect(await bakeKey(src("w", 1, 2, ["drums", "bass"]))).not.toBe(a);
    expect(await bakeKey(src("v", 1, 2, ["drums"]))).not.toBe(a);
    // ★ an engine change invalidates every bake instead of serving audio from different DSP
    expect(await bakeKey(src("v", 1, 2, ["bass", "drums"]), 2)).not.toBe(a);
    expect(a).toMatch(/^bake:[0-9a-f]{64}$/);
  });
});

// ── materialization ──────────────────────────────────────────────────────────────────────────────
describe("copyRegion — a shared live-buffer slice is never kept", () => {
  it("copies exactly [offset, offset+duration) into private memory", () => {
    const track = ramp(4);
    const r = { buffer: fakeBuffer([track]), offset: 1, duration: 0.5, shared: true };
    const { channels } = copyRegion(r);
    expect(channels[0].length).toBe(0.5 * SR);
    expect(channels[0][0]).toBe(1 * SR);
    expect(channels[0].buffer).not.toBe(track.buffer); // private, not a view of the deck's buffer
    track[SR] = -1; // the pager reuses the live buffer...
    expect(channels[0][0]).toBe(SR); // ...and the bake is unaffected
  });
});

describe("Baker — warm one source at a time, serve voices synchronously, never wait", () => {
  it("bakes every region, grouping by track: each track acquired ONCE and released before the next", async () => {
    const { d, log } = deps({ tracks: { terra: 10, hard: 10 } });
    const b = new Baker(memoryKv(), d);
    await b.warm([src("terra", 1, 2), src("hard", 3, 4, ["drums"]), src("terra", 5, 6)]);
    expect(log).toEqual(["acquire terra", "extract terra 1-2", "extract terra 5-6", "release terra", "acquire hard", "extract hard 3-4", "release hard"]);
    for (const s of [src("terra", 1, 2), src("hard", 3, 4, ["drums"]), src("terra", 5, 6)]) {
      const k = await b.keyOf(s);
      expect(b.readiness(k)).toBe("ready");
      expect(b.voice(k)!.length).toBe(SR);
    }
  });

  it("a shared slice from the deck is copied before it is kept (the pager can reuse the deck buffer)", async () => {
    const { d, live } = deps({ tracks: { terra: 4 }, shared: true });
    const b = new Baker(memoryKv(), d);
    const s = src("terra", 1, 2);
    const acquire = d.acquire;
    let liveTrack: Float32Array | null = null;
    d.acquire = async (v) => { const ok = await acquire(v); liveTrack = live[v]; return ok; };
    await b.warm([s]);
    liveTrack![SR] = -1; // what the deck buffer does after release
    expect(b.voice(await b.keyOf(s))!.getChannelData(0)[0]).toBe(SR);
  });

  it("voice() is synchronous and returns null for anything not ready — the timeline never waits", async () => {
    const { d } = deps({ tracks: { terra: 4 } });
    const b = new Baker(memoryKv(), d);
    const k = await b.keyOf(src("terra", 1, 2));
    expect(b.voice(k)).toBeNull(); // not warmed: silence, immediately
    expect(b.readiness(k)).toBe("pending");
    const warming = b.warm([src("terra", 1, 2)]);
    expect(b.voice(k)).toBeNull(); // mid-bake: still silence, still immediate
    await warming;
    expect(b.voice(k)).not.toBeNull();
  });

  it("what this device cannot produce is UNAVAILABLE locally; the batch still completes", async () => {
    const { d } = deps({ tracks: { terra: 4, hard: 4 }, noStems: true, unfetchable: ["gone"] });
    const b = new Baker(memoryKv(), d);
    await b.warm([src("terra", 1, 2, ["drums"]), src("gone", 0, 1), src("hard", 1, 2)]);
    expect(b.readiness(await b.keyOf(src("terra", 1, 2, ["drums"])))).toBe("unavailable"); // no stems here
    expect(b.readiness(await b.keyOf(src("gone", 0, 1)))).toBe("unavailable"); // cannot fetch
    expect(b.readiness(await b.keyOf(src("hard", 1, 2)))).toBe("ready"); // the rest still baked
  });

  it("a stored bake is reloaded from the store without touching the track at all", async () => {
    const kv = memoryKv();
    await new Baker(kv, deps({ tracks: { terra: 4 } }).d).warm([src("terra", 1, 2)]);
    const second = deps({ tracks: { terra: 4 } });
    const b = new Baker(kv, second.d);
    await b.warm([src("terra", 1, 2)]);
    expect(second.log).toEqual([]); // no acquire, no extract
    expect(b.voice(await b.keyOf(src("terra", 1, 2)))!.getChannelData(0)[0]).toBe(SR);
  });

  it("holds memory under budget by dropping least-recently-used voices to the store, not losing them", async () => {
    const kv = memoryKv();
    const oneSecond = SR * 4; // bytes for 1 s mono
    const b = new Baker(kv, deps({ tracks: { t: 10 } }).d, { memoryBudgetBytes: 2 * oneSecond });
    const s = [src("t", 0, 1), src("t", 1, 2), src("t", 2, 3)];
    await b.warm(s);
    expect(b.memoryBytes).toBeLessThanOrEqual(2 * oneSecond);
    const k0 = await b.keyOf(s[0]);
    expect(b.readiness(k0)).toBe("pending"); // evicted from memory...
    expect(kv.size()).toBe(3); // ...but still in the store
    await b.warm([s[0]]);
    expect(b.readiness(k0)).toBe("ready"); // and comes back without re-extracting
  });
});

// ── blocks on the grid ───────────────────────────────────────────────────────────────────────────
describe("blockEvents — placed blocks become scheduler events", () => {
  const bar = 4 * PPQ;
  const melody: Block = { id: "m", lane: "melody", startTick: 0, lengthTicks: 4 * bar, loopTicks: 2 * bar, source: src("terra", 10, 14) };
  const drums: Block = { id: "d", lane: "drums", startTick: 0, lengthTicks: 4 * bar, loopTicks: bar, source: src("hard", 20, 21, ["drums"]) };

  it("expands loop repeats inside the block: a 1-bar drum loop under a 2-bar melody, over 4 bars", () => {
    const ev = blockEvents([melody, drums], 0, 4 * bar);
    expect(ev.filter((e) => e.lane === "drums").map((e) => e.tick / bar)).toEqual([0, 1, 2, 3]);
    expect(ev.filter((e) => e.lane === "melody").map((e) => e.tick / bar)).toEqual([0, 2]);
  });

  it("windows tile exactly: asking in slices yields the same events, once each", () => {
    const whole = blockEvents([melody, drums], 0, 4 * bar).map((e) => e.id);
    const sliced = [0, 1234, bar + 1, 3 * bar, 4 * bar].flatMap((a, i, xs) => (i ? blockEvents([melody, drums], xs[i - 1], a).map((e) => e.id) : []));
    expect(sliced).toEqual(whole);
  });

  it("ids are stable per (block, tick) and change when the block moves", () => {
    expect(blockEvents([drums], 0, bar)[0].id).toBe("block:d@0");
    expect(blockEvents([{ ...drums, startTick: bar }], 0, 2 * bar)[0].id).toBe(`block:d@${bar}`);
  });

  it("a hit never outlives its block: maxTicks clips the last repeat", () => {
    const odd: Block = { ...drums, lengthTicks: 2.5 * bar };
    expect(blockEvents([odd], 0, 3 * bar).map((e) => e.maxTicks / bar)).toEqual([1, 1, 0.5]);
  });

  it("sourcesOf lists each distinct source once — what warm() should be given", () => {
    expect(sourcesOf([melody, drums, { ...drums, id: "d2", startTick: 8 * bar }])).toHaveLength(2);
  });
});
