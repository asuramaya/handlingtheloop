import { describe, expect, it } from "vitest";
import { Sampler, voiceOf } from "./Sampler";

// A fake AudioContext that records what each source was told. Enough of the Web Audio surface for
// Sampler — no audio, so the assertions are about scheduling decisions, not sound.
function fakeCtx(currentTime = 10) {
  const sources: FakeSrc[] = [];
  class FakeNode { connect(n: unknown) { return n; } disconnect() {} }
  class FakeGain extends FakeNode { gain = { value: 1, setTargetAtTime() {} }; }
  class FakeSrc extends FakeNode {
    buffer: unknown = null; loop = false; loopStart = 0; loopEnd = 0;
    playbackRate = { value: 1 };
    onended: (() => void) | null = null;
    started: unknown[] | null = null;
    stoppedAt: number | null = null;
    start(...a: unknown[]) { this.started = a; }
    stop(t = 0) { this.stoppedAt = t; }
  }
  const ctx = {
    currentTime, state: "running", sampleRate: 48000,
    createGain: () => new FakeGain(),
    createBufferSource: () => { const s = new FakeSrc(); sources.push(s); return s; },
    createBuffer: (ch: number, n: number, sr: number) => ({ numberOfChannels: ch, length: n, sampleRate: sr, duration: n / sr, getChannelData: () => new Float32Array(n) }),
    resume: async () => {},
  };
  return { ctx: ctx as unknown as AudioContext, sources };
}
const buf = { duration: 2, numberOfChannels: 1, length: 96000, sampleRate: 48000, getChannelData: () => new Float32Array(96000) } as unknown as AudioBuffer;
const routes = () => ({ A: {}, B: {}, master: {} }) as unknown as Record<"A" | "B" | "master", AudioNode>;

describe("Sampler.play — `when` (studio-layer scheduling)", () => {
  it("without `when` behaves exactly as before: starts now (time 0) and chokes the old voice immediately", () => {
    const { ctx, sources } = fakeCtx();
    const s = new Sampler(ctx, routes());
    s.play(3, { buffer: buf, route: "master", mode: "oneshot" });
    s.play(3, { buffer: buf, route: "master", mode: "oneshot" });
    expect(sources[0].started).toEqual([0, 0, undefined]);
    expect(sources[0].stoppedAt).toBe(0); // immediate choke, as today
    expect(sources[1].started![0]).toBe(0);
  });

  it("a future `when` starts the voice at that exact context time, for every mode", () => {
    const { ctx, sources } = fakeCtx(10);
    const s = new Sampler(ctx, routes());
    s.play(1, { buffer: buf, route: "A", mode: "oneshot", when: 10.25, offset: 0.5, duration: 0.25 });
    s.play(2, { buffer: buf, route: "A", mode: "loop", when: 10.5, offset: 0.5, duration: 1 });
    s.play(4, { buffer: buf, route: "B", mode: "bounce", when: 10.75, offset: 0, duration: 0.5 });
    expect(sources[0].started).toEqual([10.25, 0.5, 0.25]);
    expect(sources[1].started).toEqual([10.5, 0.5]);
    expect(sources[2].started).toEqual([10.75, 0]);
  });

  it("a scheduled retrigger chokes the previous voice AT `when`, not at the call (note repeat)", () => {
    const { ctx, sources } = fakeCtx(10);
    const s = new Sampler(ctx, routes());
    // Three repeats of one pad handed over inside one look-ahead window, 125 ms apart.
    s.play(5, { buffer: buf, route: "master", mode: "oneshot", when: 10.125 });
    s.play(5, { buffer: buf, route: "master", mode: "oneshot", when: 10.25 });
    s.play(5, { buffer: buf, route: "master", mode: "oneshot", when: 10.375 });
    expect(sources.map((x) => x.started![0])).toEqual([10.125, 10.25, 10.375]);
    expect(sources[0].stoppedAt).toBe(10.25); // each one cut exactly where the next begins
    expect(sources[1].stoppedAt).toBe(10.375);
    expect(sources[2].stoppedAt).toBeNull(); // the newest rings out
    expect(s.isPlaying(5)).toBe(true);
  });

  it("a `when` already in the past means now — it is never handed to the audio thread as a past time", () => {
    const { ctx, sources } = fakeCtx(10);
    const s = new Sampler(ctx, routes());
    s.play(0, { buffer: buf, route: "master", mode: "oneshot", when: 9.9 });
    expect(sources[0].started![0]).toBe(0);
  });

  it("the returned canceller withdraws a scheduled hit that has not been superseded", () => {
    const { ctx, sources } = fakeCtx(10);
    const s = new Sampler(ctx, routes());
    const cancel = s.play(6, { buffer: buf, route: "master", mode: "oneshot", when: 11 });
    cancel();
    expect(sources[0].stoppedAt).toBe(0);
    expect(s.isPlaying(6)).toBe(false);
  });

  it("cancelling a SUPERSEDED hit silences it without touching the voice that replaced it", () => {
    const { ctx, sources } = fakeCtx(10);
    const s = new Sampler(ctx, routes());
    const cancelFirst = s.play(7, { buffer: buf, route: "master", mode: "oneshot", when: 10.5 });
    s.play(7, { buffer: buf, route: "master", mode: "oneshot", when: 11 });
    cancelFirst();
    expect(sources[0].stoppedAt).toBe(0);
    expect(sources[1].stoppedAt).toBeNull();
    expect(s.isPlaying(7)).toBe(true);
  });
});

describe("Sampler.play — into a chain of a deck", () => {
  // A context whose gains remember what they were connected to.
  function wired() {
    const { ctx, sources } = fakeCtx();
    const gains: { to: unknown[] }[] = [];
    const c = ctx as unknown as { createGain: () => unknown };
    c.createGain = () => {
      const g = { to: [] as unknown[], gain: { value: 1, setTargetAtTime() {} }, connect(n: unknown) { g.to.push(n); return n; }, disconnect() {} };
      gains.push(g);
      return g;
    };
    return { ctx, sources, gains };
  }
  it("a chain route plays through that chain's door; its sidechain key is still its deck's", () => {
    const { ctx, gains } = wired();
    const doors: string[] = [];
    const door = { door: "A:DRUMS" };
    const r = routes();
    const s = new Sampler(ctx, r, (d, chain) => (doors.push(`${d}:${chain}`), door as unknown as AudioNode));
    s.play(1, { buffer: buf, route: "A:DRUMS", mode: "oneshot" });
    expect(doors).toEqual(["A:DRUMS"]);
    const voice = gains.at(-1)!;
    expect(voice.to).toContain(door);
    expect(voice.to).toContain(s.taps.A);
    expect(voice.to).not.toContain(r.A);
  });
  it("without a door to ask (or a plain channel route), the deck's channel", () => {
    const { ctx, gains } = wired();
    const r = routes();
    new Sampler(ctx, r).play(1, { buffer: buf, route: "B:VERB", mode: "oneshot" });
    expect(gains.at(-1)!.to).toContain(r.B);
    const s2 = new Sampler(ctx, r, () => { throw new Error("not asked"); });
    s2.play(2, { buffer: buf, route: "A", mode: "oneshot" });
    expect(gains.at(-1)!.to).toContain(r.A);
  });
});

describe("Sampler.play — a source's buffer is set once (Web Audio throws on a second set)", () => {
  // The fake above lets `buffer` be written any number of times; a real AudioBufferSourceNode does not.
  // Bounce wrote the plain buffer and then its ping-pong copy, so every Bounce press threw after
  // choking the pad's last voice: the pad went silent the moment Bounce was picked in the editor.
  function strictCtx() {
    const made = fakeCtx();
    const base = made.ctx.createBufferSource.bind(made.ctx);
    (made.ctx as unknown as { createBufferSource: () => unknown }).createBufferSource = () => {
      const src = base() as unknown as Record<string, unknown>;
      let held: unknown = null;
      Object.defineProperty(src, "buffer", {
        get: () => held,
        set: (b: unknown) => {
          if (held && b) throw new Error("Cannot set buffer to non-null after it has already been set to a non-null buffer");
          held = b;
        },
      });
      return src;
    };
    return made;
  }
  for (const mode of ["oneshot", "gate", "loop", "bounce"] as const) {
    it(`${mode}: plays without throwing`, () => {
      const { ctx, sources } = strictCtx();
      const s = new Sampler(ctx, routes());
      expect(() => s.play(2, { buffer: buf, route: "A", mode, offset: 0.25, duration: 0.5 })).not.toThrow();
      expect(sources[0].started).not.toBeNull();
    });
  }
  it("bounce plays the ping-pong copy (forward + back), looped over its whole length", () => {
    const { ctx, sources } = strictCtx();
    new Sampler(ctx, routes()).play(2, { buffer: buf, route: "A", mode: "bounce", offset: 0, duration: 0.5 });
    const b = sources[0].buffer as AudioBuffer;
    expect(b).not.toBe(buf);
    expect(sources[0].loop).toBe(true);
    expect(sources[0].loopEnd).toBeCloseTo(b.duration);
  });
});

describe("voices belong to whoever pressed (docs/session-state.md)", () => {
  const press = (s: Sampler, pad: number, who: number, kit: number) => s.play(voiceOf(pad, who), { buffer: buf, route: "A", mode: "loop", kit, rate: 1, follow: { deck: "A", srcBpm: 120, semis: 0 } });
  it("two people on one pad do not cut each other off; one person's retrigger still does", () => {
    const { ctx, sources } = fakeCtx();
    const s = new Sampler(ctx, routes());
    press(s, 8, 0, 3);
    press(s, 8, 2, 3);
    expect(sources[0].stoppedAt).toBeNull();
    press(s, 8, 2, 3);
    expect(sources[1].stoppedAt).toBe(0);
    expect(sources[0].stoppedAt).toBeNull();
  });
  it("the pad stays lit while anyone's voice sounds; a release is one person's, a stop is everyone's", () => {
    const { ctx } = fakeCtx();
    const s = new Sampler(ctx, routes());
    press(s, 8, 0, 3);
    press(s, 8, 2, 3);
    s.stopKit(3, 2);
    expect(s.kitPlaying(3)).toBe(true);
    press(s, 8, 2, 3);
    s.stopKit(3);
    expect(s.kitPlaying(3)).toBe(false);
  });
  it("it lights the pad that was pressed, not the same slot of another bank", () => {
    const { ctx } = fakeCtx();
    const s = new Sampler(ctx, routes());
    press(s, 8, 2, 19); // bank B pad 4, on deck A's slot
    expect(s.kitPlaying(19)).toBe(true);
    expect(s.kitPlaying(3)).toBe(false);
  });
  it("everyone's voices follow the deck's tempo", () => {
    const { ctx, sources } = fakeCtx();
    const s = new Sampler(ctx, routes());
    press(s, 8, 0, 3);
    press(s, 9, 2, 4);
    s.followDeck("A", 132);
    expect(sources.map((x) => x.playbackRate.value)).toEqual([1.1, 1.1]);
  });
});
