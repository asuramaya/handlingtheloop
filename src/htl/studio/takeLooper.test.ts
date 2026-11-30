import { describe, expect, it } from "vitest";
import { createSongClock, play, seek, tickAt } from "../clock/songClock";
import { TakeLooper } from "./takeLooper";

// 120 BPM, 4/4: a beat is 500 ms, a bar 2000 ms, a 1/16 is 125 ms. The clock starts at t = 0, tick 0.
const CLOCK = play(createSongClock({ bpm: 120 }), 0, 0);

function rig() {
  let now = 0;
  let wake: (() => void) | undefined;
  const voices: { pad: number; ms: number; cancelled: boolean }[] = [];
  const looper = new TakeLooper({
    nowMs: () => now,
    toCtxTime: (ms) => ms / 1000,
    playPad: (pad, ctx) => {
      const v = { pad, ms: Math.round(ctx * 1000), cancelled: false };
      voices.push(v);
      return () => {
        v.cancelled = true;
      };
    },
    author: "me",
    setInterval: (fn) => {
      wake = fn;
      return 1;
    },
    clearInterval: () => {
      wake = undefined;
    },
  });
  looper.setClock(CLOCK);
  return {
    looper,
    at: (ms: number) => {
      // Advance in 25 ms wakes, as the real scheduler does.
      while (now < ms) {
        now = Math.min(ms, now + 25);
        wake?.();
      }
    },
    jump: (ms: number) => {
      now = ms;
    },
    /** Times (ms) of voices actually handed over and not withdrawn. */
    heard: (pad?: number) => voices.filter((v) => !v.cancelled && (pad === undefined || v.pad === pad)).map((v) => v.ms),
  };
}

describe("TakeLooper — record pad hits into a loop on the deck's grid and play them back", () => {
  it("REC lays the loop on the NEXT bar line and waits there (armed)", () => {
    const r = rig();
    r.at(100);
    expect(r.looper.record(1)).toBe(true);
    expect(r.looper.loop).toEqual({ startTick: 3840, loopTicks: 3840 }); // bar 2 (t = 2000 ms)
    expect(r.looper.phase).toBe("armed");
    r.at(2010);
    expect(r.looper.phase).toBe("recording");
  });

  it("a hit is recorded and plays back on every later pass — but NOT again on the pass it was struck", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2250); // an 8th into the loop
    expect(r.looper.strike(3)).toBe("me:0");
    r.at(8500);
    expect(r.heard(3)).toEqual([4250, 6250, 8250]);
  });

  it("★ a hit struck just BEFORE a grid line is quantized forward, and still does not sound twice", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2240); // 10 ms early: Timing Correct moves the RECORDED copy to 2250
    r.looper.strike(5);
    expect(r.looper.events.map((e) => e.tick)).toEqual([480]);
    r.at(4500);
    expect(r.heard(5)).toEqual([4250]); // not 2250 — that one already sounded, at 2240
  });

  it("REC flips to OVERDUB by itself on the first wrap; hits keep layering", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2500);
    r.looper.strike(1);
    r.at(4100);
    expect(r.looper.phase).toBe("overdub");
    r.looper.strike(2); // 4100 → tick 7872 → quantized to 7920 (4125): loop tick 240
    r.at(8500);
    expect(r.heard(1)).toEqual([4500, 6500, 8500].filter((t) => t <= 8500));
    expect(r.heard(2)).toEqual([6125, 8125]);
  });

  it("count-in: a hit just before the loop's downbeat becomes its first event; an earlier one is ignored", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(1500);
    expect(r.looper.strike(7)).toBeNull(); // half a beat early: not in the loop
    r.at(1990);
    expect(r.looper.strike(7)).toBeTruthy(); // 10 ms early: pulled onto the downbeat
    expect(r.looper.events.map((e) => e.tick)).toEqual([0]);
    r.at(6100);
    expect(r.heard(7)).toEqual([4000, 6000]); // not 2000: the strike at 1990 was that one
  });

  it("UNDO withdraws voices already queued inside the lookahead", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2250);
    r.looper.strike(4);
    r.at(3500); // the LANE tier (1 s) has already queued the 4250 voice
    r.looper.undo();
    r.at(6500);
    expect(r.heard(4)).toEqual([]);
  });

  it("a SEEK pushed by the deck re-times queued playback onto the new position", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2250);
    r.looper.strike(6); // abs tick 4320 + k·3840
    r.at(3000); // the 4250 voice is queued
    // The deck jumps forward half a bar at t = 3000.
    r.looper.setClock(seek(CLOCK, 3000, tickAt(CLOCK, 3000) + 1920));
    r.at(3600);
    // Abs tick 8160 is now 480 ticks (250 ms) away: it sounds at 3250, and the stale 4250 is withdrawn.
    expect(r.heard(6)).toEqual([3250]);
  });

  it("punch out keeps playing but records nothing; CLEAR silences everything", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2250);
    r.looper.strike(1);
    r.looper.stopRecording();
    expect(r.looper.phase).toBe("playing");
    r.at(3000);
    expect(r.looper.strike(2)).toBeNull();
    r.at(4400);
    expect(r.heard(1)).toEqual([4250]);
    r.looper.clear();
    r.at(9000);
    expect(r.heard(1)).toEqual([4250]);
    expect(r.looper.phase).toBe("empty");
  });

  it("REC needs a running clock (a stopped deck has no bar to start on)", () => {
    const r = rig();
    r.looper.setClock(null);
    expect(r.looper.record(1)).toBe(false);
    expect(r.looper.phase).toBe("empty");
  });

  it("RETRACT: a hit recorded when planned, then withdrawn before it sounded, leaves the take", () => {
    const r = rig();
    r.at(100);
    r.looper.record(1);
    r.at(2250);
    const kept = r.looper.strike(1);
    const gone = r.looper.strike(2, 100, 2300); // a repeat planned 50 ms ahead…
    expect(r.looper.events).toHaveLength(2);
    r.looper.retract(gone as string); // …and released before it played
    expect(r.looper.events.map((e) => e.id)).toEqual([kept]);
    r.at(4500);
    expect(r.heard(2)).toEqual([]);
    expect(r.heard(1)).toEqual([4250]);
  });
});
