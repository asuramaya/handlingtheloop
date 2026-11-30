import { describe, expect, it, vi } from "vitest";
import { JogEngine, type JogHost } from "./JogEngine";

// ★ THE CATCH KEEPS REAL TIME ON A THROTTLED SCREEN (operator, 2026-11-16: an iPhone guest heard "a
// ghost play at the end in super slow speed" after the host's backspins). The coast steps on animation
// frames, which a phone slows to a few a second (screen locked, background, Low Power Mode); each step
// was capped at 50 ms, so at 4 fps the catch back to play ran ~5x slow, voiced on the scratch voice.

function rig() {
  const t0 = Date.now();
  const s = { start: 30, playing: true };
  const host: JogHost = {
    position: () => s.start,
    startOffset: () => s.start,
    setStartOffset: (v) => void (s.start = v),
    playing: () => s.playing,
    setPlaying: (v) => void (s.playing = v),
    loaded: () => true,
    duration: () => 300,
    rate: () => 1,
    effRate: () => 1,
    play: () => {},
    pause: () => {},
    spawnSource: () => {},
    stopSource: () => {},
    clearBend: () => {},
    connectScratch: () => {},
    slipArm: () => {},
    slipArmForce: () => {},
    slipReleasePos: () => null,
    loopBounds: () => null,
  };
  const ctx = { state: "running", sampleRate: 48000, resume: () => {} } as unknown as AudioContext;
  Object.defineProperty(ctx, "currentTime", { get: () => (Date.now() - t0) / 1000 });
  return { je: new JogEngine(ctx, host), s };
}

/** ms from a hard backspin's release until the deck is playing again, with frames every `frameMs`
 *  (null = frames never come, a hidden tab). */
function landAfter(frameMs: number | null): number {
  vi.useFakeTimers();
  if (frameMs == null) vi.stubGlobal("requestAnimationFrame", () => 1);
  else vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, frameMs) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  try {
    const { je, s } = rig();
    je.scrubBegin();
    je.scrubEnd(undefined, -6); // a hard backspin, released on a playing deck
    let ms = 0;
    while (!s.playing && ms < 20000) {
      vi.advanceTimersByTime(10);
      ms += 10;
    }
    return ms;
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

describe("JogEngine: a backspin's catch lands in real time however slow the frames", () => {
  it("at 4 frames a second the deck is back at play speed as soon as at 60", () => {
    const smooth = landAfter(16);
    const throttled = landAfter(250);
    expect(smooth).toBeGreaterThan(0);
    expect(throttled).toBeLessThanOrEqual(smooth + 300); // was ~5x smooth: the slow-motion ghost
  });
  it("frames that stop altogether do not strand the platter: a timer keeps it moving", () => {
    const hidden = landAfter(null);
    expect(hidden).toBeLessThanOrEqual(landAfter(16) + 300);
  });
});
