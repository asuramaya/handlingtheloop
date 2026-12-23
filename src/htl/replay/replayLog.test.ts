import { describe, expect, it } from "vitest";
import type { ClientMsg } from "@htl/room";
import type { RecordedEntry } from "./useSetReplay";
import { collapseForSeek, dropEmptyBlinks, seekRebuild, stampTickTracks, tickCarriedTo, trackChange, tracksAt } from "./replayLog";

const state = (A: string | null, B: string | null) =>
  ({ t: "state", snapshot: { decks: { A: { videoId: A }, B: { videoId: B } } } }) as unknown as ClientMsg;
const tick = (stamp?: { A?: string | null; B?: string | null }) =>
  ({
    t: "tick",
    decks: {
      A: { pos: 1, playing: true, ...(stamp && "A" in stamp ? { vid: stamp.A } : {}) },
      B: { pos: 2, playing: false, ...(stamp && "B" in stamp ? { vid: stamp.B } : {}) },
    },
  }) as unknown as ClientMsg;
const load = (deck: "A" | "B", videoId: string) => ({ t: "intent", intent: { kind: "load", deck, videoId, name: "" } }) as unknown as ClientMsg;
const vids = (m: ClientMsg) => {
  const d = (m as unknown as { decks: Record<string, { vid?: string | null }> }).decks;
  return [d.A.vid, d.B.vid];
};

describe("stampTickTracks — legacy ticks get the track each deck holds", () => {
  it("stamps from the snapshot, then follows load intents, deck by deck", () => {
    const out = stampTickTracks([
      { t: 0, m: state("aaaaaaaaaaa", null) },
      { t: 1, m: tick() },
      { t: 2, m: load("B", "bbbbbbbbbbb") },
      { t: 3, m: tick() },
      { t: 4, m: load("A", "ccccccccccc") },
      { t: 5, m: tick() },
    ]);
    expect(vids(out[1].m)).toEqual(["aaaaaaaaaaa", null]); // an empty deck is stamped EMPTY, so it goes quiet
    expect(vids(out[3].m)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
    expect(vids(out[5].m)).toEqual(["ccccccccccc", "bbbbbbbbbbb"]);
  });

  it("a later snapshot re-bases both decks", () => {
    const out = stampTickTracks([
      { t: 0, m: state("aaaaaaaaaaa", "bbbbbbbbbbb") },
      { t: 1, m: state("ddddddddddd", null) },
      { t: 2, m: tick() },
    ]);
    expect(vids(out[2].m)).toEqual(["ddddddddddd", null]);
  });

  it("leaves a tick that already names its track alone, and does not mutate the input", () => {
    const own = tick({ A: "zzzzzzzzzzz", B: null });
    const input = [{ t: 0, m: state("aaaaaaaaaaa", "bbbbbbbbbbb") }, { t: 1, m: own }, { t: 2, m: tick() }];
    const out = stampTickTracks(input);
    expect(out[1].m).toBe(own);
    expect(vids(out[1].m)).toEqual(["zzzzzzzzzzz", null]);
    expect(vids(input[2].m)).toEqual([undefined, undefined]);
  });
});

describe("dropEmptyBlinks — a host's reload is not an eject", () => {
  const at = (t: number, A: string | null) => ({ t, m: tick({ A, B: null }) });
  const as = (log: ReturnType<typeof at>[]) => dropEmptyBlinks(log).map((e) => (e.m as { decks: { A?: { vid?: string | null } } }).decks.A?.vid);
  it("a short empty run between two held ticks is left out", () => {
    expect(as([at(0, "a"), at(1000, null), at(2000, null), at(3000, "a")])).toEqual(["a", undefined, undefined, "a"]);
  });
  it("a long one, one that never ends, and an empty start are real", () => {
    expect(as([at(0, "a"), at(1000, null), at(9000, "a")])).toEqual(["a", null, "a"]);
    expect(as([at(0, "a"), at(1000, null)])).toEqual(["a", null]);
    expect(as([at(0, null), at(1000, "a")])).toEqual([null, "a"]);
  });
});

describe("collapseForSeek — absolute values keep only their last setting", () => {
  const xf = (value: number) => ({ t: "intent", intent: { kind: "crossfade", value } }) as unknown as ClientMsg;
  const fader = (deck: "A" | "B", value: number) => ({ t: "intent", intent: { kind: "control", deck, param: "level", value } }) as unknown as ClientMsg;
  const fx = (slot: number, value: number) => ({ t: "intent", intent: { kind: "fxParam", deck: "A", slot, param: "mix", value } }) as unknown as ClientMsg;
  const jog = (delta: number) => ({ t: "intent", intent: { kind: "jog", deck: "A", phase: "move", delta } }) as unknown as ClientMsg;
  const play = { t: "intent", intent: { kind: "transport", deck: "A", action: "play" } } as unknown as ClientMsg;

  it("drops every superseded fader / crossfade / fx value, keeps the last in its place", () => {
    const msgs = [xf(0), fader("A", 0.2), fx(0, 0.1), play, xf(0.5), fader("A", 0.9), fader("B", 0.4), fx(1, 0.3), fx(0, 0.8), xf(1)];
    expect(collapseForSeek(msgs)).toEqual([play, fader("A", 0.9), fader("B", 0.4), fx(1, 0.3), fx(0, 0.8), xf(1)]);
  });

  it("keeps every relative or one-off intent (jog deltas, transport) in order", () => {
    const msgs = [jog(0.1), xf(0), jog(-0.2), play, jog(0.3)];
    expect(collapseForSeek(msgs)).toEqual(msgs); // nothing here is superseded
  });
});

describe("seekRebuild — an older set's loop presses land where the playhead was", () => {
  const tk = (A: number, playing: boolean) => ({ t: "tick", decks: { A: { pos: A, playing }, B: { pos: 0, playing: false } } }) as unknown as ClientMsg;
  const loopAt = (action: "in" | "out") => ({ t: "intent", intent: { kind: "loop", deck: "A", action } }) as unknown as ClientMsg;
  const seekOf = (m: ClientMsg) => (m as unknown as { intent: { kind: string; position?: number } }).intent;

  it("moves the paused deck to the playhead before each legacy loop in / out", () => {
    const out = seekRebuild([
      { t: 0, m: state("aaaaaaaaaaa", null) },
      { t: 1000, m: tk(76, true) },
      { t: 1500, m: loopAt("in") }, // 0.5 s after a playing tick at 76 → 76.5
      { t: 2000, m: tk(77, true) },
      { t: 30000, m: loopAt("out") }, // 28 s after 77 → 105
    ]);
    expect(out.map((m) => seekOf(m).kind)).toEqual(["transport", "loop", "transport", "loop"]);
    expect(seekOf(out[0]).position).toBeCloseTo(76.5);
    expect(seekOf(out[2]).position).toBeCloseTo(105);
  });

  it("follows recorded seeks and pauses between ticks", () => {
    const out = seekRebuild([
      { t: 0, m: tk(10, true) },
      { t: 500, m: { t: "intent", intent: { kind: "transport", deck: "A", action: "seek", position: 50 } } as unknown as ClientMsg },
      { t: 1500, m: { t: "intent", intent: { kind: "transport", deck: "A", action: "pause" } } as unknown as ClientMsg },
      { t: 9000, m: loopAt("in") }, // paused at 51 since 1.5 s
    ]);
    expect(seekOf(out[2]).position).toBeCloseTo(51);
  });

  it("leaves a loop intent that carries its result alone (no extra seek)", () => {
    const modern = { t: "intent", intent: { kind: "loop", deck: "A", action: "in", state: { loop: null, inPoint: 12 }, position: 12 } } as unknown as ClientMsg;
    expect(seekRebuild([{ t: 0, m: tk(10, true) }, { t: 100, m: modern }])).toEqual([modern]);
  });
});

describe("tracksAt — the tracks a set has on its decks at a point (what a replay waits for)", () => {
  const log = [
    { t: 0, m: state("aaaaaaaaaaa", null) },
    { t: 1, m: load("B", "bbbbbbbbbbb") },
    { t: 2, m: state("ccccccccccc", "bbbbbbbbbbb") },
    { t: 3, m: load("A", "ddddddddddd") },
  ];
  it("follows snapshots and loads, up to (not including) the end index", () => {
    expect(tracksAt(log, 0)).toEqual({ A: null, B: null });
    expect(tracksAt(log, 1)).toEqual({ A: "aaaaaaaaaaa", B: null });
    expect(tracksAt(log, 2)).toEqual({ A: "aaaaaaaaaaa", B: "bbbbbbbbbbb" });
    expect(tracksAt(log, 4)).toEqual({ A: "ddddddddddd", B: "bbbbbbbbbbb" });
  });
  it("is what trackChange reaches entry by entry", () => {
    const v = { A: null, B: null } as { A: string | null; B: string | null };
    for (const e of log) trackChange(v, e.m);
    expect(v).toEqual(tracksAt(log, log.length));
  });
});

describe("tickCarriedTo: a seek lands where the set was, not where its last tick was", () => {
  const tick = { t: 1000, m: { t: "tick", decks: { A: { pos: 10, playing: true, rate: 1.1 }, B: { pos: 5, playing: false } } } } as unknown as RecordedEntry;
  const pos = (m: unknown) => { const d = (m as { decks: Record<string, { pos: number }> }).decks; return [d.A.pos, d.B.pos]; };
  it("carries a playing deck at its rate and leaves a paused one", () => {
    const [a, b] = pos(tickCarriedTo([tick], 0, 1800));
    expect(a).toBeCloseTo(10.88);
    expect(b).toBe(5);
  });
  it("leaves a deck something moved in between", () => {
    const seek = { t: 1500, m: { t: "intent", intent: { kind: "transport", deck: "A", action: "seek", position: 60 } } } as unknown as RecordedEntry;
    expect(pos(tickCarriedTo([tick, seek], 0, 1800))[0]).toBe(10);
  });
});
