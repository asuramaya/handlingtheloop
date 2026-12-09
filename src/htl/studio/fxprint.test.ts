import { describe, expect, it } from "vitest";
import { Baker, memoryKv } from "./bake";
import { bakeKey, normalizeFx, normalizeSource, shapeChannels, type FxPrint } from "./source";
import { voicePlan } from "./studio";
import { normalizeBoardPad } from "./arrangement";

// THE SOUND AS IT WAS HEARD (operator, 2026-12-01: "everything gets played back as the raw sample not
// like i hear it in the deck … and if i modify it i lose the sound i had created"). A grab carries the
// deck's effects as DATA (SourceRef.fx); the bake prints them into the audio. These pin the data side;
// scripts/clocklab/printaccept.mjs renders the real devices offline in Chromium.

const echo: FxPrint = { chain: [{ kind: "delay", params: { mix: 0.5, time: 0.375, feedback: 0.4 } }] };

describe("FX PRINT — the deck's effects travel with the sound", () => {
  it("a print is part of the sound's identity: a different print is a different bake; none keeps the old key", async () => {
    const raw = { videoId: "v", start: 1, end: 2 };
    const k0 = await bakeKey(raw);
    expect(await bakeKey({ ...raw })).toBe(k0);
    const k1 = await bakeKey({ ...raw, fx: echo });
    const k2 = await bakeKey({ ...raw, fx: { chain: [{ kind: "delay", params: { mix: 0.6, time: 0.375, feedback: 0.4 } }] } });
    expect(new Set([k0, k1, k2]).size).toBe(3);
  });

  it("canonical: param order does not matter, unknown kinds and junk are dropped, empty is no print", () => {
    const a = normalizeFx({ chain: [{ kind: "delay", params: { time: 0.375, mix: 0.5 } }] });
    const b = normalizeFx({ chain: [{ kind: "delay", params: { mix: 0.5, time: 0.375 } }, { kind: "kazoo", params: {} }] });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(normalizeFx({ chain: [] })).toBeUndefined();
    expect(normalizeFx({ chain: [{ kind: "reverb", params: { mix: NaN, size: "big" } }] })).toEqual({ chain: [{ kind: "reverb", params: {} }] });
    expect(normalizeSource({ videoId: "v", start: 1, end: 2, fx: { chain: [] } })).toEqual({ videoId: "v", start: 1, end: 2 });
  });

  it("★ the bake PRINTS it: the printer runs on a printed source, and only on one", async () => {
    const printed: string[] = [];
    const baker = new Baker(memoryKv(), {
      acquire: async () => true,
      regionPcm: async (_v, s, e) => ({ buffer: { numberOfChannels: 1, sampleRate: 10, length: 100, getChannelData: () => new Float32Array(100).fill(1) }, offset: s, duration: e - s, shared: false }),
      release: () => {},
      toBuffer: (channels, sampleRate) => ({ duration: channels[0].length / sampleRate, length: channels[0].length, numberOfChannels: channels.length, sampleRate, getChannelData: (i: number) => channels[i] }) as unknown as AudioBuffer,
      print: async (channels, sampleRate, fx) => {
        printed.push(fx.chain[0].kind);
        return { channels: channels.map((c) => new Float32Array([...c, 0, 0, 0, 0, 0])), sampleRate }; // + a tail
      },
    });
    const raw = { videoId: "v", start: 1, end: 2 };
    const wet = { ...raw, fx: echo };
    await baker.warm([raw, wet]);
    expect(printed).toEqual(["delay"]);
    expect(baker.voice(await baker.keyOf(raw))!.duration).toBeCloseTo(1);
    expect(baker.voice(await baker.keyOf(wet))!.duration).toBeCloseTo(1.5); // its tail rang out
  });

  it("a kit pad keeps its print (song data — the room renders the same sound)", () => {
    const p = normalizeBoardPad({ name: "kick", source: { videoId: "v", start: 1, end: 1.2, fx: echo }, srcBpm: 120 })!;
    expect(p.source.fx).toEqual(echo);
    expect(JSON.parse(JSON.stringify(p)).source.fx).toEqual(echo);
  });
});

describe("SAMPLE SHAPE — reverse and fades, rendered into the sample", () => {
  it("reversed, then faded in and out (linear), in place", () => {
    const c = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    shapeChannels([c], 10, { rev: true, fadeIn: 0.2, fadeOut: 0.2 });
    expect([...c].map((x) => Math.round(x * 100) / 100)).toEqual([0, 4.5, 8, 7, 6, 5, 4, 3, 1, 0]);
  });
  it("part of the sample's identity (its bake key); fades clamp to its length; absent keeps the old key", async () => {
    const raw = { videoId: "v", start: 1, end: 2 };
    expect(normalizeSource({ ...raw, fadeIn: 5 }).fadeIn).toBe(1);
    expect(normalizeSource({ ...raw, rev: false, fadeIn: 0 })).toEqual(raw);
    const keys = await Promise.all([raw, { ...raw, rev: true }, { ...raw, fadeOut: 0.1 }].map((s) => bakeKey(s)));
    expect(new Set(keys).size).toBe(3);
  });
  it("PITCH is varispeed: +12 plays twice as fast", () => {
    const b = { id: "b", lane: "l", startTick: 0, lengthTicks: 3840, source: { videoId: "v", start: 0, end: 4 } };
    expect(voicePlan(b, 3840, 0, 120, 4)!.rate).toBe(1);
    expect(voicePlan({ ...b, pitch: 12 }, 3840, 0, 120, 4)!.rate).toBeCloseTo(2);
    expect(voicePlan({ ...b, pitch: -12, srcBpm: 60 }, 3840, 0, 120, 4)!.rate).toBeCloseTo(1); // synced ×2, then an octave down
  });
});
