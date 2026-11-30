import { describe, expect, it } from "vitest";
import { PPQ } from "../clock/songClock";
import { nearestLine, quantizeTick, TC_DEFAULT } from "../clock/timingCorrect";
import { createTake, erase, hit, overdub, rec, sorted, stopRecording, toLoopTick, undoTake, wrap } from "./take";

const BAR = 4 * PPQ;

describe("Timing Correct — moves the recorded note toward the grid", () => {
  it("hard quantize (strength 100, window 100) snaps to the nearest 16th", () => {
    expect(quantizeTick(250)).toBe(240);
    expect(quantizeTick(355)).toBe(240);
    expect(quantizeTick(365)).toBe(480);
  });
  it("strength keeps feel: 50% moves half way", () => {
    expect(quantizeTick(300, { ...TC_DEFAULT, strength: 50 })).toBe(270);
  });
  it("window leaves events far from the grid exactly where they were played", () => {
    const tc = { ...TC_DEFAULT, window: 25 }; // reach = 25% of half a 16th = 30 ticks
    expect(quantizeTick(260, tc)).toBe(240); // 20 ticks off: moved
    expect(quantizeTick(300, tc)).toBe(300); // 60 ticks off: left alone
  });
  it("swing moves the off-beat line: at 75% the second 16th of each pair sits at 360", () => {
    expect(nearestLine(350, "1/16", 75)).toBe(360);
    expect(quantizeTick(350, { ...TC_DEFAULT, swing: 75 })).toBe(360);
    expect(quantizeTick(250, { ...TC_DEFAULT, swing: 75 })).toBe(360); // 250 is nearer 360 than 0
  });
  it("window 100% quantizes EVERY event, even in the widened gap swing creates", () => {
    // At 75% swing the 16th lines are 0, 360, 480: the 0-360 gap is 1.5 divisions wide. An event at
    // 190 is 170 ticks from 360 — beyond half a division (120) — and must still be quantized.
    expect(quantizeTick(190, { ...TC_DEFAULT, swing: 75 })).toBe(360);
    expect(quantizeTick(170, { ...TC_DEFAULT, swing: 75 })).toBe(0);
    for (let t = 0; t < 4 * PPQ; t += 7) {
      const q = quantizeTick(t, { ...TC_DEFAULT, swing: 75 });
      expect(q).toBe(nearestLine(t, "1/16", 75));
    }
  });

  it("triplet divisions quantize to the triplet grid", () => {
    expect(quantizeTick(170, { ...TC_DEFAULT, division: "1/16T" })).toBe(160);
  });
  it("shift is applied after quantizing", () => {
    expect(quantizeTick(250, { ...TC_DEFAULT, shiftTicks: 10 })).toBe(250);
  });
});

describe("Takes — the MPC recording model", () => {
  it("REC clears the loop and records; on the first wrap it flips to OVERDUB by itself", () => {
    let s = createTake(2 * BAR);
    s = hit(overdub(s), "me", 1, 0); // something already in the loop
    s = rec(s);
    expect(s.events).toEqual([]); // REC cleared it
    s = hit(s, "me", 3, 250);
    expect(s.phase).toBe("recording");
    s = wrap(s);
    expect(s.phase).toBe("overdub"); // ★ one button: REC became OVERDUB at the wrap
    s = hit(s, "me", 4, 500);
    expect(sorted(s).map((e) => [e.pad, e.tick])).toEqual([[3, 240], [4, 480]]); // layered, nothing erased
  });

  it("nothing is recorded while idle — playing pads without arming changes no take", () => {
    const s = createTake(BAR);
    expect(hit(s, "me", 1, 0)).toBe(s);
  });

  it("the hit is quantized into the loop: a hit that rounds onto the loop end becomes tick 0", () => {
    let s = rec(createTake(BAR));
    s = hit(s, "me", 1, BAR - 10); // 10 ticks before the end, quantizes to BAR == next pass's 0
    expect(s.events[0].tick).toBe(0);
  });

  it("ERASE removes only that pad's events in the span the playhead crossed, wrapping at the loop end", () => {
    let s = rec(createTake(BAR));
    for (const t of [0, 240, 480, 3600]) s = hit(s, "me", 1, t);
    s = hit(s, "me", 2, 240);
    s = erase(s, 1, 200, 500); // pad 1 at 240 and 480 go
    expect(sorted(s).map((e) => [e.pad, e.tick])).toEqual([[1, 0], [2, 240], [1, 3600]]);
    s = erase(s, 1, 3500, 100); // a span that wraps the loop end: 3600 and 0 go
    expect(sorted(s).map((e) => [e.pad, e.tick])).toEqual([[2, 240]]);
  });

  it("UNDO during recording removes the whole current take and nothing earlier", () => {
    let s = rec(createTake(BAR));
    s = hit(s, "me", 1, 0);
    s = overdub(stopRecording(s));
    s = hit(s, "me", 2, 480);
    s = hit(s, "me", 3, 960);
    s = undoTake(s);
    expect(sorted(s).map((e) => e.pad)).toEqual([1]);
  });

  it("ids are per-author and stable, so two devices recording into one loop never collide", () => {
    let s = rec(createTake(BAR));
    s = hit(s, "devA", 1, 0);
    s = hit(s, "devB", 1, 0);
    expect(s.events.map((e) => e.id)).toEqual(["devA:0", "devB:1"]);
    // the same inputs replayed give the same take
    let r = rec(createTake(BAR));
    r = hit(r, "devA", 1, 0);
    r = hit(r, "devB", 1, 0);
    expect(r.events).toEqual(s.events);
  });

  it("toLoopTick folds the song clock into the loop, including before the loop start", () => {
    expect(toLoopTick(BAR * 5 + 100, BAR * 4, BAR)).toBe(100);
    expect(toLoopTick(BAR * 4 - 100, BAR * 4, BAR)).toBe(BAR - 100);
  });
});
