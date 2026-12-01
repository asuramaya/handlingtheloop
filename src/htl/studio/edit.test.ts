import { describe, expect, it } from "vitest";
import { fingerprint, type KitPad, type Op } from "./arrangement";
import { blockEvents, blockHitAt } from "./block";
import { renderSong, type RenderContext } from "./render";
import { PLAY_LEAD_MS, Studio } from "./studio";

// CLIP EDITING (step 3 of the operator's order, 680f383b): Ableton's edges. The RIGHT edge sets a
// clip's length (a looping clip repeats to fill it); the LEFT edge trims or extends it while its
// content STAYS WHERE IT IS on the grid. That needs a content OFFSET (Block.offsetTicks), and every
// path that sounds a block must honor it: the scheduler, the chase, and the export.
//
// Song at 120 BPM: a bar is 2 s (3840 ticks), a beat 500 ms (960 ticks).
const BAR = 3840;
const SRC = { videoId: "terraBeppin", start: 30, end: 32 }; // 2 s at 120 BPM = exactly one bar
const KICK: KitPad = { source: { videoId: "hardCocktail", start: 30, end: 30.25 }, srcBpm: 120, pitch: 0, gain: 1 };
const PADS: Record<number, KitPad> = { 9: KICK };

type V = { at: number; off: number; dur: number; stopped: boolean };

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
      playBuffer: (_buf, at, off, dur) => {
        const v = { at: Math.round(at * 1000), off: +off.toFixed(3), dur: +dur.toFixed(3), stopped: false };
        vs.push(v);
        return () => void (v.stopped = true);
      },
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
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
    heard: (i: number) => voices[i],
    get now() {
      return now;
    },
  };
}

describe("block content offset: where a block begins in its content", () => {
  const b = { id: "x", lane: "l", startTick: BAR + 960, lengthTicks: 3 * BAR - 960, loopTicks: BAR, offsetTicks: 960, source: SRC };

  it("blockEvents: the first hit starts INTO the content and stops at the loop line; then whole repeats", () => {
    expect(blockEvents([b], 0, 10 * BAR).map((e) => [e.tick, e.into, e.maxTicks])).toEqual([
      [BAR + 960, 960, BAR - 960],
      [2 * BAR, 0, BAR],
      [3 * BAR, 0, BAR],
    ]);
    // A window that starts after the first hit does not repeat it.
    expect(blockEvents([b], BAR + 1000, 10 * BAR).map((e) => e.tick)).toEqual([2 * BAR, 3 * BAR]);
  });

  it("blockHitAt (the chase): the partial first repeat, then whole repeats; nothing outside", () => {
    expect(blockHitAt(b, BAR + 1500)).toEqual({ tick: BAR + 960, into: 960, maxTicks: BAR - 960 });
    expect(blockHitAt(b, 2 * BAR + 10)).toEqual({ tick: 2 * BAR, into: 0, maxTicks: BAR });
    expect(blockHitAt(b, BAR)).toBeNull();
    expect(blockHitAt(b, 4 * BAR)).toBeNull();
  });

  it("an offset beyond one loop wraps; a one-shot block plays once, from its offset", () => {
    expect(blockEvents([{ ...b, offsetTicks: 960 + 2 * BAR }], 0, 10 * BAR)[0].into).toBe(960);
    const one = { id: "o", lane: "l", startTick: 0, lengthTicks: 2 * BAR, offsetTicks: 480, source: SRC };
    expect(blockEvents([one], 0, 10 * BAR).map((e) => [e.tick, e.into, e.maxTicks])).toEqual([[0, 480, 2 * BAR]]);
  });
});

describe("the LEFT edge: trim in, extend out — the content does not move", () => {
  it("★ trimming an audio block in by a beat: it starts a beat later, a beat into its audio, and its loop stays on the bar", () => {
    const r = rig();
    const [s] = r.boards;
    const lane = s.addLane("melody");
    const id = s.placeRegion(lane, 0, SRC, 120, 2)!; // 2 bars of a 1-bar loop
    s.trimStart(id, 960);
    const [blk] = s.blocks;
    expect([blk.startTick, blk.lengthTicks, blk.offsetTicks]).toEqual([960, 2 * BAR - 960, 960]);
    s.seek(0);
    s.play();
    const p0 = r.now + PLAY_LEAD_MS;
    r.at(p0 + 4100);
    // Beat 2 of bar 1, 0.5 s into the audio, for 1.5 s; then bar 2 from the top.
    expect(r.heard(0).map((v) => [v.at - p0, v.off, v.dur])).toEqual([
      [500, 0.5, 1.5],
      [2000, 0, 2],
    ]);
  });

  it("pulling a LOOPING clip's left edge out reveals the repeat before it; a one-shot cannot go before its content", () => {
    const r = rig();
    const [s] = r.boards;
    const lane = s.addLane("m");
    const id = s.placeRegion(lane, 2 * BAR, SRC, 120, 1)!;
    s.trimStart(id, BAR + 960); // out by three beats
    const [blk] = s.blocks;
    expect([blk.startTick, blk.lengthTicks, blk.offsetTicks]).toEqual([BAR + 960, BAR + 2880, 960]); // wraps: still on the bar
    const one = s.paste({ kind: "audio", lane, startTick: 6 * BAR, lengthTicks: BAR, source: SRC, srcBpm: 120 })!; // no loop
    s.trimStart(one, 5 * BAR);
    expect(s.blocks.find((b) => b.id === one)!.startTick).toBe(6 * BAR); // nothing before its content
    s.trimStart(one, 6 * BAR + 960);
    s.trimStart(one, 6 * BAR + 480); // back out, but not past where the content starts
    const o = s.blocks.find((b) => b.id === one)!;
    expect([o.startTick, o.offsetTicks, o.lengthTicks]).toEqual([6 * BAR + 480, 480, BAR - 480]);
  });

  it("the left edge never crosses the right: at least 1/16 is left", () => {
    const [s] = rig().boards;
    const id = s.placeRegion(s.addLane("m"), 0, SRC, 120, 1)!;
    s.trimStart(id, 10 * BAR);
    expect(s.blocks[0].lengthTicks).toBe(240);
  });

  it("★ a pad clip trimmed in skips the notes before the edge; the rest keep their places, every repeat", () => {
    const r = rig();
    const [s] = r.boards;
    const lane = s.addLane("drums");
    const id = s.placeClip({ lengthTicks: 2 * BAR, loopTicks: BAR, notes: [0, 960, 1920, 2880].map((tick) => ({ pad: 9, tick, velocity: 100 })), kit: PADS }, { lane, startTick: 0 })!;
    s.trimStart(id, 1440); // between beat 2 and beat 3
    s.seek(0);
    s.play();
    const p0 = r.now + PLAY_LEAD_MS;
    r.at(p0 + 4100);
    expect(r.heard(0).map((v) => v.at - p0)).toEqual([1000, 1500, 2000, 2500, 3000, 3500]);
  });

  it("★ the CHASE honors the offset: seeking into a trimmed block starts its audio at the right place", () => {
    const r = rig();
    const [s] = r.boards;
    const id = s.placeRegion(s.addLane("m"), 0, SRC, 120, 2)!;
    s.trimStart(id, 960);
    s.play();
    r.at(r.now + 600);
    const before = r.heard(0).length;
    s.seek(1920); // inside the first (partial) hit: tick 1920 = 1 s into the content…
    // …reached PLAY_LEAD_MS from now (a seek lands like a start), so the chase starts the voice NOW,
    // 150 ms earlier in the content: 0.85 s in, sounding to the loop line 1.15 s later.
    expect(r.heard(0).slice(before).filter((v) => !v.stopped).map((v) => [v.off, v.dur])).toEqual([[1 - PLAY_LEAD_MS / 1000, 1 + PLAY_LEAD_MS / 1000]]);
  });

  it("export renders the offset the same way live playback does", async () => {
    const [s] = rig().boards;
    const id = s.placeRegion(s.addLane("m"), 0, SRC, 120, 2)!;
    s.trimStart(id, 960);
    const starts: number[][] = [];
    const ctx: RenderContext = {
      destination: {} as AudioNode,
      createGain: () => ({ gain: { value: 1, setValueAtTime: () => {}, linearRampToValueAtTime: () => {} }, connect: (x: unknown) => x }) as unknown as GainNode,
      createBufferSource: () =>
        ({ buffer: null, playbackRate: { value: 1 }, connect: (x: unknown) => x, start: (at: number, off: number, dur: number) => void starts.push([at, off, dur].map((x) => +x.toFixed(3))) }) as unknown as AudioBufferSourceNode,
      startRendering: async () => ({}) as AudioBuffer,
    };
    await renderSong({ blocks: s.blocks, clock: s.clock, bpm: 120, voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer, makeContext: () => ctx });
    expect(starts).toEqual([
      [0.5, 0.5, 1.5],
      [2, 0, 2],
    ]);
  });
});

describe("copy, paste, duplicate", () => {
  it("duplicate keeps the trim; paste lands where asked, on another track", () => {
    const [s] = rig().boards;
    const a = s.addLane("a");
    const b = s.addLane("b");
    const id = s.placeRegion(a, 0, SRC, 120, 2)!;
    s.trimStart(id, 960);
    const d = s.duplicateBlock(id)!;
    const dup = s.blocks.find((x) => x.id === d)!;
    expect([dup.startTick, dup.lengthTicks, dup.offsetTicks]).toEqual([2 * BAR, 2 * BAR - 960, 960]);
    const c = s.copyOf(id)!;
    const p = s.paste(c, { lane: b, startTick: 8 * BAR })!;
    const pasted = s.blocks.find((x) => x.id === p)!;
    expect([pasted.lane, pasted.startTick, pasted.offsetTicks]).toEqual([b, 8 * BAR, 960]);
  });

  it("a copy outlives its original (copy, delete, paste)", () => {
    const [s] = rig().boards;
    const lane = s.addLane("d");
    const id = s.placeClip({ lengthTicks: BAR, loopTicks: BAR, notes: [{ pad: 9, tick: 0, velocity: 100 }], kit: PADS }, { lane, startTick: 0 })!;
    const c = s.copyOf(id)!;
    s.removeBlock(id);
    s.paste(c, { startTick: 4 * BAR });
    expect(s.patterns.map((p) => [p.startTick, p.notes.length])).toEqual([[4 * BAR, 1]]);
  });
});

describe("★ multiplayer: every edit is an ordinary song op", () => {
  it("a trim on board A reaches B, and B voices the trimmed block from the same place", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    const id = a.placeRegion(a.addLane("m"), 0, SRC, 120, 2)!;
    a.trimStart(id, 960);
    a.duplicateBlock(id, { startTick: 4 * BAR });
    r.at(r.now + 200);
    expect(fingerprint(b.doc)).toBe(fingerprint(a.doc));
    a.seek(0);
    a.play();
    const p0 = r.now + PLAY_LEAD_MS;
    r.at(p0 + 1000);
    expect(r.heard(1).map((v) => [v.at - p0, v.off])).toEqual([[500, 0.5]]);
  });
});

describe("undo / redo — this board's own gestures, as new setpoints", () => {
  it("move, trim, delete each undo back exactly; redo does them again", () => {
    const [s] = rig().boards;
    const lane = s.addLane("m");
    const id = s.placeRegion(lane, 0, SRC, 120, 2)!;
    const before = fingerprint(s.doc);
    s.moveBlock(id, 4 * BAR);
    s.trimStart(id, 4 * BAR + 960);
    s.removeBlock(id);
    expect(s.blocks).toHaveLength(0);
    s.undo(); // the delete
    expect(s.blocks.map((b) => [b.startTick, b.offsetTicks])).toEqual([[4 * BAR + 960, 960]]);
    s.undo(); // the trim
    expect(s.blocks.map((b) => [b.startTick, b.lengthTicks, b.offsetTicks ?? 0])).toEqual([[4 * BAR, 2 * BAR, 0]]);
    s.undo(); // the move
    expect(s.blocks[0].startTick).toBe(0);
    s.undo(); // the placing itself
    expect(s.blocks).toHaveLength(0);
    s.redo();
    const noZ = (f: string) => f.replace(/"z":"[^"]*"/g, ""); // placement order is re-stamped by an undo
    expect(noZ(fingerprint(s.doc))).toBe(noZ(before));
    s.redo();
    expect(s.blocks[0].startTick).toBe(4 * BAR);
  });

  it("a batch (a multi-select move) is ONE undo", () => {
    const [s] = rig().boards;
    const lane = s.addLane("m");
    const a = s.placeRegion(lane, 0, SRC, 120)!;
    const b = s.placeRegion(lane, BAR, SRC, 120)!;
    s.batch(() => {
      s.moveBlock(a, 2 * BAR);
      s.moveBlock(b, 3 * BAR);
      s.moveBlock(a, 5 * BAR); // the same block twice: undo still restores its ORIGINAL place
    });
    s.undo();
    expect(s.blocks.map((x) => x.startTick).sort((x, y) => x - y)).toEqual([0, BAR]);
  });

  it("a new edit clears redo; the transport is not an undoable edit", () => {
    const [s] = rig().boards;
    const id = s.placeRegion(s.addLane("m"), 0, SRC, 120)!;
    s.moveBlock(id, BAR);
    s.undo();
    expect(s.canRedo).toBe(true);
    s.moveBlock(id, 2 * BAR);
    expect(s.canRedo).toBe(false);
    s.play();
    s.undo(); // undoes the MOVE, not the play
    expect(s.clock.playing).toBe(true);
    expect(s.blocks[0].startTick).toBe(0);
  });

  it("★ multiplayer: an undo crosses the room; it never undoes the OTHER board's edits", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    const lane = a.addLane("m");
    const id = a.placeRegion(lane, 0, SRC, 120)!;
    r.at(r.now + 100);
    b.moveBlock(id, 7 * BAR); // B's edit
    r.at(r.now + 100);
    a.trimStart(id, 7 * BAR + 480); // A's edit, on top
    r.at(r.now + 100);
    a.undo(); // A's trim only
    r.at(r.now + 100);
    expect(fingerprint(a.doc)).toBe(fingerprint(b.doc));
    expect(b.blocks.map((x) => [x.startTick, x.offsetTicks ?? 0])).toEqual([[7 * BAR, 0]]); // B's move stands
    expect(b.canUndo).toBe(true); // B can still undo its own move
    b.undo();
    r.at(r.now + 100);
    expect(a.blocks[0].startTick).toBe(0);
  });
});

describe("edge fades — only where the waveform is CUT", () => {
  it("a slice played from its top keeps its transient; entering mid-content fades in; stopping early fades out", async () => {
    const { edgeFades } = await import("./studio");
    expect(edgeFades(0, 2, 2)).toEqual({ in: false, out: false }); // the whole slice: a drum hit stays a drum hit
    expect(edgeFades(0.5, 1.5, 2)).toEqual({ in: true, out: false }); // a chase / a left trim / legato
    expect(edgeFades(0, 1, 2)).toEqual({ in: false, out: true }); // a clip end mid-slice
  });
});
