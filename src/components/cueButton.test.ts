import { describe, expect, it } from "vitest";
import type { Deck } from "@htl";
import type { Intent } from "@htl/room/protocol";
import { cueDown, cueUp, playOverCue } from "./cueButton";
import { quantizedHotCue, quantizedTogglePlay } from "./quantizedTransport";

// The CUE button's rules, from the rekordbox 7.2.18 manual p.160, the DDJ-FLX4 manual p.19 and the
// CDJ-3000 manual pp.51-52 (operator, 2026-11-15: "use the cue to trigger the mark over and over
// during pause and not have to begin the song").
function fakeDeck(over: Partial<{ pos: number; cue: number; playing: boolean; snap: (t: number) => number }> = {}) {
  const snap = over.snap ?? ((t: number) => t);
  const d = {
    pos: over.pos ?? 10,
    cuePoint: over.cue ?? 10,
    playing: over.playing ?? false,
    anchor: null as null | { pos: number; wasPlaying: boolean },
    log: [] as string[],
    position() { return this.pos; },
    seek(t: number) { this.pos = t; },
    pause() { this.playing = false; this.log.push("pause"); },
    play() { this.playing = true; },
    cancelQuantized() {},
    leaveLoopFor() { return false; },
    setCue() { this.cuePoint = snap(this.pos); this.log.push(`set ${this.cuePoint}`); },
    get previewing() { return this.anchor != null; },
    previewHold(p: number) { this.anchor = { pos: this.pos, wasPlaying: this.playing }; this.pos = p; this.playing = true; this.log.push("hold"); },
    previewRelease() { const a = this.anchor; this.anchor = null; if (a && !a.wasPlaying) { this.playing = false; this.pos = a.pos; } this.log.push("release"); },
    previewCommit() { this.anchor = null; this.log.push("commit"); },
    get quantizePending() { return false; },
    togglePlay() { this.playing = !this.playing; },
  };
  return d;
}
const D = (d: ReturnType<typeof fakeDeck>) => d as unknown as Deck;
const sink = () => {
  const out: Intent[] = [];
  return { out, emit: (i: Intent) => void out.push(i) };
};

describe("CUE, as rekordbox and the FLX4 define it", () => {
  it("PLAYING: back to the mark and PAUSE (Back Cue), and the session hears a pause at the mark", () => {
    const d = fakeDeck({ pos: 42, cue: 10, playing: true });
    const { out, emit } = sink();
    cueDown(D(d), "A", emit);
    expect(d.playing).toBe(false);
    expect(d.pos).toBe(10);
    expect(out).toEqual([{ kind: "transport", deck: "A", action: "pause", position: 10 }]);
  });

  it("PAUSED elsewhere: sets the mark there and does not play", () => {
    const d = fakeDeck({ pos: 33.3, cue: 10 });
    const { out, emit } = sink();
    cueDown(D(d), "A", emit);
    expect(d.cuePoint).toBe(33.3);
    expect(d.playing).toBe(false);
    expect(out[0]).toEqual({ kind: "cue", deck: "A", position: 33.3 });
  });

  it("a grid-snapped set puts the head ON the new mark, so the next press previews from exactly it", () => {
    const d = fakeDeck({ pos: 33.3, cue: 10, snap: (t) => Math.round(t) });
    cueDown(D(d), "A", sink().emit);
    expect(d.cuePoint).toBe(33);
    expect(d.pos).toBe(33);
  });

  it("PAUSED on the mark: plays while held, the release returns to the mark and pauses", () => {
    const d = fakeDeck({ pos: 10, cue: 10 });
    cueDown(D(d), "A", sink().emit);
    expect(d.playing).toBe(true);
    d.pos = 11.7; // it played on while held
    cueUp(D(d), "A", sink().emit);
    expect(d.playing).toBe(false);
    expect(d.pos).toBe(10);
  });

  it("taps on the mark play a burst EVERY time, never re-setting the mark (cue drumming)", () => {
    const d = fakeDeck({ pos: 10, cue: 10 });
    for (let i = 0; i < 4; i++) {
      cueDown(D(d), "A", sink().emit);
      d.pos += 0.2;
      cueUp(D(d), "A", sink().emit);
    }
    expect(d.log).toEqual(["hold", "release", "hold", "release", "hold", "release", "hold", "release"]);
    expect(d.cuePoint).toBe(10);
    expect(d.pos).toBe(10);
  });

  it("PLAY while CUE is held keeps playing after the release", () => {
    const d = fakeDeck({ pos: 10, cue: 10 });
    const { out, emit } = sink();
    cueDown(D(d), "A", emit);
    d.pos = 12;
    quantizedTogglePlay(D(d), "A", emit);
    cueUp(D(d), "A", emit);
    expect(d.playing).toBe(true);
    expect(d.pos).toBe(12);
    expect(out.at(-1)).toEqual({ kind: "transport", deck: "A", action: "play", position: 12 });
    expect(playOverCue(D(d), "A", emit)).toBe(false); // nothing held any more
  });

  it("a repeat press while held does nothing", () => {
    const d = fakeDeck({ pos: 10, cue: 10 });
    cueDown(D(d), "A", sink().emit);
    cueDown(D(d), "A", sink().emit);
    expect(d.log).toEqual(["hold"]);
  });

  it("SHIFT + CUE goes to the start of the track", () => {
    const d = fakeDeck({ pos: 42, cue: 10 });
    const { out, emit } = sink();
    cueDown(D(d), "A", emit, true);
    expect(d.pos).toBe(0);
    expect(out).toEqual([{ kind: "transport", deck: "A", action: "seek", position: 0 }]);
  });
});

describe("a hot cue plays from its mark on every press, paused or not (operator, 2026-11-15)", () => {
  function hotDeck() {
    const d = {
      pos: 50, playing: false, hotCues: [12, null] as (number | null)[], hotLoops: [null, null],
      hotCue(i: number) { const c = this.hotCues[i]; if (c == null) this.hotCues[i] = this.pos; else this.pos = c; },
      play() { this.playing = true; },
      position() { return this.pos; },
      loop: null, loopState: () => ({ loop: null, inPoint: null }),
    };
    return d;
  }
  it("paused: the press jumps AND plays, so every tap restarts from the mark", () => {
    const d = hotDeck();
    const { out, emit } = sink();
    for (let k = 0; k < 3; k++) {
      quantizedHotCue(d as unknown as Deck, "A", 0, emit);
      expect(d.pos).toBe(12);
      expect(d.playing).toBe(true);
      d.playing = false; d.pos = 15; // whatever happens between taps
    }
    expect(out.filter((i) => i.kind === "transport" && i.action === "play").length).toBe(3);
  });
  it("an empty slot only stores; it does not start the deck", () => {
    const d = hotDeck();
    quantizedHotCue(d as unknown as Deck, "A", 1, sink().emit);
    expect(d.hotCues[1]).toBe(50);
    expect(d.playing).toBe(false);
  });
});
