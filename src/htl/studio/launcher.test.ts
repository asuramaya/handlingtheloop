import { describe, expect, it } from "vitest";
import { fingerprint, type KitPad, type Op } from "./arrangement";
import { PLAY_LEAD_MS, Studio } from "./studio";

// THE SESSION — Ableton's clip launcher, in a room (session.ts, playable.ts). Song at 120 BPM: a bar
// is 2 s (3840 ticks). Sources are 2 s, so every audio clip here is a 1-bar loop.

const BAR = 3840;
const src = (start: number) => ({ videoId: "t", start, end: start + 2 });
const KICK: KitPad = { source: { videoId: "k", start: 0, end: 0.2 }, srcBpm: 120 };

type V = { at: number; off: number; src: number; lane: string; stopped: number | null };

function rig(n = 1, latency = 40) {
  let now = 1000;
  let dice = 0;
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
      playBuffer: (buf, at, off, _d, _r, _g, lane) => {
        const v: V = { at: Math.round(at * 1000), off: +off.toFixed(3), src: (buf as unknown as { s: number }).s, lane, stopped: null };
        vs.push(v);
        return (atCtx?: number) => void (v.stopped = Math.round((atCtx ?? now / 1000) * 1000));
      },
      voiceOf: (sr) => ({ duration: sr.end - sr.start, s: sr.start }) as unknown as AudioBuffer,
      padSource: () => KICK,
      random: () => ((dice = (dice * 1103515245 + 12345) % 2147483648), dice / 2147483648),
      author: `b${i}`,
      onOps: (ops) => {
        for (const o of boards) if (o !== s) inflight.push({ at: now + latency, to: o, ops: JSON.parse(JSON.stringify(ops)) });
      },
      setInterval: (fn) => (wakes.push(fn), wakes.length - 1),
      clearInterval: (h) => void (wakes[h as number] = () => {}),
    });
    boards.push(s);
  }
  const r = {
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
    /** Voices that actually sounded (not withdrawn before their start), relative to `t0`, by source. */
    heard: (i: number, t0: number) => voices[i].filter((v) => v.stopped === null || v.stopped > v.at).map((v) => [v.at - t0, v.src, v.off]),
    voices,
    get now() {
      return now;
    },
  };
  return r;
}

/** Two tracks; track 1 has clips in slots 0–2 (sources at 10, 20, 30 s), track 2 one clip in slot 0. */
function setup(s: Studio) {
  const t1 = s.addLane("one");
  const t2 = s.addLane("two");
  const a = s.toSlot(s.placeRegion(t1, 0, src(10), 120)!, t1, 0)!;
  const b = s.toSlot(s.placeRegion(t1, BAR, src(20), 120)!, t1, 1)!;
  const c = s.toSlot(s.placeRegion(t1, 2 * BAR, src(30), 120)!, t1, 2)!;
  const d = s.toSlot(s.placeRegion(t2, 0, src(40), 120)!, t2, 0)!;
  for (const blk of [...s.blocks]) s.removeBlock(blk.id); // only the session clips are left
  return { t1, t2, a, b, c, d };
}

describe("launching (Ableton's Session View)", () => {
  it("launching with the song stopped starts the song AND the clip, together", () => {
    const r = rig();
    const [s] = r.boards;
    const { a } = setup(s);
    s.launch(a);
    expect(s.clock.playing).toBe(true);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 4100);
    expect(r.heard(0, t0)).toEqual([
      [0, 10, 0],
      [2000, 10, 0],
      [4000, 10, 0],
    ]);
  });

  it("★ a launch waits for the next bar line; the clip it replaces is CUT there, not restarted", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, a, b } = setup(s);
    s.launch(a);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 700); // mid-bar 1
    s.launch(b);
    expect(s.trackState(t1)).toMatchObject({ playing: a, queued: b });
    r.at(t0 + 4100);
    expect(r.heard(0, t0)).toEqual([
      [0, 10, 0],
      [2000, 20, 0], // b, on the bar
      [4000, 20, 0],
    ]);
    // a's last pass ends exactly on the line by itself; it is never cut short and never re-voiced.
    expect(r.voices[0].filter((v) => v.src === 10)).toHaveLength(1);
    expect(r.voices[0][0].stopped).toBeNull();
    expect(s.trackState(t1)).toMatchObject({ playing: b, queued: null });
  });

  it("a SCENE switches every track on one line; a track with an empty slot in that row stops", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, t2, b, d } = setup(s);
    s.launchScene(0); // a + d
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 500);
    s.launchScene(1); // b + (nothing on track 2 → stop)
    r.at(t0 + 4100);
    expect(r.heard(0, t0).filter((v) => v[0] >= 2000)).toEqual([[2000, 20, 0], [4000, 20, 0]]);
    expect(s.trackState(t1).playing).toBe(b);
    expect(s.trackState(t2).playing).toBeNull();
    void d;
  });

  it("TOGGLE stops on a second launch; GATE stops on release", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, t2, a, d } = setup(s);
    s.setLaunch(a, { mode: "toggle" });
    s.setLaunch(d, { mode: "gate" });
    s.launch(a);
    s.launch(d);
    r.at(r.now + 500);
    s.launch(a);
    s.release(d);
    expect(s.trackState(t1).queued).toBe("stop");
    expect(s.trackState(t2).queued).toBe("stop");
  });

  it("★ REPEAT: held, the clip retriggers on every line; let go, it plays on from the last retrigger", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, a } = setup(s);
    s.setLaunch(a, { mode: "repeat", quant: 960 }); // every beat
    s.launch(a); // pressed (and held): the song starts with it
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 1200);
    s.release(a); // let go in beat 3: no retrigger on beat 4 — the clip just plays on
    r.at(t0 + 2900);
    expect(r.heard(0, t0).filter((v) => (v[0] as number) < 2900)).toEqual([
      [0, 10, 0],
      [500, 10, 0], // retrigger
      [1000, 10, 0], // retrigger
      [1500, 10, 0.5], // released: the beat-3 retrigger plays on (0.5 s into the slice), no new attack
    ]);
    expect(s.trackState(t1).playing).toBe(a);
  });

  it("LEGATO: the new clip continues from where the old one was in its loop", () => {
    const r = rig();
    const [s] = r.boards;
    const { a, b } = setup(s);
    s.setLaunch(b, { legato: true, quant: 960 }); // on the next beat
    s.launch(a);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 300);
    s.launch(b); // lands on beat 2, 0.5 s into the loop
    r.at(t0 + 1900);
    expect(r.heard(0, t0).filter((v) => (v[0] as number) < 1900)).toEqual([
      [0, 10, 0],
      [500, 20, 0.5], // b from 0.5 s in, not from its top
    ]);
    expect(r.voices[0][0].stopped).toBe(t0 + 500); // a is CUT on the beat (mid-loop), not left to ring
  });
});

describe("★ follow actions: one setpoint, the same chain on every board, no messages", () => {
  it("Next after each loop: a → b → c → a, heard identically on two boards", () => {
    const r = rig(2, 40);
    const [A] = r.boards;
    const { a, b, c } = setup(A);
    for (const id of [a, b, c]) A.setLaunch(id, { follow: { a: "next", b: "none", chanceA: 100, linked: true, times: 1, ticks: 0 } });
    r.at(r.now + 200);
    A.launch(a);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 8100);
    const seq = (i: number) => r.heard(i, t0).map((v) => v[1]);
    expect(seq(0)).toEqual([10, 20, 30, 10, 20]);
    expect(seq(1)).toEqual(seq(0));
  });

  it("random (OTHER, 70% / STOP 30%) — both boards walk the same random chain from the launcher's seed", () => {
    const r = rig(2, 40);
    const [A] = r.boards;
    const { a, b, c } = setup(A);
    for (const id of [a, b, c]) A.setLaunch(id, { follow: { a: "other", b: "again", chanceA: 70, linked: false, times: 1, ticks: 960 } });
    r.at(r.now + 200);
    A.launch(a);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 12000);
    const seq = (i: number) => r.heard(i, t0).map((v) => `${v[0]}:${v[1]}`);
    expect(seq(0).length).toBeGreaterThan(12);
    expect(seq(1)).toEqual(seq(0));
    expect(new Set(r.heard(0, t0).map((v) => v[1])).size).toBe(3); // it really wanders
  });

  it("a LATE JOINER (snapshot mid-chain) hears exactly what everyone else hears from then on", () => {
    const r = rig(1);
    const [A] = r.boards;
    const { a, b, c } = setup(A);
    for (const id of [a, b, c]) A.setLaunch(id, { follow: { a: "any", b: "none", chanceA: 100, linked: true, times: 1, ticks: 0 } });
    A.launch(a);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 5000);
    // A late board: a fresh Studio on the same clock, fed only the snapshot.
    const late = rig(1);
    late.at(r.now);
    late.boards[0].applySnapshot(JSON.parse(JSON.stringify(A.snapshot())));
    r.at(t0 + 12100);
    late.at(t0 + 12100);
    const fromJoin = (vs: (number | string)[][]) => vs.filter((v) => (v[0] as number) >= 6000).map((v) => v.slice(0, 2));
    expect(fromJoin(late.heard(0, t0))).toEqual(fromJoin(r.heard(0, t0)));
  });
});

describe("session ⇄ arrangement", () => {
  it("★ a session clip OVERRIDES its track's arrangement; BACK TO ARRANGEMENT resumes it mid-clip, in time", () => {
    const r = rig();
    const [s] = r.boards;
    const t1 = s.addLane("one");
    s.placeRegion(t1, 0, src(50), 120, 8); // the arrangement: 8 bars of the 50 s loop
    const a = s.toSlot(s.placeRegion(t1, 0, src(10), 120)!, t1, 0)!;
    s.removeBlock(s.blocks.find((x) => x.source.start === 10)!.id);
    s.play();
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 500);
    s.launch(a); // from bar 2
    r.at(t0 + 2500);
    expect(s.overridden).toBe(true);
    s.backToArrangement(); // at once, mid bar 2
    r.at(t0 + 4100);
    const h = r.heard(0, t0);
    expect(h[0]).toEqual([0, 50, 0]);
    expect(h[1]).toEqual([2000, 10, 0]); // the session clip
    expect(h.find((v) => v[1] === 50 && v[0] > 2000 && v[0] < 4000)?.[2]).toBeGreaterThan(0); // the arrangement, chased mid-loop
    expect(h.some((v) => v[0] === 4000 && v[1] === 50)).toBe(true);
    expect(s.overridden).toBe(false);
  });

  it("★ ARRANGEMENT RECORD: launches AND follow actions become clips on the timeline, at the right phase", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, a, b, c } = setup(s);
    s.setLaunch(b, { follow: { a: "next", b: "none", chanceA: 100, linked: true, times: 1, ticks: 0 } }); // b → c by itself
    s.startArrangementRecord(); // starts the song at bar 1
    s.launch(a); // lands on bar 1, with the song
    const t0 = s.clock.anchor.serverMs;
    r.at(t0 + 2500);
    s.launch(b); // pressed in bar 2 → bar 3; then c at bar 4 by b's follow action
    r.at(t0 + 8100);
    s.stopArrangementRecord();
    const clips = s.blocks
      .filter((x) => x.lane === t1)
      .map((x) => [x.source.start, x.startTick, x.lengthTicks, x.offsetTicks ?? 0])
      .sort((x, y) => x[1] - y[1]);
    expect(clips).toEqual([
      [10, 0, 2 * BAR, 0], // a, two passes, ONE clip
      [20, 2 * BAR, BAR, 0],
      [30, 3 * BAR, Math.round(8100 * 1.92) - 3 * BAR, 0], // c, until recording stopped
    ]);
    s.undo(); // one gesture
    expect(s.blocks.filter((x) => x.lane === t1)).toHaveLength(0);
    void c;
  });

  it("launches are performance, not edits: undo skips them", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, a } = setup(s);
    s.setLaunch(a, { legato: true });
    s.launch(a);
    r.at(r.now + 500);
    s.undo(); // the setLaunch — not the launch
    expect(s.sessionClips.find((x) => x.id === a)!.launch.legato).toBe(false);
    expect(s.trackState(t1).playing).toBe(a);
  });
});

describe("★ the arrangement's one-clip-per-track rule, resolved not enforced", () => {
  it("a clip placed over another wins there; the one underneath plays around it — and returns when it moves", () => {
    const r = rig();
    const [s] = r.boards;
    const t1 = s.addLane("one");
    s.placeRegion(t1, 0, src(10), 120, 4); // 4 bars under
    const top = s.placeRegion(t1, BAR, src(20), 120, 1)!; // bar 2 over it
    s.play();
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 8100);
    expect(r.heard(0, t0).map((v) => v.slice(0, 2))).toEqual([
      [0, 10],
      [2000, 20],
      [4000, 10],
      [6000, 10],
    ]);
    s.moveBlock(top, 8 * BAR);
    s.seek(0);
    const t1s = r.now + PLAY_LEAD_MS;
    r.at(t1s + 4100);
    expect(r.heard(0, t1s).filter((v) => v[0] >= 0).map((v) => v.slice(0, 2))).toEqual([
      [0, 10],
      [2000, 10], // it was never destroyed
      [4000, 10],
    ]);
  });

  it("two boards dropping clips on the same spot converge (the later stamp is on top everywhere)", () => {
    const r = rig(2, 40);
    const [A, B] = r.boards;
    const t1 = A.addLane("one");
    r.at(r.now + 100);
    A.placeRegion(t1, 0, src(10), 120, 2);
    r.at(r.now + 10);
    B.placeRegion(t1, 0, src(20), 120, 2); // later
    r.at(r.now + 200);
    expect(fingerprint(A.doc)).toBe(fingerprint(B.doc));
    A.play();
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 2100);
    expect(r.heard(0, t0).map((v) => v[1])).toEqual([20, 20]);
    expect(r.heard(1, t0).map((v) => v[1])).toEqual([20, 20]);
  });
});

describe("scenes from the timeline, and from what is playing", () => {
  it("CONSOLIDATE TIME TO NEW SCENE: each track's clip heard at the span's start, in phase, in one new row", () => {
    const r = rig();
    const [s] = r.boards;
    const t1 = s.addLane("one");
    const t2 = s.addLane("two");
    s.placeRegion(t1, 0, src(10), 120, 4); // 1-bar loop × 4
    s.placeRegion(t2, 2 * BAR + 960, src(20), 120, 2); // starts mid-bar 3
    const row = s.rangeToScene(2 * BAR, 4 * BAR)!;
    expect(row).toBe(0);
    const clips = s.sessionClips.map((c) => [c.lane, c.slot, c.kind === "audio" ? c.source.start : 0, c.offsetTicks ?? 0]);
    expect(clips).toEqual([[t1, 0, 10, 0]]); // track 2 had nothing heard AT the span's start
    s.undo();
    expect(s.sessionClips).toHaveLength(0);
  });

  it("CAPTURE AND INSERT SCENE: the clips playing now, into the next free row", () => {
    const r = rig();
    const [s] = r.boards;
    const { t1, t2, b, d } = setup(s);
    s.launch(b);
    s.launch(d);
    r.at(r.now + 500);
    const row = s.captureScene()!;
    expect(row).toBe(3);
    expect(s.sessionClips.filter((c) => c.slot === 3).map((c) => [c.lane, c.kind === "audio" ? c.source.start : 0]).sort()).toEqual([
      [t1, 20],
      [t2, 40],
    ].sort());
  });
});

describe("★ scene TEMPO (Ableton): the song goes to it on the scene's bar — every board on the same downbeat", () => {
  it("launching a scene with a tempo changes the tempo at its launch line, not at the press; nothing restarts", () => {
    const r = rig(2, 40);
    const [A, B] = r.boards;
    const { b } = setup(A);
    A.setSceneTempo(1, 100);
    r.at(r.now + 100);
    A.launch(b); // track 1 plays b (slot 1)
    const t0 = r.now + PLAY_LEAD_MS; // bar 1
    r.at(t0 + 700);
    const before = r.voices[0].filter((v) => v.stopped !== null).length;
    A.launchScene(1); // pressed in bar 1 → bar 2, at 100 BPM from there
    r.at(r.now + 100);
    expect(A.bpm).toBe(120); // not yet
    expect(r.voices[0].filter((v) => v.stopped !== null && v.stopped <= r.now).length).toBe(before); // nothing restarted at the press
    r.at(t0 + 2100);
    expect([A.bpm, B.bpm]).toEqual([100, 100]); // both, from bar 2's downbeat
    r.at(t0 + 2000 + 2400 + 100); // a 100-BPM bar is 2.4 s
    // The clip's next pass starts exactly one 100-BPM bar after bar 2.
    const bStarts = r.heard(0, t0).filter((v) => v[1] === 20).map((v) => v[0]);
    expect(bStarts).toContain(2000);
    expect(bStarts).toContain(4400);
    expect(r.heard(1, t0).filter((v) => v[1] === 20).map((v) => v[0])).toEqual(bStarts.filter((t) => (t as number) <= 4400));
  });

  it("a scene without a tempo keeps the song's; clearing a scene's tempo works", () => {
    const [s] = rig().boards;
    setup(s);
    s.setSceneTempo(0, 90);
    s.setSceneTempo(0, null);
    expect(s.session.tempos[0]).toBeUndefined();
    s.launchScene(0);
    expect(s.bpm).toBe(120);
  });
});

describe("★ SESSION RECORD (Ableton): a take into a slot, looping the moment it ends", () => {
  it("starts on the line, ends on a bar, becomes a whole-bar loop in the slot — and plays on with no gap", () => {
    const r = rig(2, 40);
    const [A, B] = r.boards;
    const t = A.addLane("drums");
    A.arm(t);
    A.play(0);
    const t0 = r.now + PLAY_LEAD_MS;
    r.at(t0 + 300); // in bar 1
    A.recordSlot(t, 2); // starts on bar 2
    expect(A.recordingSlot).toEqual({ lane: t, slot: 2 });
    r.at(t0 + 2005);
    A.recordHit(9); // bar 2, beat 1
    r.at(t0 + 2505);
    A.recordHit(9); // beat 2
    r.at(t0 + 3200);
    const id = A.stopRecording()!; // in bar 2 → ends on bar 3
    const clip = A.sessionClips.find((c) => c.id === id)!;
    expect([clip.slot, clip.loopTicks]).toEqual([2, BAR]);
    expect(clip.kind === "pads" && clip.notes.map((n) => n.tick)).toEqual([0, 960]);
    r.at(t0 + 6100);
    // From bar 3 on, the take loops: its hits at 4000, 4500, 6000, 6500 (no gap after the take).
    const take = (i: number) => r.voices[i].filter((v) => v.lane === t && v.at - t0 >= 3500).map((v) => v.at - t0);
    expect(take(0).filter((x) => x < 6600)).toEqual([4000, 4500, 6000, 6500]);
    expect(take(1).filter((x) => x < 6600)).toEqual([4000, 4500, 6000, 6500]); // and on the other board
    expect(A.trackState(t).playing).toBe(id);
    void B;
  });
});

