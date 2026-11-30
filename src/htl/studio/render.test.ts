import { describe, expect, it } from "vitest";
import type { Block } from "./block";
import { renderSong, songEndTick, type RenderContext } from "./render";
import type { SourceRef } from "./source";

const BAR = 3840;
const clock = { timeSig: { num: 4, den: 4 as const }, tempoMap: [{ bar: 0, bpm: 120 }] };
const mel: SourceRef = { videoId: "terraBeppin", start: 10, end: 12.4 }; // 4 beats @ 100 BPM = 1 song bar
const drums: SourceRef = { videoId: "hardCocktail", start: 30, end: 31.875 }; // 4 beats @ 128 BPM

function fakeCtx() {
  const starts: { at: number; offset: number; dur: number; rate: number; src: string; gain: number }[] = [];
  let length = 0;
  let sr = 0;
  const make = (_ch: number, len: number, rate: number): RenderContext => {
    length = len;
    sr = rate;
    return {
      destination: {} as AudioNode,
      createGain: () => {
        const g = { gain: { value: 1 }, connect: (n: unknown) => n };
        return g as unknown as GainNode;
      },
      createBufferSource: () => {
        const s = {
          buffer: null as unknown as { src: string },
          playbackRate: { value: 1 },
          gainNode: null as unknown as { gain: { value: number } },
          connect(g: { gain: { value: number } }) {
            s.gainNode = g;
            return g;
          },
          start: (at: number, offset: number, dur: number) =>
            starts.push({ at: +at.toFixed(4), offset: +offset.toFixed(4), dur: +dur.toFixed(4), rate: +s.playbackRate.value.toFixed(4), src: s.buffer.src, gain: s.gainNode.gain.value }),
        };
        return s as unknown as AudioBufferSourceNode;
      },
      startRendering: async () => ({ length, sampleRate: sr }) as unknown as AudioBuffer,
    };
  };
  return { make, starts, get length() {
    return length;
  } };
}
const voice = (s: SourceRef) => ({ duration: s.end - s.start, src: s.videoId }) as unknown as AudioBuffer;

describe("renderSong — the song as an audio file", () => {
  const blocks: Block[] = [
    { id: "m", lane: "L1", startTick: 0, lengthTicks: BAR * 2, loopTicks: BAR, source: mel, srcBpm: 100 },
    { id: "d", lane: "L2", startTick: BAR, lengthTicks: BAR * 2, loopTicks: BAR, source: drums, srcBpm: 128, gain: 0.8 },
  ];

  it("the song runs from bar 1 to the end of its last block, rounded up to a bar", () => {
    expect(songEndTick(blocks, clock)).toBe(BAR * 3);
    expect(songEndTick([{ ...blocks[0], lengthTicks: BAR + 1 }], clock)).toBe(BAR * 2);
  });

  it("every hit is placed exactly as live playback places it (same rate, offset, duration math)", async () => {
    const f = fakeCtx();
    const r = await renderSong({ blocks, clock, bpm: 120, voiceOf: voice, sampleRate: 48000, makeContext: f.make });
    expect(r.ok).toBe(true);
    expect(f.length).toBe(3 * 2 * 48000); // 3 bars at 120 BPM = 6 s
    expect(f.starts).toEqual([
      { at: 0, offset: 0, dur: 2.4, rate: 1.2, src: "terraBeppin", gain: 1 },
      { at: 2, offset: 0, dur: 1.875, rate: 0.9375, src: "hardCocktail", gain: 0.8 }, // same tick: ordered by block id
      { at: 2, offset: 0, dur: 2.4, rate: 1.2, src: "terraBeppin", gain: 1 },
      { at: 4, offset: 0, dur: 1.875, rate: 0.9375, src: "hardCocktail", gain: 0.8 },
    ]);
  });

  it("★ a render REFUSES rather than silently dropping a block this board has not baked", async () => {
    const f = fakeCtx();
    const r = await renderSong({ blocks, clock, bpm: 120, voiceOf: (s) => (s === drums ? null : voice(s)), makeContext: f.make });
    expect(r).toEqual({ ok: false, missing: [drums] });
    expect(f.starts).toEqual([]);
  });
});
