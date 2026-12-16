import { describe, expect, it } from "vitest";
import type { Readiness } from "./bake";
import { SamplePeek, type PeekBaker } from "./samplePeek";
import type { SourceRef } from "./source";
import type { StemName } from "../stems";

const buf = (n = 64) => {
  const d = new Float32Array(n).fill(0.5);
  return { numberOfChannels: 1, length: n, getChannelData: () => d } as unknown as AudioBuffer;
};
const src = (start: number, stems?: StemName[]): SourceRef => ({ videoId: "v", start, end: start + 1, ...(stems ? { stems } : {}) });

/** A baker double: warm() records each batch and makes its slices ready; drop() evicts one. */
function fake() {
  const ready = new Map<string, AudioBuffer>();
  const state = new Map<string, Readiness>();
  const batches: SourceRef[][] = [];
  let can = true;
  const b: PeekBaker & { batches: SourceRef[][]; drop(k: string): void; cannot(): void; can(): void } = {
    batches,
    keyOf: async (s) => JSON.stringify(s),
    voice: (k) => ready.get(k) ?? null,
    readiness: (k) => (ready.has(k) ? "ready" : state.get(k) ?? "pending"),
    warm: async (ss) => {
      batches.push([...ss]);
      for (const s of ss) {
        const k = JSON.stringify(s);
        if (can) ready.set(k, buf());
        else state.set(k, "unavailable");
      }
    },
    drop: (k) => {
      ready.delete(k);
      state.set(k, "pending");
    },
    cannot: () => (can = false),
    can: () => (can = true),
  };
  return b;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("SamplePeek — the sample editor's waveforms", () => {
  it("asks once, draws once ready, and tells whoever draws", async () => {
    const b = fake();
    let told = 0;
    const p = new SamplePeek(b, () => told++);
    expect(p.peaks(src(0))).toBeNull();
    expect(p.peaks(src(0))).toBeNull(); // a second draw while baking asks nothing more
    await flush();
    expect(b.batches).toHaveLength(1);
    expect(told).toBe(1);
    expect(p.peaks(src(0))?.length).toBeGreaterThan(0);
  });

  it("asks for everything one draw needs as ONE batch (the mix and four stems: the track taken once)", async () => {
    const b = fake();
    const p = new SamplePeek(b, () => {});
    p.peaks(src(0));
    for (const n of ["drums", "bass", "vocals", "other"] as const) p.peaks(src(0, [n]));
    await flush();
    expect(b.batches).toHaveLength(1);
    expect(b.batches[0]).toHaveLength(5);
  });

  it("a slice DROPPED from memory is asked for again (the editor reopened used to stay blank)", async () => {
    const b = fake();
    let t = 0;
    const p = new SamplePeek(b, () => {}, (f) => queueMicrotask(f), () => t);
    p.peaks(src(0));
    await flush();
    expect(p.peaks(src(0))).not.toBeNull();
    b.drop(JSON.stringify(src(0)));
    t = 5000;
    expect(p.peaks(src(0))).toBeNull();
    await flush();
    expect(b.batches).toHaveLength(2);
    expect(p.peaks(src(0))).not.toBeNull();
  });

  it("never loops on its own: a dropped slice is re-asked at most once per 2 s", async () => {
    const b = fake();
    let t = 0;
    const p = new SamplePeek(b, () => {}, (f) => queueMicrotask(f), () => t);
    p.peaks(src(0));
    await flush();
    b.drop(JSON.stringify(src(0)));
    t = 500; // too soon after the first ask
    p.peaks(src(0));
    await flush();
    expect(b.batches).toHaveLength(1);
    t = 2500;
    p.peaks(src(0));
    await flush();
    expect(b.batches).toHaveLength(2);
  });

  it("a slice this board cannot make is retried slowly, and draws once a deck can make it", async () => {
    const b = fake();
    let t = 0;
    const p = new SamplePeek(b, () => {}, (f) => queueMicrotask(f), () => t);
    b.cannot();
    p.peaks(src(0, ["vocals"]));
    await flush();
    t = 5000;
    p.peaks(src(0, ["vocals"]));
    await flush();
    expect(b.batches).toHaveLength(1); // not every redraw
    b.can();
    t = 16000;
    p.peaks(src(0, ["vocals"]));
    await flush();
    expect(b.batches).toHaveLength(2);
    expect(p.peaks(src(0, ["vocals"]))).not.toBeNull();
  });
});
