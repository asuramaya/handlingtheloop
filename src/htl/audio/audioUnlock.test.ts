import { describe, expect, it, vi } from "vitest";
import { AudioUnlockGate, gateNeed, GESTURE_EVENTS, type GateEnv, type UnlockTarget } from "./audioUnlock";

// The unlock gate stays armed for exactly as long as the engine cannot make sound. Each case below is
// a way a refreshed phone used to end up silent with the gesture listener already gone.

class FakeEnv implements GateEnv {
  listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  get armed() {
    return GESTURE_EVENTS.every((e) => (this.listeners.get(e)?.size ?? 0) === 1);
  }
  get count() {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
  tap() {
    for (const fn of [...(this.listeners.get("pointerdown") ?? [])]) fn();
  }
}

const target = (init: { ctxState: string; playbackReady: boolean }) => {
  const t = {
    ...init,
    unlock: vi.fn(),
    ensureWorklets: vi.fn(async () => {}),
    onGesture: vi.fn(),
  };
  return t as typeof t & UnlockTarget;
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("gateNeed", () => {
  it("names what is missing", () => {
    expect(gateNeed("suspended", true)).toBe("gesture");
    expect(gateNeed("interrupted", true)).toBe("gesture");
    expect(gateNeed("running", false)).toBe("engine");
    expect(gateNeed("running", true)).toBe("none");
    expect(gateNeed("closed", false)).toBe("none");
  });
});

describe("AudioUnlockGate", () => {
  it("arms on a suspended context and a tap unlocks + retries the worklets", async () => {
    const env = new FakeEnv();
    const t = target({ ctxState: "suspended", playbackReady: false });
    const g = new AudioUnlockGate(t, env, () => {});
    g.evaluate("mount");
    expect(env.armed).toBe(true);
    env.tap();
    expect(t.unlock).toHaveBeenCalledTimes(1);
    expect(t.ensureWorklets).toHaveBeenCalledTimes(1);
    expect(t.onGesture).toHaveBeenCalledTimes(1);
  });

  it("★ a RUNNING context with the playback node missing stays armed (the old detach-on-running bug)", async () => {
    const env = new FakeEnv();
    const t = target({ ctxState: "suspended", playbackReady: false });
    const g = new AudioUnlockGate(t, env, () => {});
    g.evaluate("mount");
    t.ctxState = "running"; // the resume landed…
    env.tap(); // …but the stretch node did not attach on this pass
    await flush();
    expect(env.armed).toBe(true);
    t.playbackReady = true; // the next pass attaches it
    env.tap();
    await flush();
    expect(env.armed).toBe(false);
    expect(env.count).toBe(0);
  });

  it("★ re-arms when a running context drops out (iOS 'interrupted', bfcache) — the old gate never did", () => {
    const env = new FakeEnv();
    const t = target({ ctxState: "running", playbackReady: true });
    const g = new AudioUnlockGate(t, env, () => {});
    g.evaluate("mount");
    expect(env.armed).toBe(false);
    t.ctxState = "interrupted";
    g.evaluate("ctx-state");
    expect(env.armed).toBe(true);
    env.tap();
    expect(t.unlock).toHaveBeenCalled();
  });

  it("★ arms even when the context was already running at mount, if the engine is not ready", () => {
    const env = new FakeEnv();
    const g = new AudioUnlockGate(target({ ctxState: "running", playbackReady: false }), env, () => {});
    expect(g.evaluate("mount")).toBe("engine");
    expect(env.armed).toBe(true);
  });

  it("never stacks listeners and logs only transitions", () => {
    const env = new FakeEnv();
    const log = vi.fn();
    const t = target({ ctxState: "suspended", playbackReady: false });
    const g = new AudioUnlockGate(t, env, log);
    g.evaluate("a");
    g.evaluate("b");
    g.evaluate("c");
    expect(env.count).toBe(GESTURE_EVENTS.length);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("audio.gate", expect.objectContaining({ need: "gesture", why: "a" }));
  });

  it("dispose removes everything and ignores later signals", () => {
    const env = new FakeEnv();
    const g = new AudioUnlockGate(target({ ctxState: "suspended", playbackReady: false }), env, () => {});
    g.evaluate("mount");
    g.dispose();
    expect(env.count).toBe(0);
    g.evaluate("late");
    expect(env.count).toBe(0);
  });
});
