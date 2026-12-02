import { describe, expect, it } from "vitest";
import type { Deck } from "@htl";
import { LoopEngine, type LoopHost } from "./LoopEngine";
import type { Beatgrid } from "../analysis/analyze";
import { quantizedHotCue, quantizedJumpToCue, quantizedTogglePlay } from "../../components/quantizedTransport";

// GRID LOCK AND THE CUES (operator, 2026-12-01: "having grid lock apply to pad plays and cue kind of
// breaks the flow … it makes it hard to perform while also making the chops without having to flip g
// on and off"). A setting, OFF by default: grid lock keeps loops / beat jumps / a synced PLAY, and lets
// CUE and the hot cues go — a mark lands where you are, a pad fires the instant you hit it.

const GRID: Beatgrid = { bpm: 120, firstBeat: 0, interval: 0.5, beatsPerBar: 4 };
function engine(cues: boolean) {
  const s = { pos: 10.2 };
  const host: LoopHost = {
    position: () => s.pos,
    seek: (t) => void (s.pos = t),
    reanchorClock: () => {},
    rebaseClock: () => {},
    rawOffset: () => s.pos,
    postLoop: () => {},
    beatgrid: () => GRID,
    duration: () => 100,
    playing: () => true,
    loaded: () => true,
    quantize: () => true, // grid lock ON
    quantizeCues: () => cues,
    onLoopEdit: () => {},
  };
  return { le: new LoopEngine(host), s };
}

describe("grid lock ON, cues released (the default)", () => {
  it("CUE and a hot cue are set EXACTLY where the playhead is — a chop between beats", () => {
    const { le } = engine(false);
    le.setCue();
    le.hotCue(0);
    expect([le.cuePoint, le.hotCues[0]]).toEqual([10.2, 10.2]);
  });
  it("…while loop IN still snaps to the grid (grid lock keeps the loops)", () => {
    const { le } = engine(false);
    le.loopIn();
    le.loopOut();
    expect(le.loop?.start).toBe(10);
  });
  it("with the setting ON, cue marks snap, as before", () => {
    const { le } = engine(true);
    le.setCue();
    le.hotCue(0);
    expect([le.cuePoint, le.hotCues[0]]).toEqual([10, 10]);
  });
});

describe("the jumps ask for CUE treatment; PLAY does not", () => {
  const fake = () => {
    const asked: ({ cue?: boolean } | undefined)[] = [];
    const d = {
      playing: true,
      hotCues: [42],
      hotLoops: [null],
      cuePoint: 7,
      quantizePending: false,
      position: () => 0,
      quantized: (_t: number, run: (p: number) => void, o?: { cue?: boolean }) => (asked.push(o), run(_t)),
      seek: () => {},
      leaveLoopFor: () => false,
      togglePlay() {
        this.playing = !this.playing;
      },
    };
    return { d, asked };
  };
  it("a hot-cue jump and CUE's jump are cue actions (grid lock lets them go unless the setting holds them)", () => {
    const { d, asked } = fake();
    quantizedHotCue(d as unknown as Deck, "A", 0, () => {});
    quantizedJumpToCue(d as unknown as Deck, "A", () => {});
    expect(asked).toEqual([{ cue: true }, { cue: true }]);
  });
  it("PLAY from a stop stays quantized (grid lock's start in step)", () => {
    const { d, asked } = fake();
    d.playing = false;
    quantizedTogglePlay(d as unknown as Deck, "A", () => {});
    expect(asked).toEqual([undefined]);
  });
});
