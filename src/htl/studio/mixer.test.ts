import { describe, expect, it } from "vitest";
import { fingerprint, laneLevels, type LaneView, type Op } from "./arrangement";
import { renderSong, type RenderContext } from "./render";
import { PLAY_LEAD_MS, Studio } from "./studio";

// THE TRACK MIXER (step 4, operator order 680f383b): level, pan, mute, solo per track. Song data —
// the room hears the same mix — applied on a per-track strip live, and by the export.

const BAR = 3840;
const SRC = { videoId: "terraBeppin", start: 30, end: 32 };

function rig(n = 1, latency = 40) {
  let now = 1000;
  const wakes: (() => void)[] = [];
  const inflight: { at: number; to: Studio; ops: Op[] }[] = [];
  const voices: { at: number; lane: string }[][] = [];
  const boards: Studio[] = [];
  for (let i = 0; i < n; i++) {
    const vs: { at: number; lane: string }[] = [];
    voices.push(vs);
    const s: Studio = new Studio({
      nowServerMs: () => now,
      stampMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playBuffer: (_b, at, _o, _d, _r, _g, lane) => void vs.push({ at: Math.round(at * 1000), lane }),
      voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer,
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
    voices,
    get now() {
      return now;
    },
  };
}

const lane = (id: string, v: Partial<LaneView> = {}): LaneView => ({ id, name: id, order: 0, gain: 1, pan: 0, mute: false, solo: false, play: null, autoGain: null, autoOff: false, autoPan: null, autoPanOff: false, out: "master", ...v });

describe("laneLevels — what each track actually sounds at", () => {
  it("level and pan as set; MUTE silences", () => {
    const m = laneLevels([lane("a", { gain: 0.5, pan: -0.3 }), lane("b", { mute: true })]);
    expect(m.get("a")).toEqual({ gain: 0.5, pan: -0.3 });
    expect(m.get("b")!.gain).toBe(0);
  });
  it("SOLO silences every track that is not soloed; a soloed track that is also muted stays muted", () => {
    const m = laneLevels([lane("a", { solo: true }), lane("b"), lane("c", { solo: true, mute: true })]);
    expect([m.get("a")!.gain, m.get("b")!.gain, m.get("c")!.gain]).toEqual([1, 0, 0]);
  });
});

describe("the mixer in the song", () => {
  it("a new track is at unity, centre, unmuted; settings are clamped", () => {
    const [s] = rig().boards;
    const id = s.addLane("drums");
    expect(s.lanes[0]).toMatchObject({ gain: 1, pan: 0, mute: false, solo: false });
    s.setLaneMix(id, { gain: 9, pan: -4 });
    expect(s.lanes[0]).toMatchObject({ gain: 1.5, pan: -1 });
  });

  it("every voice goes through its TRACK's strip (playBuffer gets the lane)", () => {
    const r = rig();
    const [s] = r.boards;
    const a = s.addLane("a");
    const b = s.addLane("b");
    s.placeRegion(a, 0, SRC, 120);
    s.placeRegion(b, 0, SRC, 120);
    s.play();
    r.at(r.now + PLAY_LEAD_MS + 50);
    expect(r.voices[0].map((v) => v.lane).sort()).toEqual([a, b].sort());
  });

  it("★ a fader DRAG is one undo (same gesture key), back to where it started", () => {
    const r = rig();
    const [s] = r.boards;
    const id = s.addLane("a");
    for (let k = 1; k <= 10; k++) {
      s.setLaneMix(id, { gain: 1 - k * 0.05 }, `mix:${id}:gain`);
      r.at(r.now + 30);
    }
    s.setLaneMix(id, { mute: true }); // a different gesture
    s.undo();
    expect(s.lanes[0]).toMatchObject({ mute: false, gain: 0.5 });
    s.undo();
    expect(s.lanes[0].gain).toBe(1);
    s.undo(); // the track itself
    expect(s.lanes).toHaveLength(0);
  });

  it("delete a track with its clips; one undo brings them all back", () => {
    const [s] = rig().boards;
    const id = s.addLane("a");
    s.placeRegion(id, 0, SRC, 120);
    s.placeRegion(id, BAR, SRC, 120);
    s.arm(id);
    s.removeLane(id);
    expect([s.lanes.length, s.blocks.length, s.armed]).toEqual([0, 0, null]);
    s.undo();
    expect([s.lanes.length, s.blocks.length]).toEqual([1, 2]);
  });

  it("rename (trimmed, never empty)", () => {
    const [s] = rig().boards;
    const id = s.addLane("a");
    s.renameLane(id, "  Hard Cocktail drums  ");
    s.renameLane(id, "   ");
    expect(s.lanes[0].name).toBe("Hard Cocktail drums");
  });

  it("★ multiplayer: one board's mix is the room's mix", () => {
    const r = rig(2, 40);
    const [a, b] = r.boards;
    const id = a.addLane("drums");
    a.setLaneMix(id, { gain: 0.7, pan: 0.25, solo: true });
    r.at(r.now + 100);
    expect(fingerprint(b.doc)).toBe(fingerprint(a.doc));
    expect(b.lanes[0]).toMatchObject({ gain: 0.7, pan: 0.25, solo: true });
  });
});

describe("the export renders the mix", () => {
  it("level and pan on each track's strip; a muted (or un-soloed) track is left out", async () => {
    const [s] = rig().boards;
    const a = s.addLane("a");
    const b = s.addLane("b");
    const c = s.addLane("c");
    s.placeRegion(a, 0, SRC, 120);
    s.placeRegion(b, 0, SRC, 120);
    s.placeRegion(c, 0, SRC, 120);
    s.setLaneMix(a, { gain: 0.5, pan: -1 });
    s.setLaneMix(b, { mute: true });
    const strips: { gain: number; pan?: number }[] = [];
    let sources = 0;
    const node = (extra: object) => ({ connect: (x: unknown) => x, ...extra });
    const ctx: RenderContext = {
      destination: {} as AudioNode,
      createGain: () => {
        const g = node({ gain: { value: 1 } }) as unknown as GainNode;
        strips.push(g.gain as unknown as { gain: number });
        return g;
      },
      createStereoPanner: () => node({ pan: { value: 0 } }) as unknown as StereoPannerNode,
      createBufferSource: () => (sources++, node({ buffer: null, playbackRate: { value: 1 }, start: () => {} }) as unknown as AudioBufferSourceNode),
      startRendering: async () => ({}) as AudioBuffer,
    };
    await renderSong({ blocks: s.blocks, clock: s.clock, bpm: 120, mix: laneLevels(s.lanes), voiceOf: (src) => ({ duration: src.end - src.start }) as unknown as AudioBuffer, makeContext: () => ctx });
    expect(sources).toBe(2); // b is muted: not rendered at all
    expect(strips.map((g) => (g as unknown as { value: number }).value)).toContain(0.5);
  });
});
