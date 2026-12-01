import { describe, expect, it } from "vitest";
import { fingerprint, type KitPad, type Op } from "./arrangement";
import { CAPTURE_GAP_MS, CAPTURE_MAX_BARS, clipFromTake, PLAY_LEAD_MS, Studio } from "./studio";


// Song at 120 BPM: a beat 500 ms, a bar 2000 ms (3840 ticks), a 1/16 125 ms (240 ticks).
const BAR = 3840;
const KICK: KitPad = { source: { videoId: "hardCocktail", start: 30, end: 30.25 }, srcBpm: 120, pitch: 0, gain: 1 };
const SNARE: KitPad = { source: { videoId: "hardCocktail", start: 31, end: 31.25 }, srcBpm: 120, pitch: 12, gain: 0.5 };
const PADS: Record<number, KitPad> = { 9: KICK, 10: SNARE };

type V = { src: string; at: number; rate: number; gain: number; stopped: boolean };

/** One or two boards on a shared clock; edits reach the other board `latency` ms later. */
function rig(n = 1, latency = 40) {
  let now = 1000;
  const wakes: (() => void)[] = [];
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const voices: V[][] = [];
  const boards: Studio[] = [];
  for (let i = 0; i < n; i++) {
    const vs: V[] = [];
    voices.push(vs);
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (buf, at, _o, _d, rate, gain) => {
        const v = { src: (buf as unknown as { src: string }).src, at: Math.round(at * 1000), rate: +rate.toFixed(4), gain: +gain.toFixed(3), stopped: false };
        vs.push(v);
        return () => void (v.stopped = true);
      },
      voiceOf: (src) => ({ duration: src.end - src.start, src: `${src.start}` }) as unknown as AudioBuffer,
      padSource: (pad) => PADS[pad] ?? null,
      author: `b${i}`,
      onOps: (ops) => {
        for (const o of boards) if (o !== s) inflight.push({ at: now + latency, to: o, ops: JSON.parse(JSON.stringify(ops)) });
      },
      setInterval: (fn) => (wakes.push(fn), wakes.length - 1),
      clearInterval: (h) => void (wakes[h as number] = () => {}),
    });
    boards.push(s);
  }
  return {
    boards,
    at: (ms: number) => {
      while (now < ms) {
        now = Math.min(ms, now + 5);
        for (let k = 0; k < inflight.length; ) {
          if (inflight[k].at <= now) {
            const m = inflight.splice(k, 1)[0];
            m.to.apply(m.ops);
          } else k++;
        }
        for (const w of wakes) w();
      }
    },
    heard: (i: number) => voices[i].filter((v) => !v.stopped),
  };
}


describe("CAPTURE: the phrase you just played becomes a clip — no record button (Ableton's Capture MIDI)", () => {
  it("nothing played = nothing to capture", () => {
    const [s] = rig().boards;
    expect(s.captured).toBe(0);
    expect(s.capture()).toBeNull();
    expect(s.lanes).toHaveLength(0);
  });

  it("★ song running: the clip lands exactly where you played it, Timing-Corrected, whole bars", () => {
    const r = rig();
    const [s] = r.boards;
    s.play();
    const t0 = 1000 + PLAY_LEAD_MS; // tick 0
    r.at(t0 + 2 * 2000 + 8); // bar 3, 8 ms late
    s.recordHit(9);
    r.at(t0 + 2 * 2000 + 495); // beat 2, 5 ms early
    s.recordHit(10);
    expect(s.captured).toBe(2);
    const id = s.capture()!;
    const [clip] = s.patterns;
    expect(clip.id).toBe(id);
    expect([clip.startTick, clip.lengthTicks, clip.loopTicks]).toEqual([2 * BAR, BAR, BAR]);
    expect(clip.notes.map((n) => [n.pad, n.tick])).toEqual([[9, 0], [10, 960]]);
    expect(clip.kit).toEqual({ 9: KICK, 10: SNARE });
    expect(s.captured).toBe(0); // consumed: pressing again does not lay it twice
    expect(s.capture()).toBeNull();
  });

  it("★ song stopped, played over a deck: the clip's bars are the DECK's bars, landing at the playhead", () => {
    const r = rig();
    const [s] = r.boards;
    s.seek(3 * BAR); // playhead in bar 4
    // The deck's grid: hits on beat 2 and the "and" of beat 3 of the deck's bar 7 (2 and 7 ticks off the line).
    s.recordHit(9, 1000, { grid: { key: "A", tick: 6 * BAR + 960 + 2 } });
    r.at(1600);
    s.recordHit(10, 1600, { grid: { key: "A", tick: 6 * BAR + 2160 - 7 } });
    s.capture();
    const [clip] = s.patterns;
    expect(clip.startTick).toBe(3 * BAR);
    expect(clip.notes.map((n) => [n.pad, n.tick])).toEqual([[9, 960], [10, 2160]]); // NOT shifted to start at 0
  });

  it("the first capture into an EMPTY song takes the tempo it was played at; later ones do not", () => {
    const r = rig();
    const [s] = r.boards;
    s.recordHit(9, 1000, { grid: { key: "A", tick: 0, bpm: 96.34 } });
    s.capture();
    expect(s.bpm).toBe(96.3);
    s.recordHit(9, 9000, { grid: { key: "B", tick: 0, bpm: 140 } });
    s.capture();
    expect(s.bpm).toBe(96.3);
  });

  it("song stopped, no grid: the first hit is the clip's '1', at the song's tempo", () => {
    const r = rig();
    const [s] = r.boards;
    s.recordHit(9, 1000);
    s.recordHit(10, 1510); // a beat later at 120 BPM, 10 ms late
    s.recordHit(9, 3245); // 2245 ms = 4.49 beats → the nearest 1/16, 4.5 beats
    s.capture();
    const [clip] = s.patterns;
    expect(clip.startTick).toBe(0);
    expect(clip.notes.map((n) => n.tick)).toEqual([0, 960, 4320]);
    expect(clip.lengthTicks).toBe(2 * BAR);
  });

  it("only the LAST phrase: a pause of more than CAPTURE_GAP_MS starts a new one", () => {
    const r = rig();
    const [s] = r.boards;
    s.recordHit(10, 1000);
    s.recordHit(10, 1500);
    s.recordHit(9, 1000 + 1500 + CAPTURE_GAP_MS + 1);
    s.recordHit(9, 1000 + 2000 + CAPTURE_GAP_MS + 1);
    expect(s.captured).toBe(2);
    s.capture();
    expect(s.patterns[0].notes.map((n) => n.pad)).toEqual([9, 9]);
  });

  it("a long phrase keeps its last CAPTURE_MAX_BARS", () => {
    const r = rig();
    const [s] = r.boards;
    for (let b = 0; b < CAPTURE_MAX_BARS + 4; b++) s.recordHit(9, 1000 + b * 2000); // one kick per bar at 120
    s.capture();
    const [clip] = s.patterns;
    expect(clip.notes).toHaveLength(CAPTURE_MAX_BARS);
    expect(clip.lengthTicks).toBe(CAPTURE_MAX_BARS * BAR);
    expect(clip.notes[0].tick).toBe(0);
  });

  it("a withdrawn note-repeat hit is not captured; an unrecordable pad is not heard at all", () => {
    const r = rig();
    const [s] = r.boards;
    s.recordHit(9, 1000);
    const h = s.recordHit(10, 1250)!;
    s.unrecordHit(h);
    expect(s.recordHit(3, 1300)).toBeNull(); // a pad with no kit sound (a global pad, today)
    s.capture();
    expect(s.patterns[0].notes.map((n) => n.pad)).toEqual([9]);
  });

  it("lands on the ARMED track; with none armed it makes a track; a drop picks both track and bar", () => {
    const r = rig();
    const [s] = r.boards;
    s.recordHit(9, 1000);
    s.capture();
    expect(s.lanes).toHaveLength(1); // made one
    const drums = s.addLane("drums");
    s.arm(drums);
    s.recordHit(9, 9000);
    s.capture();
    expect(s.patterns.filter((p) => p.lane === drums)).toHaveLength(1);
    const other = s.addLane("other");
    s.recordHit(9, 20000);
    const id = s.capture({ lane: other, startTick: 5 * BAR })!;
    const p = s.patterns.find((x) => x.id === id)!;
    expect([p.lane, p.startTick]).toEqual([other, 5 * BAR]);
  });

  it("capturing does not disturb an armed recording in progress (the take keeps its hits too)", () => {
    const r = rig();
    const [s] = r.boards;
    s.arm(s.addLane("drums"));
    s.record();
    r.at(1000 + PLAY_LEAD_MS + 5);
    s.recordHit(9);
    s.capture();
    s.stop();
    expect(s.patterns).toHaveLength(2); // the capture and the take
  });

  it("★ multiplayer: a captured clip reaches the other board, which plays it on time; B's capture is its own", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    a.recordHit(9, 1000);
    a.recordHit(10, 1500);
    a.capture();
    r.at(2000);
    expect(fingerprint(b.doc)).toBe(fingerprint(a.doc));
    expect(b.captured).toBe(0); // what A played is not B's to capture
    a.seek(0);
    a.play();
    r.at(2000 + PLAY_LEAD_MS + 600);
    expect(r.heard(1).map((v) => v.at - (2000 + PLAY_LEAD_MS))).toEqual([0, 500]);
  });
});

describe("a deck's take loop, dragged into the song", () => {
  it("clipFromTake: loop length, the events, each pad's sound now; unrecordable pads and stray ticks left out", () => {
    const spec = clipFromTake(
      2 * BAR,
      [
        { pad: 10, tick: 960, velocity: 90 },
        { pad: 9, tick: 0, velocity: 100 },
        { pad: 3, tick: 480, velocity: 100 }, // no sound for it
        { pad: 9, tick: 2 * BAR, velocity: 100 }, // outside the loop
      ],
      (p) => PADS[p] ?? null,
      "Deck A loop",
    )!;
    expect([spec.lengthTicks, spec.loopTicks, spec.name]).toEqual([2 * BAR, 2 * BAR, "Deck A loop"]);
    expect(spec.notes).toEqual([
      { pad: 9, tick: 0, velocity: 100 },
      { pad: 10, tick: 960, velocity: 90 },
    ]);
    expect(spec.kit).toEqual({ 9: KICK, 10: SNARE });
    expect(clipFromTake(BAR, [{ pad: 3, tick: 0, velocity: 100 }], () => null)).toBeNull();
  });

  it("placeClip at the playhead's bar on the armed track, and it crosses the room", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    const lane = a.addLane("loops");
    a.arm(lane);
    a.seek(BAR + 100); // inside bar 2
    a.placeClip(clipFromTake(BAR, [{ pad: 9, tick: 0, velocity: 100 }], (p) => PADS[p] ?? null)!);
    r.at(1500);
    expect(b.patterns.map((p) => [p.lane, p.startTick])).toEqual([[lane, BAR]]);
  });
});
