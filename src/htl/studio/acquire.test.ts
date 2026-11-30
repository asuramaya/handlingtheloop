import { describe, expect, it } from "vitest";
import { SourceAcquirer, type AcquireDeps } from "./acquire";
import { Baker, memoryKv } from "./bake";

const fakeBuf = (seconds: number, sr = 1000) => {
  const data = new Float32Array(seconds * sr).map((_, i) => i / sr); // sample value = its time
  return { duration: seconds, sampleRate: sr, numberOfChannels: 1, length: data.length, getChannelData: () => data } as unknown as AudioBuffer;
};

function deps(over: Partial<AcquireDeps> = {}) {
  const calls: string[] = [];
  let decoding = 0;
  let maxConcurrent = 0;
  const d: AcquireDeps = {
    deckFor: () => null,
    deckRegion: async () => null,
    cached: () => null,
    stored: async (vid) => (calls.push(`stored ${vid}`), vid.startsWith("s") ? new ArrayBuffer(8) : null),
    download: async (vid) => (calls.push(`download ${vid}`), vid.startsWith("net") ? new ArrayBuffer(8) : null),
    decode: async () => {
      decoding++;
      maxConcurrent = Math.max(maxConcurrent, decoding);
      await new Promise((r) => setTimeout(r, 5));
      decoding--;
      return fakeBuf(60);
    },
    ...over,
  };
  return { d, calls, max: () => maxConcurrent };
}

describe("SourceAcquirer — a block's source on this board without its track on a deck", () => {
  it("a deck holding the track wins (zero-copy, and the only path to a stem subset)", async () => {
    const { d, calls } = deps({ deckFor: () => "A", deckRegion: async (_k, s, e) => ({ buffer: fakeBuf(60), offset: s, duration: e - s, shared: true }) });
    const a = new SourceAcquirer(d);
    expect(await a.acquire("x")).toBe(true);
    expect((await a.regionPcm("x", 10, 12, ["drums"]))?.duration).toBe(2);
    expect(calls).toEqual([]); // never touched storage or the network
  });

  it("then the decoded-track cache, then stored bytes, then a DOWNLOAD (a late joiner who never had it)", async () => {
    const { d, calls } = deps({ cached: (v) => (v === "mem" ? fakeBuf(60) : null) });
    const a = new SourceAcquirer(d);
    expect(await a.acquire("mem")).toBe(true);
    expect(await a.acquire("saved")).toBe(true);
    expect(await a.acquire("net1")).toBe(true);
    expect(await a.acquire("gone")).toBe(false);
    expect(calls).toEqual(["stored saved", "stored net1", "download net1", "stored gone", "download gone"]);
  });

  it("off deck: the full mix is cut from the decoded track; a stem subset is unavailable (retried when a deck loads it)", async () => {
    const a = new SourceAcquirer(deps().d);
    await a.acquire("saved");
    const r = await a.regionPcm("saved", 10, 12.5);
    expect([r?.offset, r?.duration]).toEqual([10, 2.5]);
    expect(await a.regionPcm("saved", 10, 12.5, ["vocals"])).toBeNull();
  });

  it("★ decodes run ONE AT A TIME and are dropped on release (a whole track is ~90 MB decoded)", async () => {
    const { d, max } = deps();
    const a = new SourceAcquirer(d);
    await Promise.all(["s1", "s2", "s3", "s4"].map((v) => a.acquire(v)));
    expect(max()).toBe(1);
    expect(a.holding).toBe(4);
    for (const v of ["s1", "s2", "s3", "s4"]) a.release(v);
    expect(a.holding).toBe(0);
  });

  it("★ end to end with the Baker: a block whose track is on NO deck still bakes, from the stored copy", async () => {
    const a = new SourceAcquirer(deps().d);
    const baker = new Baker(memoryKv(), {
      acquire: (v) => a.acquire(v),
      regionPcm: (v, s, e, st) => a.regionPcm(v, s, e, st),
      release: (v) => a.release(v),
      toBuffer: (channels, sampleRate) => ({ duration: channels[0].length / sampleRate, numberOfChannels: channels.length, sampleRate, getChannelData: (i: number) => channels[i] }) as unknown as AudioBuffer,
    });
    const src = { videoId: "saved-track", start: 10, end: 12 };
    await baker.warm([src]);
    const key = await baker.keyOf(src);
    expect(baker.readiness(key)).toBe("ready");
    const v = baker.voice(key)!;
    expect(v.duration).toBeCloseTo(2, 3);
    expect(v.getChannelData(0)[0]).toBeCloseTo(10, 3); // the region really starts at 10 s of the track
    expect(a.holding).toBe(0); // the decoded track was released after the copy
  });
});
