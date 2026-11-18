import { describe, expect, it, vi } from "vitest";
import { isDuplicateRegistration, ModuleLoader } from "./workletLoad";

// addModule() must not be able to wedge the engine. One call that never settles used to hang the
// shared ensureWorklets() promise, and with it every retry (the unlock tap joined the same dead
// promise), leaving a deck whose playback node never existed: silent, with nothing said.

const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
// A controllable clock: sleep() resolves only when we say the deadline passed.
const clock = () => {
  const waits: Array<() => void> = [];
  return { sleep: () => new Promise<void>((r) => waits.push(r)), fire: () => waits.splice(0).forEach((r) => r()) };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("ModuleLoader", () => {
  it("registers once; a second load is free", async () => {
    const add = vi.fn(async () => {});
    const c = clock();
    const m = new ModuleLoader(add, () => {}, () => {}, 5000, c.sleep);
    expect(await m.load("stretch", "src")).toBe(true);
    expect(await m.load("stretch", "src")).toBe(true);
    expect(add).toHaveBeenCalledTimes(1);
    expect(m.has("stretch")).toBe(true);
  });

  it("a failure returns false, is logged, and the next pass tries again", async () => {
    const log = vi.fn();
    let n = 0;
    const add = vi.fn(async () => {
      if (n++ === 0) throw new Error("AbortError: Unable to load a worklet's module.");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = new ModuleLoader(add, log, () => {}, 5000, clock().sleep);
    expect(await m.load("stretch", "src")).toBe(false);
    expect(log).toHaveBeenCalledWith("worklet-fail", expect.objectContaining({ name: "stretch" }));
    expect(await m.load("stretch", "src")).toBe(true);
    expect(add).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("a module that never answers releases its caller at the deadline instead of hanging it", async () => {
    const d = deferred();
    const log = vi.fn();
    const c = clock();
    const m = new ModuleLoader(() => d.promise, log, () => {}, 5000, c.sleep);
    const p = m.load("stretch", "src");
    await tick();
    c.fire(); // the deadline passes with addModule still pending
    expect(await p).toBe(false);
    expect(log).toHaveBeenCalledWith("worklet-slow", { name: "stretch", ms: 5000 });
    expect(m.has("stretch")).toBe(false);
  });

  it("…and when it lands late, the module counts and onLate fires (so nodes attach then)", async () => {
    const d = deferred();
    const onLate = vi.fn();
    const log = vi.fn();
    const c = clock();
    const m = new ModuleLoader(() => d.promise, log, onLate, 5000, c.sleep);
    const p1 = m.load("stretch", "src");
    await tick();
    c.fire();
    expect(await p1).toBe(false);
    d.resolve();
    await tick();
    expect(m.has("stretch")).toBe(true);
    expect(onLate).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("worklet-late", { name: "stretch" });
  });

  it("★ the pass after a stall asks AGAIN instead of joining the dead call (restorelab 'hang')", async () => {
    // Before a gesture addModule() never settles; after it, a fresh call registers at once. Joining the
    // stalled promise (the first version of this loader) left the decks without a playback node forever.
    const hung = deferred();
    let gestured = false;
    const add = vi.fn(() => (gestured ? Promise.resolve() : hung.promise));
    const c = clock();
    const m = new ModuleLoader(add, () => {}, () => {}, 5000, c.sleep);
    const p1 = m.load("stretch", "src");
    await tick();
    c.fire();
    expect(await p1).toBe(false);
    gestured = true;
    expect(await m.load("stretch", "src")).toBe(true);
    expect(add).toHaveBeenCalledTimes(2);
    // the stalled call landing afterwards (a duplicate registration) changes nothing
    hung.reject(Object.assign(new Error("a processor with name 'stretch' is already registered"), { name: "NotSupportedError" }));
    await tick();
    expect(m.has("stretch")).toBe(true);
  });

  it("a duplicate registerProcessor() means the processor IS there — counted as loaded", async () => {
    const dup = Object.assign(new Error("AudioWorkletGlobalScope: a processor with name 'stretch' is already registered"), { name: "NotSupportedError" });
    expect(isDuplicateRegistration(dup)).toBe(true);
    expect(isDuplicateRegistration(new Error("other"))).toBe(false);
    const m = new ModuleLoader(async () => Promise.reject(dup), () => {}, () => {}, 5000, clock().sleep);
    expect(await m.load("stretch", "src")).toBe(true);
    expect(m.hasAll(["stretch"])).toBe(true);
  });
});
