import { describe, expect, it } from "vitest";
import { type CaptureCheckpoint, RESUME_WINDOW_MS, decideRecovery } from "./captureRecovery";
import { SetCapture } from "./setCapture";
import type { ClientMsg } from "./protocol";

const cp = (over: Partial<CaptureCheckpoint> = {}): CaptureCheckpoint => ({
  engineVersion: 1,
  duration: 13_000,
  log: [],
  tracklist: [],
  coverVideo: null,
  owner: "me",
  savedAt: 1_000_000,
  ended: false,
  ...over,
});
const at = { now: 1_000_000 + 8_000 };

describe("decideRecovery — what happens to a recording the tab left behind", () => {
  it("continues it when this device is hosting the same live broadcast again", () => {
    expect(decideRecovery({ cp: cp(), me: "me", ...at, liveHost: true, graceOver: false })).toBe("resume");
  });
  it("waits while it is too early to tell, then saves it on its own", () => {
    expect(decideRecovery({ cp: cp(), me: "me", ...at, liveHost: false, graceOver: false })).toBe("wait");
    expect(decideRecovery({ cp: cp(), me: "me", ...at, liveHost: false, graceOver: true })).toBe("upload");
  });
  it("saves a finished set whose save never landed, even when live again", () => {
    expect(decideRecovery({ cp: cp({ ended: true }), me: "me", ...at, liveHost: true, graceOver: false })).toBe("upload");
  });
  it("does not stitch a broadcast from long ago onto a new one", () => {
    expect(decideRecovery({ cp: cp(), me: "me", now: 1_000_000 + RESUME_WINDOW_MS + 1, liveHost: true, graceOver: false })).toBe("upload");
  });
  it("never touches another account's recording, or none", () => {
    expect(decideRecovery({ cp: cp({ owner: "them" }), me: "me", ...at, liveHost: true, graceOver: true })).toBe("ignore");
    expect(decideRecovery({ cp: cp(), me: null, ...at, liveHost: true, graceOver: true })).toBe("ignore");
    expect(decideRecovery({ cp: null, me: "me", ...at, liveHost: true, graceOver: true })).toBe("ignore");
  });
});

describe("SetCapture checkpoint + adopt — a reload keeps one set", () => {
  const intent = (n: number) => ({ t: "intent", intent: { kind: "crossfade", value: n } }) as unknown as ClientMsg;
  it("puts the earlier half first and moves the new half after it plus the time away", () => {
    let now = 0;
    const first = new SetCapture(() => now);
    first.start();
    now = 1000;
    first.record(intent(1));
    first.mark({ videoId: "aaaaaaaaaaa" });
    now = 13_000;
    const saved = first.checkpoint()!;
    expect(saved.duration).toBe(13_000);

    // the reload: a new page, a new capture, 8 s later
    let now2 = 50;
    const second = new SetCapture(() => now2);
    second.start();
    now2 = 2050;
    second.record(intent(2));
    second.adopt(saved, 8000);
    now2 = 3050;
    second.record(intent(3));
    const set = second.stop()!;
    expect(set.log.map((e) => [e.t, (e.m as unknown as { intent: { value: number } }).intent.value])).toEqual([
      [1000, 1],
      [13_000 + 8000 + 2000, 2],
      [13_000 + 8000 + 3000, 3],
    ]);
    expect(set.duration).toBe(13_000 + 8000 + 3000);
    expect(set.tracklist[0].videoId).toBe("aaaaaaaaaaa");
    expect(set.coverVideo).toBe("aaaaaaaaaaa");
  });
  it("checkpoint is a copy: capture goes on without changing what was stored", () => {
    let now = 0;
    const c = new SetCapture(() => now);
    c.start();
    c.record(intent(1));
    const cp1 = c.checkpoint()!;
    now = 10;
    c.record(intent(2));
    expect(cp1.log).toHaveLength(1);
  });
});
