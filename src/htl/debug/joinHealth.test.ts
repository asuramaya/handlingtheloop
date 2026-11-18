import { beforeEach, describe, expect, it } from "vitest";
import { JOIN_WINDOW_MS, SESSION_CAP, assessJoin, joinSignature, resetJoinHealth, watchJoin, type JoinState } from "./joinHealth";
import type { AutoReportInput } from "./report";

const state = (over: Partial<JoinState> = {}): JoinState => ({
  snapshot: { decks: { A: { videoId: "vidAAAAAAAA", playing: true }, B: { videoId: null, playing: false } } },
  local: { A: { loaded: "vidAAAAAAAA", playing: true }, B: { loaded: null, playing: false } },
  ticksSinceJoin: true,
  audible: true,
  facts: { role: "listener" },
  ...over,
});

describe("assessJoin", () => {
  it("passes a converged join", () => {
    expect(assessJoin(state(), [], 30_000)).toEqual([]);
  });

  it("flags no snapshot at all", () => {
    expect(assessJoin(state({ snapshot: null }), [], 30_000)).toEqual([{ code: "no-snapshot" }]);
  });

  it("flags the wrong track, a stopped deck and missing ticks", () => {
    expect(assessJoin(state({ local: { A: { loaded: "vidOTHER000", playing: true }, B: { loaded: null, playing: false } } }), [], 0)).toEqual([
      { code: "not-loaded", deck: "A" },
    ]);
    expect(assessJoin(state({ local: { A: { loaded: "vidAAAAAAAA", playing: false }, B: { loaded: null, playing: false } } }), [], 0)).toEqual([
      { code: "not-playing", deck: "A" },
    ]);
    expect(assessJoin(state({ ticksSinceJoin: false }), [], 0)).toEqual([{ code: "no-ticks" }]);
  });

  it("does not fault a muted passenger for not decoding (deferred by design)", () => {
    expect(assessJoin(state({ audible: false, local: { A: { loaded: null, playing: false }, B: { loaded: null, playing: false } } }), [], 0)).toEqual([]);
  });

  it("is healthy in a paused room whatever is loaded", () => {
    const paused = { decks: { A: { videoId: "vidAAAAAAAA", playing: false }, B: { videoId: null, playing: false } } };
    expect(assessJoin(state({ snapshot: paused, ticksSinceJoin: false, local: { A: { loaded: null, playing: false }, B: { loaded: null, playing: false } } }), [], 0)).toEqual([]);
  });

  it("calls a follower that keeps seeking in the last 10 s drifting", () => {
    const ring = [15_000, 17_000, 19_000].map((t) => ({ t, ch: "room.follow.seek", deck: "A", errMs: 900 }));
    expect(assessJoin(state(), ring, 20_000)).toEqual([{ code: "drifting" }]);
    expect(assessJoin(state(), ring, 40_000)).toEqual([]); // old seeks are the catch-up, not drift
  });
});

describe("joinSignature", () => {
  it("folds decks and orders codes", () => {
    expect(joinSignature([{ code: "not-playing", deck: "B" }, { code: "no-ticks" }, { code: "not-playing", deck: "A" }])).toBe("join:no-ticks+not-playing");
  });
});

describe("watchJoin", () => {
  beforeEach(() => resetJoinHealth());
  const harness = (s: JoinState) => {
    const sent: AutoReportInput[] = [];
    let fire: (() => void) | null = null;
    let delay = 0;
    const w = watchJoin({
      read: () => s,
      ring: () => [{ t: 1, ch: "room.snapshot", applied: false, why: "stale" }],
      send: (r) => sent.push(r),
      now: () => 20_000,
      setTimer: (fn, ms) => ((fire = fn), (delay = ms), 1),
      clearTimer: () => (fire = null),
    });
    return { sent, w, fire: () => fire?.(), delay: () => delay };
  };

  it("checks once at the window and sends one report only when the join did not converge", () => {
    const ok = harness(state());
    expect(ok.delay()).toBe(JOIN_WINDOW_MS);
    ok.fire();
    expect(ok.sent).toEqual([]);
    const bad = harness(state({ snapshot: null }));
    bad.fire();
    expect(bad.sent).toHaveLength(1);
    expect(bad.sent[0]).toMatchObject({ kind: "join-health", signature: "join:no-snapshot" });
    expect(bad.sent[0].sections[0].rows[0]).toEqual(["problems", "no-snapshot"]);
    expect(bad.sent[0].events).toHaveLength(1);
  });

  it("is disarmed by leaving before the window", () => {
    const h = harness(state({ snapshot: null }));
    h.w.stop();
    h.fire();
    expect(h.sent).toEqual([]);
  });

  it("caps a session's reports (reconnect blips re-join)", () => {
    let n = 0;
    for (let i = 0; i < SESSION_CAP + 2; i++) {
      const h = harness(state({ snapshot: null }));
      h.fire();
      n += h.sent.length;
    }
    expect(n).toBe(SESSION_CAP);
  });
});
