import { describe, expect, it } from "vitest";
import { MAX_BLOCKS, fingerprint, type Op } from "./arrangement";
import { naturalTicks, Studio } from "./studio";
import type { SourceRef } from "./source";

// Song at 120 BPM: a beat is 500 ms, a bar (4/4) 2000 ms, PPQ 960 → 1 tick = 0.5208 ms.
// A source taken from a 100 BPM track: 2.4 s of it = 4 source beats = 3840 ticks = one bar on the
// song grid, played at 120/100 = 1.2× (so it lasts 2 s of song time).
const SRC: SourceRef = { videoId: "terraBeppin", start: 10, end: 12.4 };
const SRC_BPM = 100;
const BAR = 3840;

type Voice = { src: string; at: number; offset: number; dur: number; rate: number; stopped: boolean };

/** Boards on one shared server time; each board's edits reach the others `latency` ms later. */
function room(n = 2, latency = 40) {
  let now = 1_000;
  const wakes: (() => void)[] = [];
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const baked: Set<string>[] = [];
  const voices: Voice[][] = [];
  const boards: Studio[] = [];
  for (let i = 0; i < n; i++) {
    const mine = new Set<string>();
    const vs: Voice[] = [];
    baked.push(mine);
    voices.push(vs);
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (buf, at, offset, dur, rate) => {
        const v = { src: (buf as unknown as { src: string }).src, at: Math.round(at * 1000), offset: +offset.toFixed(4), dur: +dur.toFixed(4), rate: +rate.toFixed(4), stopped: false };
        vs.push(v);
        return () => void (v.stopped = true);
      },
      voiceOf: (src) => (mine.has(src.videoId) ? ({ duration: src.end - src.start, src: src.videoId } as unknown as AudioBuffer) : null),
      author: `b${i}`,
      onOps: (ops) => {
        for (const other of boards) if (other !== s) inflight.push({ at: now + latency, to: other, ops: JSON.parse(JSON.stringify(ops)) });
      },
      setInterval: (fn) => (wakes.push(fn), wakes.length - 1),
      clearInterval: (h) => void (wakes[h as number] = () => {}),
    });
    boards.push(s);
  }
  return {
    boards,
    bake: (i: number, vid: string) => baked[i].add(vid),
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
    get now() {
      return now;
    },
    heard: (i: number) => voices[i].filter((v) => !v.stopped),
    all: (i: number) => voices[i],
  };
}

describe("Studio — a song both boards play", () => {
  it("a source's natural length is its length in SOURCE beats", () => {
    expect(naturalTicks(SRC, SRC_BPM)).toBe(BAR);
  });

  it("place + play: a looping block sounds on every repeat, at songBpm/srcBpm, on BOTH boards", () => {
    const r = room();
    r.bake(0, "terraBeppin");
    r.bake(1, "terraBeppin");
    const [a, b] = r.boards;
    const lane = a.addLane("melody");
    a.placeRegion(lane, BAR, SRC, SRC_BPM, 2); // bar 2, two repeats
    r.at(1100);
    expect(fingerprint(b.doc)).toBe(fingerprint(a.doc));
    a.seek(0);
    a.play(); // at t=1100, anchored PLAY_LEAD_MS out (1250) from tick 0 → bar 2 at 3250, the repeat at 5250
    r.at(6500);
    for (const i of [0, 1]) expect(r.heard(i).map((v) => [v.at, v.rate, v.offset])).toEqual([
      [3250, 1.2, 0],
      [5250, 1.2, 0],
    ]);
  });

  it("★ PLAY is anchored PLAY_LEAD_MS ahead: a board hearing it within the lead starts SAMPLE-ALIGNED", () => {
    const r = room(2, 40);
    r.bake(0, "terraBeppin");
    r.bake(1, "terraBeppin");
    const [a] = r.boards;
    a.placeRegion(a.addLane("melody"), 0, SRC, SRC_BPM, 4);
    r.at(1200);
    a.play(); // anchored at 1350; B hears it at 1240 — in time
    r.at(1500);
    expect(r.heard(0)[0]).toMatchObject({ at: 1350, offset: 0 });
    expect(r.heard(1)[0]).toMatchObject({ at: 1350, offset: 0 });
  });

  it("★ a board that hears PLAY AFTER the lead CHASES: it starts mid-block, offset into the audio — not late", () => {
    const r = room(2, 300);
    r.bake(0, "terraBeppin");
    r.bake(1, "terraBeppin");
    const [a] = r.boards;
    a.placeRegion(a.addLane("melody"), 0, SRC, SRC_BPM, 4);
    r.at(1200);
    a.play(); // anchored at 1350; B hears it at 1500, 150 ms into the block
    r.at(1600);
    const b = r.heard(1)[0];
    expect(b.at).toBe(1500);
    expect(b.offset).toBeCloseTo(0.15 * 1.2, 3); // 150 ms of song, ×1.2 of buffer
  });

  it("a TEMPO change re-times what is sounding: old voices stop, new ones chase at the new rate", () => {
    const r = room(1);
    r.bake(0, "terraBeppin");
    const [a] = r.boards;
    a.placeRegion(a.addLane("m"), 0, SRC, SRC_BPM, 4);
    a.play();
    r.at(1500);
    a.setTempo(150);
    r.at(1510);
    const live = r.heard(0);
    expect(live).toHaveLength(1);
    expect(live[0].rate).toBe(1.5);
    expect(r.all(0)[0].stopped).toBe(true);
  });

  it("an unrelated edit does NOT double a sounding voice; moving THAT block stops and re-places it", () => {
    const r = room(1);
    r.bake(0, "terraBeppin");
    const [a] = r.boards;
    const lane = a.addLane("m");
    const id = a.placeRegion(lane, 0, SRC, SRC_BPM, 4) as string;
    a.play();
    r.at(1500);
    a.addLane("drums"); // unrelated
    r.at(1510);
    expect(r.heard(0).filter((v) => v.at <= 1510)).toHaveLength(1);
    a.moveBlock(id, BAR * 8); // far away
    r.at(1520);
    expect(r.heard(0).filter((v) => v.at <= 1520)).toHaveLength(0);
  });

  it("★ CONCURRENT edits converge: A moves a block while B resizes it — both boards end identical", () => {
    const r = room(2, 60);
    r.bake(0, "terraBeppin");
    const [a, b] = r.boards;
    const id = a.placeRegion(a.addLane("m"), 0, SRC, SRC_BPM) as string;
    r.at(1200);
    a.moveBlock(id, BAR * 2);
    b.resizeBlock(id, BAR * 3);
    b.duplicateBlock(id); // B's copy lands after B's view of the block
    r.at(1500);
    expect(fingerprint(a.doc)).toBe(fingerprint(b.doc));
    const blk = a.blocks.find((x) => x.id === id)!;
    expect([blk.startTick, blk.lengthTicks]).toEqual([BAR * 2, BAR * 3]);
    expect(a.blocks).toHaveLength(2);
  });

  it("a LATE JOINER merges the packed snapshot and chases into the song already playing", () => {
    const r = room(1);
    r.bake(0, "terraBeppin");
    const [a] = r.boards;
    a.placeRegion(a.addLane("m"), 0, SRC, SRC_BPM, 4);
    a.play();
    r.at(2000);
    const heard: Voice[] = [];
    let now = 2000;
    const c = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (_b, at, offset, dur, rate) => void heard.push({ src: "", at: Math.round(at * 1000), offset: +offset.toFixed(4), dur, rate, stopped: false }),
      voiceOf: (src) => ({ duration: src.end - src.start } as unknown as AudioBuffer),
      author: "c",
      setInterval: () => 1,
      clearInterval: () => {},
    });
    c.applySnapshot(JSON.parse(JSON.stringify(a.snapshot())));
    expect(fingerprint(c.doc)).toBe(fingerprint(a.doc));
    expect(heard[0]).toMatchObject({ at: 2000 });
    expect(heard[0].offset).toBeCloseTo(0.85 * 1.2, 3); // play anchored at 1150: 850 ms of song into the block, ×1.2
    now = 2001;
    c.applySnapshot(a.snapshot()); // again: idempotent, no second voice
    expect(heard).toHaveLength(1);
  });

  it("readiness never gates time: unbaked = silent; once baked, the NEXT hit sounds on time", () => {
    const r = room(1);
    const [a] = r.boards;
    a.placeRegion(a.addLane("m"), 0, SRC, SRC_BPM, 4);
    a.play();
    r.at(1500);
    expect(r.heard(0)).toHaveLength(0);
    r.bake(0, "terraBeppin");
    r.at(5200);
    expect(r.heard(0).map((v) => v.at)).toEqual([3150, 5150]);
  });

  it("stamps never go backwards (a reload's clock behind its own last edit still wins over it)", () => {
    let wall = 5000;
    const sent: Op[][] = [];
    const s = new Studio({ nowServerMs: () => 0, stampMs: () => wall, toCtxTime: (m) => m / 1000, playBuffer: () => {}, voiceOf: () => null, author: "x", onOps: (o) => void sent.push(o), setInterval: () => 1, clearInterval: () => {} });
    s.apply([{ kind: "lane", id: "l", field: "name", value: "old", stamp: { t: 9000, author: "y" } }]);
    wall = 100;
    s.addLane("new");
    expect(sent[0][0].stamp.t).toBeGreaterThan(9000);
  });

  it("the song holds MAX_BLOCKS; a full song packs far under the room's value cap", () => {
    const r = room(1);
    const [a] = r.boards;
    const lane = a.addLane("m");
    for (let i = 0; i < MAX_BLOCKS; i++) expect(a.placeRegion(lane, i * BAR, { videoId: "abcdefghijk", start: i, end: i + 2.4, stems: ["drums", "bass"] }, 128.5)).not.toBeNull();
    expect(a.placeRegion(lane, 0, SRC, SRC_BPM)).toBeNull();
    expect(JSON.stringify(a.snapshot()).length).toBeLessThan(64 * 1024);
  });
});
