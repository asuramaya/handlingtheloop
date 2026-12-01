import { describe, expect, it } from "vitest";
import { fingerprint, type KitPad, type Op } from "./arrangement";
import { renderSong, type RenderContext } from "./render";
import { PLAY_LEAD_MS, Studio } from "./studio";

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

describe("recording a pad performance into an ARMED track (Ableton's arm + record)", () => {
  it("nothing armed = nothing recorded (arm a track first)", () => {
    const r = rig();
    const [s] = r.boards;
    s.addLane("drums");
    expect(s.record()).toBe(false);
    expect(s.recording).toBe(false);
  });

  it("★ arm → record → play pads → stop: ONE pad clip on that track, bar-aligned, whole bars, notes on the grid", () => {
    const r = rig();
    const [s] = r.boards;
    const lane = s.addLane("drums");
    s.arm(lane);
    expect(s.record()).toBe(true); // stopped → starts the song from the playhead (bar 1), PLAY_LEAD_MS out
    const t0 = 1000 + PLAY_LEAD_MS; // tick 0
    r.at(t0 + 10);
    s.recordHit(9); // ~beat 1 (10 ms late → quantized onto 0)
    r.at(t0 + 490);
    s.recordHit(10); // beat 2, 10 ms early → 960
    r.at(t0 + 1130);
    s.recordHit(9); // the "and" of beat 3, 5 ms late → 2160
    r.at(t0 + 2600);
    expect(r.heard(0)).toHaveLength(0); // ★ nothing doubles during the take (the pads sounded live)
    s.stop();
    expect(s.recording).toBe(false);
    const [clip] = s.patterns;
    expect([clip.lane, clip.startTick, clip.lengthTicks, clip.loopTicks]).toEqual([lane, 0, 2 * BAR, 2 * BAR]); // ran into bar 2 → 2 bars
    expect(clip.notes.map((n) => [n.pad, n.tick])).toEqual([[9, 0], [10, 960], [9, 2160]]);
    expect(clip.kit[10]).toEqual(SNARE); // the clip OWNS its sounds
  });

  it("the clip plays back from its kit: songBpm/srcBpm × the pad's pitch, gain × velocity", () => {
    const r = rig();
    const [s] = r.boards;
    s.arm(s.addLane("drums"));
    s.record();
    const t0 = 1000 + PLAY_LEAD_MS;
    r.at(t0 + 5);
    s.recordHit(9);
    r.at(t0 + 500);
    s.recordHit(10);
    r.at(t0 + 700);
    s.stop();
    r.at(5000);
    s.seek(0);
    s.play(); // anchored at 5000 + lead
    const p0 = 5000 + PLAY_LEAD_MS;
    r.at(p0 + 1000);
    // The take ran 0.7 s → a 1-bar clip, which plays its length once (like an Ableton clip; drag its
    // edge, or "+ repeat", to loop it further).
    expect(r.heard(0).map((v) => [v.at - p0, v.rate, v.gain])).toEqual([
      [0, 1, 1], // kick
      [500, 2, 0.5], // snare: +12 st = 2× rate, gain 0.5
    ]);
    s.resizeBlock(s.patterns[0].id, 2 * BAR); // one more repeat, before the playhead gets there
    r.at(p0 + 2600);
    expect(r.heard(0).map((v) => v.at - p0).slice(2)).toEqual([2000, 2500]); // …and now it loops
  });

  it("a withdrawn note-repeat hit is un-recorded", () => {
    const r = rig();
    const [s] = r.boards;
    s.arm(s.addLane("drums"));
    s.record();
    r.at(1000 + PLAY_LEAD_MS + 5);
    s.recordHit(9);
    const h = s.recordHit(10, 1000 + PLAY_LEAD_MS + 250) as number; // planned ahead…
    s.unrecordHit(h); // …released before it sounded
    s.stop();
    expect(s.patterns[0].notes.map((n) => n.pad)).toEqual([9]);
  });

  it("⧉ duplicates a pad clip right after itself, notes and kit included", () => {
    const r = rig();
    const [s] = r.boards;
    s.arm(s.addLane("drums"));
    s.record();
    r.at(1000 + PLAY_LEAD_MS + 5);
    s.recordHit(9);
    s.stop();
    const id = s.patterns[0].id;
    s.duplicateBlock(id);
    const [a, b] = s.patterns.sort((x, y) => x.startTick - y.startTick);
    expect(b.startTick).toBe(a.startTick + a.lengthTicks);
    expect(b.notes.map((n) => [n.pad, n.tick])).toEqual(a.notes.map((n) => [n.pad, n.tick]));
    expect(b.kit).toEqual(a.kit);
  });

  it("★ multiplayer: the recorded clip reaches the other board, which plays it from its own bakes", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    a.arm(a.addLane("drums"));
    a.record();
    r.at(1000 + PLAY_LEAD_MS + 5);
    a.recordHit(9);
    r.at(1000 + PLAY_LEAD_MS + 600);
    a.stop();
    r.at(3000);
    expect(fingerprint(b.doc)).toBe(fingerprint(a.doc));
    expect(b.patterns).toHaveLength(1);
    expect(b.armed).toBeNull(); // arm is LOCAL: the other board did not arm anything
    a.seek(0);
    a.play();
    r.at(3000 + PLAY_LEAD_MS + 100);
    expect(r.heard(1).map((v) => v.at)).toEqual([3000 + PLAY_LEAD_MS]); // B, on time (inside the lead)
  });

  it("export renders pad clips with the same placement live playback uses", async () => {
    const r = rig();
    const [s] = r.boards;
    s.arm(s.addLane("drums"));
    s.record();
    r.at(1000 + PLAY_LEAD_MS + 5);
    s.recordHit(9);
    r.at(1000 + PLAY_LEAD_MS + 500);
    s.recordHit(10);
    s.stop();
    const starts: number[] = [];
    const ctx: RenderContext = {
      destination: {} as AudioNode,
      createGain: () => ({ gain: { value: 1, setValueAtTime: () => {}, linearRampToValueAtTime: () => {} }, connect: (x: unknown) => x }) as unknown as GainNode,
      createBufferSource: () => ({ buffer: null, playbackRate: { value: 1 }, connect: (x: unknown) => x, start: (at: number) => void starts.push(+at.toFixed(3)) }) as unknown as AudioBufferSourceNode,
      startRendering: async () => ({}) as AudioBuffer,
    };
    const out = await renderSong({ blocks: [], patterns: s.patterns, clock: s.clock, bpm: 120, voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer, makeContext: () => ctx });
    expect(out.ok).toBe(true);
    expect(starts).toEqual([0, 0.5]);
  });
});
