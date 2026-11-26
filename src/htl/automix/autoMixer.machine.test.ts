import { describe, test, expect, afterEach } from "vitest";
// STATE-MACHINE HARNESS for the AutoMixer. The pure helpers (decideLive/radioSeedSet/barsToSeconds)
// are unit-tested in autoMixer.test.ts; THIS file drives the whole tick() loop through a fake
// engine + queue and asserts the phase PATH and — the bug class the user hit — that liveId always
// follows the deck actually producing audio, never stranding on a deck nobody is hearing. It needs
// no AudioContext/DOM: the engine is reached only through injected deps, all faked here.
import { AutoMixer, type AutoMixerDeps } from "./autoMixer";
import type { AudioEngine, DeckId } from "../audio";
import type { MixQueue } from "./queue";
import type { TrackMeta } from "../library/types";
import type { AutoMixPhase, EnergyArc } from "./types";
import { gpuHeld } from "../stems/gpuQueue";

// ── fakes ──────────────────────────────────────────────────────────────────────────────────────

// Build a structurally-valid beatgrid so computeMixOut/computeMixIn/nearestBeat have real beats.
function mkGrid(bpm: number, dur: number): Record<string, unknown> {
  const beats: number[] = [];
  const spb = 60 / bpm;
  for (let t = 0; t < dur; t += spb) beats.push(t);
  return { bpm, firstBeat: 0, firstSound: 0, lastSound: dur * 0.95, beats, downbeat: 0 };
}

function mkTrack(videoId: string): TrackMeta {
  return { videoId, title: videoId, artist: "", duration: 0, thumbnail: null, views: null };
}

interface Setup {
  duration: number;
  bpm: number;
  hasStems: boolean;
  phrases?: number[]; // section starts (s) and their labels — song structure, for planning
  labels?: string[];
}

class FakeDeck {
  playing = false;
  // The platter: a hand on it stops the transport (playing=false) while jogReturnsToPlay says the
  // deck plays again on release — the state the mixer must not mistake for a stop.
  rate = 1;
  jogging = false;
  jogReturnsToPlay = false;
  grab(): void {
    this.jogReturnsToPlay = this.playing;
    this.jogging = true;
    this.playing = false;
  }
  release(): void {
    this.jogging = false;
    if (this.jogReturnsToPlay) this.playing = true;
    this.jogReturnsToPlay = false;
  }
  duration = 0;
  hasStems = false;
  keylock = true;
  effectiveBpm: number | undefined;
  beatgrid: Record<string, unknown> | null = null;
  private pos = 0;
  // DSP setters are no-ops we just record loosely (the blend math is ear-tested, not asserted here).
  tempo = 0;
  position(): number {
    return this.pos;
  }
  setPos(t: number): void {
    this.pos = t;
  }
  play(): void {
    this.playing = true;
  }
  pause(): void {
    this.playing = false;
  }
  seek(t: number): void {
    this.pos = t;
  }
  setTempo(v: number): void {
    this.tempo = v;
  }
  setPitch(): void {}
  keylockPinnedOff = false;
  setKeylock(v: boolean): void {
    this.keylock = v;
  }
  setKeylockPinnedOff(on: boolean): void {
    this.keylockPinnedOff = on;
    if (on) this.keylock = false;
  }
  // The low EQ IS recorded: a cue kills it, and a cue that is abandoned must give it back.
  eqLowDb = 0;
  setEqLow(db: number): void {
    this.eqLowDb = db;
  }
  setEqHigh(): void {}
  setFilter(): void {}
  // Stem gains ARE recorded — the stem race asserts that a degrade actually hands them back.
  stemGains: Record<string, number> = {};
  setStemGain(name: string, v: number): void {
    this.stemGains[name] = v;
  }
  resetEq(): void {
    this.eqLowDb = 0;
  }
  stemResets = 0;
  resetStems(): void {
    this.stemResets++;
    this.stemGains = {};
  }

  // ── gain staging ──
  loudness = 0.14; // the reference level, so an untouched deck needs no correction
  trim = 1;
  setTrim(g: number): void {
    this.trim = g;
  }

  // ── loops ──
  loopBeats = 0;
  /** A real loop region (the rig wraps the playhead inside it while autoAdvance runs). */
  loop: { active: boolean; start: number; end: number } | null = null;
  setBeatLoop(b: number): void {
    this.loopBeats = b;
  }
  exitLoop(): void {
    this.loopBeats = 0;
    this.loop = null;
  }
  spinbacks = 0;
  spinback(): void {
    this.spinbacks++;
  }
  cues = new Set<number>();
  slotIsSet(i: number): boolean {
    return this.cues.has(i);
  }
  hotCue(i: number): void {
    this.cues.add(i);
  }

  // ── a minimal FX rack: enough to build, find and route a stem chain ──
  rack = new FakeRack();
  addFxChain(name: string, stems = 0) {
    return this.rack.addChain(`c${this.rack.seq++}`, name, stems);
  }
  removeFxChain(id: string): boolean {
    return this.rack.removeChain(id);
  }
  setFxChainStems(id: string, stems: number): void {
    const c = this.rack.chain(id);
    if (c) c.stems = stems;
  }
  addFxTo(chainId: string, kind: string) {
    const c = this.rack.chain(chainId);
    if (!c || c.devices.some((d) => d.kind === kind)) return null;
    const d = mkDev(kind);
    c.devices.push(d);
    return d;
  }
}

interface FakeDev {
  kind: string;
  bypassed: boolean;
  params: Record<string, number>;
  setBypass(b: boolean, hard?: boolean): void;
  setParam(k: string, v: number): void;
  getParam(k: string): number;
  snapshotParams(): Record<string, number>;
}

function mkDev(kind: string): FakeDev {
  const d: FakeDev = {
    kind,
    bypassed: true, // the permanent bank sits DORMANT until thrown — same as the real rack
    params: { mix: 0.25 },
    setBypass(b) {
      d.bypassed = b;
    },
    setParam(k, v) {
      d.params[k] = v;
    },
    getParam(k) {
      return d.params[k] ?? 0;
    },
    snapshotParams: () => ({ ...d.params }),
  };
  return d;
}

interface FakeChain { id: string; name: string; stems: number; devices: FakeDev[]; master?: boolean }

class FakeRack {
  seq = 0;
  // Mirrors Deck.PERMANENT_KINDS: the whole pad-FX bank is always resident on the master chain.
  chains: FakeChain[] = [
    {
      id: "master",
      name: "MASTER",
      stems: 0,
      devices: ["eq", "delay", "reverb", "saturator", "crush", "mod", "gate", "noise", "comp"].map(mkDev),
      master: true,
    },
  ];
  device(addr: { chain: string; kind: string }): FakeDev | undefined {
    return this.chain(addr.chain)?.devices.find((d) => d.kind === addr.kind);
  }
  get chainList(): readonly FakeChain[] {
    return this.chains;
  }
  get allDevices() {
    return this.chains.flatMap((c) => c.devices);
  }
  chain(id: string): FakeChain | undefined {
    return this.chains.find((c) => c.id === id);
  }
  addChain(id: string, name: string, stems: number): FakeChain {
    const c: FakeChain = { id, name, stems, devices: [] };
    // Same one-owner partition the real rack enforces.
    for (const o of this.chains) if (!o.master) o.stems &= ~stems;
    this.chains.splice(this.chains.length - 1, 0, c);
    return c;
  }
  removeChain(id: string): boolean {
    const i = this.chains.findIndex((c) => c.id === id && !c.master);
    if (i < 0) return false;
    this.chains.splice(i, 1);
    return true;
  }
}

class FakeEngine {
  A = new FakeDeck();
  B = new FakeDeck();
  private syncSlave: Record<DeckId, boolean> = { A: false, B: false };
  private keySlave: Record<DeckId, boolean> = { A: false, B: false };
  deck(id: DeckId): FakeDeck {
    return id === "A" ? this.A : this.B;
  }
  syncRole(id: DeckId): string {
    return this.syncSlave[id] ? "slave" : "off";
  }
  keyRole(id: DeckId): string {
    return this.keySlave[id] ? "slave" : "off";
  }
  toggleSync(id: DeckId): void {
    this.syncSlave[id] = !this.syncSlave[id];
  }
  toggleKey(id: DeckId): void {
    this.keySlave[id] = !this.keySlave[id];
  }
  // The glide toggles this so SYNC drops its rubato feed-forward during a commanded tempo ramp.
  commandedRamp = false;
  setCommandedRamp(on: boolean): void {
    this.commandedRamp = on;
  }
}

// Minimal MixQueue: an ordered `upcoming` list + a `current`. ensureNext/peekNext read the head;
// advance pops it. No network — radio fill is irrelevant to the state-machine path under test.
class FakeQueue {
  upcoming: TrackMeta[] = [];
  current: TrackMeta | null = null;
  // The real MixQueue carries the arc, and startMix reads it to shape the gesture. Missing here,
  // `queue.arc` would be undefined and every shaped branch would silently take the neutral path —
  // a suite green for the wrong reason.
  arc: EnergyArc = "ride";
  removed: string[] = [];
  reseeds = 0;
  advance(): TrackMeta | null {
    const n = this.upcoming.shift() ?? null;
    if (n) this.current = n;
    return n;
  }
  peekNext(): TrackMeta | null {
    return this.upcoming[0] ?? null;
  }
  getCurrent(): TrackMeta | null {
    return this.current;
  }
  setCurrent(t: TrackMeta | null): boolean {
    this.current = t;
    const queued = !!t && this.upcoming.some((x) => x.videoId === t.videoId);
    if (queued) this.upcoming = this.upcoming.filter((x) => x.videoId !== t!.videoId);
    return queued;
  }
  // A real ensureNext can be a network round trip; >0 makes it one, to expose re-entrancy.
  ensureDelayMs = 0;
  playlistEnded = false;
  filling = false;
  isFilling(): boolean {
    return this.filling;
  }
  async ensureNext(): Promise<TrackMeta | null> {
    if (this.ensureDelayMs) await new Promise((r) => setTimeout(r, this.ensureDelayMs));
    return this.upcoming[0] ?? null;
  }
  reseedRadio(): void {
    this.reseeds++;
  }
  enqueued: string[] = []; // videoIds put at the front by enqueueNext (the user's own picks)
  enqueueNext(t: TrackMeta): void {
    this.enqueued.push(t.videoId);
    this.upcoming = [t, ...this.upcoming.filter((x) => x.videoId !== t.videoId)];
  }
  remove(videoId: string): void {
    this.removed.push(videoId);
    this.upcoming = this.upcoming.filter((t) => t.videoId !== videoId);
  }
}

// Every Rig registers itself so afterEach can shut it down. The mixer holds a PROCESS-WIDE
// resource across a transition (the GPU quiet window — see stems/gpuQueue), and most tests here
// stop mid-transition on purpose. In the app that is fine: one mixer, alive for the session. In a
// test file it means each abandoned rig leaves its hold up, and the count only ever climbs — so
// the later tests that assert on gpuHeld() would read every earlier test's litter.
const rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs) r.mixer.disable();
  rigs.length = 0;
});

class Rig {
  engine = new FakeEngine();
  perf: "subtle" | "standard" | "showy";
  autoFx = { stem: "vocals" as "vocals" | "other" | "drums" | "bass", seeded: false };
  queue = new FakeQueue();
  mixer: AutoMixer;
  nowMs = 0;
  xfade = -1;
  autoAdvance = false; // advance playing decks' position each tick (playback simulation)
  deckTracks: Record<DeckId, TrackMeta | null> = { A: null, B: null };
  setups = new Map<string, Setup>();
  failLoads = new Set<string>(); // videoIds whose load resolves but never LANDS (un-loadable)
  stemsPending = new Set<DeckId>(); // decks whose separation is still in flight
  liveHist: (DeckId | null)[] = [];
  phaseHist: AutoMixPhase[] = [];
  warmed: string[] = []; // videoIds handed to warmStems, in order
  gpuHeldHist: boolean[] = []; // gpuHeld() sampled after each tick, alongside phaseHist

  constructor(perf: "subtle" | "standard" | "showy" = "standard") {
    this.perf = perf;
    const deps: AutoMixerDeps = {
      engine: this.engine as unknown as AudioEngine,
      queue: this.queue as unknown as MixQueue,
      loadDeck: async (id, track) => {
        // Mirrors loadTrackToDeck: resolves even on failure. A failLoads track does NOT land.
        if (this.failLoads.has(track.videoId)) return;
        this.deckTracks[id] = track;
        this.applySetup(id, track.videoId);
        this.engine.deck(id).setPos(0);
      },
      deckTrack: (id) => this.deckTracks[id],
      applyCrossfade: (x) => {
        this.xfade = x;
      },
      getCrossfade: () => this.xfade,
      now: () => this.nowMs,
      stemsPending: (id) => this.stemsPending.has(id),
      performance: () => this.perf,
      autoFx: () => this.autoFx,
      onAutoFxSeeded: () => {
        this.autoFx = { ...this.autoFx, seeded: true };
      },
      warmStems: (vid) => {
        this.warmed.push(vid);
      },
      onChange: () => {},
    };
    this.mixer = new AutoMixer(deps);
    rigs.push(this);
  }

  private applySetup(id: DeckId, videoId: string): void {
    const s = this.setups.get(videoId);
    if (!s) return;
    const d = this.engine.deck(id);
    d.duration = s.duration;
    d.hasStems = s.hasStems;
    d.effectiveBpm = s.bpm;
    d.beatgrid = mkGrid(s.bpm, s.duration);
    if (s.phrases) {
      d.beatgrid.phrases = s.phrases;
      d.beatgrid.phraseLabels = s.labels ?? [];
    }
  }

  setup(videoId: string, s: Setup): void {
    this.setups.set(videoId, s);
  }

  // Simulate the USER (or UI) loading + starting a deck directly — the manual input the mixer
  // must reconcile against, bypassing the mixer entirely.
  loadAndPlay(id: DeckId, track: TrackMeta): void {
    this.deckTracks[id] = track;
    this.applySetup(id, track.videoId);
    this.engine.deck(id).play();
  }

  pause(id: DeckId): void {
    this.engine.deck(id).pause();
  }
  setPos(id: DeckId, t: number): void {
    this.engine.deck(id).setPos(t);
  }

  async tick(dtMs = 150): Promise<void> {
    this.nowMs += dtMs;
    if (this.autoAdvance) {
      for (const id of ["A", "B"] as DeckId[]) {
        const d = this.engine.deck(id);
        if (d.playing) {
          let p = d.position() + dtMs / 1000;
          const L = d.loop;
          if (L?.active && p >= L.end) p = L.start + ((p - L.start) % (L.end - L.start));
          d.setPos(p);
        }
      }
    }
    await this.mixer.tick();
    // tick() fires preload/advance/fill as `void`-ed promises; drain them so their loads land
    // before we assert (a single macrotask boundary flushes all chained microtasks).
    await new Promise((r) => setTimeout(r, 0));
    const s = this.mixer.getStatus();
    this.liveHist.push(s.liveDeck);
    this.phaseHist.push(s.phase);
    this.gpuHeldHist.push(gpuHeld());
  }

  get live(): DeckId | null {
    return this.mixer.getStatus().liveDeck;
  }
  get phase(): AutoMixPhase {
    return this.mixer.getStatus().phase;
  }
}

// ── tests ──────────────────────────────────────────────────────────────────────────────────────

describe("AutoMixer machine — adoption & reconcile", () => {
  test("kickoff: both decks empty + a queued track → loads A, plays it, arms", async () => {
    const r = new Rig();
    const t1 = mkTrack("t1");
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.queue.upcoming = [t1];
    r.mixer.enable();
    await r.tick();
    expect(r.deckTracks.A).toBe(t1);
    expect(r.engine.A.playing).toBe(true);
    expect(r.live).toBe("A");
    expect(r.phase).not.toBe("idle");
  });

  test("adopts the deck already playing when enabled", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.mixer.enable();
    await r.tick();
    expect(r.live).toBe("A");
  });

  test("THE BUG: armed on A, user starts deck B → liveId follows B, never strands on A", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.mixer.enable();
    await r.tick();
    expect(r.live).toBe("A");

    // User drops a track on B and starts it (now BOTH play). Pre-fix this stayed "A" and stalled.
    r.loadAndPlay("B", mkTrack("t2"));
    await r.tick();
    expect(r.live).toBe("B");

    // And it STAYS on B across further ticks — no flip-back, no stall till A ends.
    await r.tick();
    await r.tick();
    expect(r.live).toBe("B");
  });

  test("symmetric: live on B, user starts deck A → follows A", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("B", mkTrack("t2"));
    r.mixer.enable();
    await r.tick();
    expect(r.live).toBe("B");
    r.loadAndPlay("A", mkTrack("t1"));
    await r.tick();
    expect(r.live).toBe("A");
  });

  test("recovery: live on A, A stops while B plays → follows B", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.mixer.enable();
    await r.tick();
    r.loadAndPlay("B", mkTrack("t2"));
    r.pause("A"); // user kills the old deck
    await r.tick();
    expect(r.live).toBe("B");
  });

  test("a PAUSE is not a skip: holds the live deck, never auto-advances the queue", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    await r.tick();
    r.pause("A");
    r.setPos("A", 10); // mid-track, NOT near the musical end
    await r.tick();
    await r.tick();
    expect(r.live).toBe("A"); // still the live deck — a pause holds, never skips
    expect(r.engine.B.playing).toBe(false); // the idle deck was NOT auto-started
    expect(r.queue.upcoming).toEqual([t2]); // queue not advanced/consumed
    expect(r.queue.current?.videoId).toBe("t1"); // "now playing" unchanged
    // (deckTracks.B MAY hold t2 here — that's the eager preload decoding ahead, not a skip.)
  });

  test("natural end → autoplay-continues onto the free deck", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    await r.tick();
    // A reaches its musical end (past lastSound) and stops.
    r.pause("A");
    r.setPos("A", 99);
    await r.tick();
    expect(r.deckTracks.B).toBe(t2);
    expect(r.engine.B.playing).toBe(true);
    expect(r.live).toBe("B");
    expect(r.queue.upcoming).toEqual([]); // consumed
  });

  test("un-loadable next track is dropped from the queue after MAX_LOAD_FAILS, not retried forever", async () => {
    const r = new Rig();
    const bad = mkTrack("bad");
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [bad];
    r.failLoads.add("bad"); // load resolves but never lands
    r.mixer.enable();
    // Eager preload keeps trying to put `bad` on the idle deck; after 2 non-landings it's dropped.
    for (let i = 0; i < 5; i++) await r.tick();
    expect(r.queue.removed).toContain("bad");
    expect(r.deckTracks.B).toBeNull(); // never falsely latched as loaded
  });
});

describe("AutoMixer machine — full transition path", () => {
  test("armed → preload → cueing → mixing → settle, with liveId flipping A → B", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.autoAdvance = true; // let playback drive the deck toward its mix-out
    r.mixer.enable();

    // Drive until the transition completes (back to armed with B live), or bail after a generous cap.
    let settledOnB = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500); // dt capped at 0.5s in tick(); fewer iterations
      if (r.live === "B" && r.phase === "armed") {
        settledOnB = true;
        break;
      }
    }

    expect(settledOnB).toBe(true);
    // The whole phase path was actually traversed — not a shortcut.
    expect(r.phaseHist).toContain("preload");
    expect(r.phaseHist).toContain("cueing");
    expect(r.phaseHist).toContain("mixing");
    // The incoming deck is now the live one, playing its own track.
    expect(r.live).toBe("B");
    expect(r.engine.B.playing).toBe(true);
    expect(r.deckTracks.B).toBe(t2);
    expect(r.engine.A.playing).toBe(false); // outgoing paused at settle
  });

  // ★ operator, 2026-11-10: a looping outgoing deck "never transitions … 3. 2. 1. 3. 2. 1". A loop
  // that ends at or before the planned exit wraps the playhead back before it ever gets there.
  test("an outgoing deck looping SHORT of the mix point still transitions (at the loop's end)", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    // Let it plan and cue, then catch A in a 2 s loop that ends just short of the exit.
    let mixOut: number | null = null;
    for (let i = 0; i < 40 && mixOut == null; i++) {
      await r.tick();
      mixOut = r.mixer.getStatus().mixOutTime;
    }
    expect(mixOut).not.toBeNull();
    const end = (mixOut as number) - 0.05;
    r.engine.A.loop = { active: true, start: end - 2, end };
    r.setPos("A", end - 1.5);
    r.autoAdvance = true;
    const counts: number[] = [];
    let mixed = false;
    for (let i = 0; i < 200 && !mixed; i++) {
      await r.tick(100);
      const c = r.mixer.getStatus().countdownSec;
      if (r.phase === "cueing" && c != null) counts.push(c);
      if (r.phaseHist.includes("mixing")) mixed = true;
    }
    expect(mixed).toBe(true);
    // and the countdown pointed at the loop's end, so it never read more than the loop's 2 s
    expect(Math.max(...counts)).toBeLessThanOrEqual(2.1);
  });

  // ★ operator, 2026-11-10, still "3 2 1" forever: the loop sat FAR before the mix point, so the
  // playhead never got within the armed phase's lead of it and the mix never even started cueing.
  test("a loop FAR before the mix point (beyond the armed lead) still transitions, and the deck leaves the loop", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 120, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    let mixOut: number | null = null;
    for (let i = 0; i < 40 && mixOut == null; i++) {
      await r.tick();
      mixOut = r.mixer.getStatus().mixOutTime;
    }
    expect(mixOut).not.toBeNull();
    const end = (mixOut as number) - 40; // far outside any lead
    r.engine.A.loop = { active: true, start: end - 2, end };
    r.setPos("A", end - 1.5);
    r.autoAdvance = true;
    let mixed = false;
    for (let i = 0; i < 400 && !mixed; i++) {
      await r.tick(100);
      if (r.phaseHist.includes("mixing")) mixed = true;
    }
    expect(mixed).toBe(true);
    expect(r.engine.A.loop).toBeNull(); // it left the loop to mix out
  });

  // ★ operator, 2026-11-14: "the timer reset after a transition has begun breaks when it loops".
  // Every bar of a transition (bass swap, cut, freeze, the end) waited for the outgoing PLAYHEAD to
  // reach a bar line counted from the mix point. A deck looping during the mix (the DJ's loop, or
  // the mashup's own 4-bar hold) wraps back before those bar lines forever, so the moments never
  // came. They are counted in the outgoing's own elapsed track time while it loops.
  const runMix = async (setupLoop: (r: Rig, mixOut: number) => void, loopDuringMix = false) => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 120, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 120, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    let mixOut: number | null = null;
    for (let i = 0; i < 40 && mixOut == null; i++) {
      await r.tick();
      mixOut = r.mixer.getStatus().mixOutTime;
    }
    expect(mixOut).not.toBeNull();
    r.autoAdvance = true;
    if (!loopDuringMix) setupLoop(r, mixOut as number);
    else r.setPos("A", (mixOut as number) - 1.5);
    const mixCounts: number[] = [];
    let looped = false;
    let settled = false;
    for (let i = 0; i < 1200 && !settled; i++) {
      await r.tick(100);
      if (loopDuringMix && !looped && r.phase === "mixing") {
        setupLoop(r, mixOut as number);
        looped = true;
      }
      const c = r.mixer.getStatus().countdownSec;
      if (r.phase === "mixing" && c != null) mixCounts.push(c);
      if (r.phaseHist.includes("mixing") && r.live === "B" && r.phase !== "mixing") settled = true;
    }
    return { r, mixCounts, settled };
  };


  // ★ operator, 2026-11-14 ("a textbook race condition"): closing a loop by hand (OUT jumps the
  // playhead back to IN) read as the loop wrapping at the exit, and the mix started seconds early.
  test("closing a loop by hand (OUT jumps back to IN) does not start the mix; the loop's real wrap does", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 120, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 120, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    let m: number | null = null;
    for (let i = 0; i < 40 && m == null; i++) {
      await r.tick();
      m = r.mixer.getStatus().mixOutTime;
    }
    const M = m as number;
    r.autoAdvance = true;
    // play toward the exit (the plan settles its exact mix point while cueing), stopping inside
    // the last 1.5 s before it — the second half of the loop-to-be
    r.setPos("A", M - 8);
    let cur = M;
    for (let i = 0; i < 80; i++) {
      await r.tick(100);
      cur = r.mixer.getStatus().mixOutTime ?? cur;
      if (r.phase === "cueing" && r.engine.A.position() >= cur - 1.5) break;
    }
    expect(r.phaseHist).not.toContain("mixing");
    // OUT: the loop [cur-4, cur] closes and the playhead jumps back to its IN
    r.engine.A.loop = { active: true, start: cur - 4, end: cur };
    r.setPos("A", cur - 4);
    await r.tick(100);
    await r.tick(100);
    expect(r.phaseHist).not.toContain("mixing"); // the jump was the hand, not the exit
    // the loop comes round for real: now it mixes
    let mixed = false;
    for (let i = 0; i < 80 && !mixed; i++) {
      await r.tick(100);
      mixed = r.phaseHist.includes("mixing");
    }
    expect(mixed).toBe(true);
  });

  test("a loop STRADDLING the mix point: the mix starts and runs to the end while the outgoing loops", async () => {
    const { r, mixCounts, settled } = await runMix((r, m) => {
      r.engine.A.loop = { active: true, start: m - 1, end: m + 1 }; // 2 s loop across the exit
      r.setPos("A", m - 0.8);
    });
    expect(r.phaseHist).toContain("mixing");
    expect(settled).toBe(true);
    // the blend's countdown only ever goes down
    for (let i = 1; i < mixCounts.length; i++) expect(mixCounts[i]).toBeLessThanOrEqual(mixCounts[i - 1] + 1e-6);
  });

  test("a loop taken DURING the mix does not stall the transition or rewind its countdown", async () => {
    const { mixCounts, settled } = await runMix((r) => {
      const p = r.engine.A.position();
      r.engine.A.loop = { active: true, start: p, end: p + 1 }; // a 2-beat loop right now
    }, true);
    expect(settled).toBe(true);
    for (let i = 1; i < mixCounts.length; i++) expect(mixCounts[i]).toBeLessThanOrEqual(mixCounts[i - 1] + 1e-6);
  });

  test("the glide holds commandedRamp through the fade, then clears it (no rubato-FF fight → no mid-fade tempo jumps)", async () => {
    // The glide ramps the master's tempo OFF its grid. SYNC's phase-lock has a grid-rubato
    // feed-forward that assumes grid-natural playback; left on during a commanded ramp it fights the
    // ramp and the slave's trim oscillates — the random tempo jumps mid-fade. beginGlide must raise
    // commandedRamp for the whole blend and endGlide must clear it at settle.
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 128, hasStems: false }); // a real tempo gap → the glide has something to ramp
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.autoAdvance = true;
    r.mixer.enable();

    let sawRampDuringMix = false;
    let settledOnB = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") sawRampDuringMix ||= r.engine.commandedRamp;
      if (r.live === "B" && r.phase === "armed") {
        settledOnB = true;
        break;
      }
    }
    expect(settledOnB).toBe(true);
    expect(sawRampDuringMix).toBe(true); // feed-forward suppressed for the whole ramp
    expect(r.engine.commandedRamp).toBe(false); // …re-armed to normal beatmatch once the fade ended
  });

  test("a non-key-matched glide pins keylock OFF during the blend, then restores it after", async () => {
    const r = new Rig();
    // Harmonically DISTANT keys → pickTransition keyMatch=false → the glide drops keylock for the
    // vinyl pitch ride, and must PIN it off so a stray setPitch can't silently re-freeze the ramp.
    const t1 = { ...mkTrack("t1"), key: "8A" };
    const t2 = { ...mkTrack("t2"), key: "2A" };
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.engine.A.keylock = true; // baseline (the default) — restored after the transition
    r.engine.B.keylock = true;
    r.loadAndPlay("A", t1);
    r.queue.upcoming = [t2];
    r.autoAdvance = true;
    r.mixer.enable();

    let pinnedDuringMix = false;
    let settledOnB = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing" && r.engine.A.keylockPinnedOff && r.engine.B.keylockPinnedOff) pinnedDuringMix = true;
      if (r.live === "B" && r.phase === "armed") {
        settledOnB = true;
        break;
      }
    }

    expect(settledOnB).toBe(true);
    expect(pinnedDuringMix).toBe(true); // pinned off for the ride (blocks the setPitch re-engage freeze)
    // After the transition: the pin is cleared and the pre-glide keylock (ON) is restored on both.
    expect(r.engine.A.keylockPinnedOff).toBe(false);
    expect(r.engine.B.keylockPinnedOff).toBe(false);
    expect(r.engine.A.keylock).toBe(true);
    expect(r.engine.B.keylock).toBe(true);
  });

  test("user grabs the crossfader mid-mix → mixer hands off to manual, then re-adopts the survivor", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.autoAdvance = true;
    r.mixer.enable();

    // Drive into the mixing phase.
    let mixing = false;
    for (let i = 0; i < 400; i++) {
      await r.tick(500);
      if (r.phase === "mixing") {
        mixing = true;
        break;
      }
    }
    expect(mixing).toBe(true);

    // User yanks the crossfader hard → manual takeover.
    r.xfade = 1;
    await r.tick(500);
    expect(r.phase).toBe("manual");

    // User lands on a single deck (stops A); the mixer adopts the survivor (B) and re-arms.
    r.pause("A");
    await r.tick(500);
    expect(r.live).toBe("B");
    expect(r.phase).toBe("armed");
  });
});

// ── THE STEM RACE ───────────────────────────────────────────────────────────────────────────────
// Whether the incoming track is separated by mix time is a genuine race, and it used to be
// resolved exactly once at startMix. These drive a real transition and flip stem availability
// underneath it, which is the thing that actually happens on a slow separation or a mobile OOM.
describe("AutoMixer machine — the stem race", () => {
  // Run a transition, calling `during` on every tick that is in the mixing phase.
  async function mix(r: Rig, during: (r: Rig) => void): Promise<boolean> {
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") during(r);
      if (r.live === "B" && r.phase === "armed") return true;
    }
    return false;
  }

  function rig(aStems: boolean, bStems: boolean): Rig {
    const r = new Rig();
    r.setup("t1", { duration: 60, bpm: 120, hasStems: aStems });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: bStems });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    return r;
  }

  test("stems that arrive EARLY in the blend upgrade it to a stem swap", async () => {
    const r = rig(true, false); // outgoing separated, incoming not — starts as an EQ blend
    let upgraded = false;
    const done = await mix(r, (rr) => {
      // Separation lands the moment the blend begins, i.e. before the bass swap.
      rr.engine.B.hasStems = true;
      if (rr.mixer.getStatus().plan?.style === "stemswap") upgraded = true;
    });
    expect(done).toBe(true);
    expect(upgraded).toBe(true);
  });

  // ★ The constraint that makes the upgrade safe. After the bass swap has begun, the low end is
  // part-way across on the EQ path; switching to stem gains there would jump it.
  test("stems that arrive LATE do not upgrade — the low end is already crossing", async () => {
    const r = rig(true, false);
    let sawStemswap = false;
    let heldPast = false;
    const done = await mix(r, (rr) => {
      const st = rr.mixer.getStatus();
      // Blend progress, read exactly off the crossfader: with A live the ramp runs −1 → +1, so
      // p = (x + 1) / 2. Gating the test on the SAME quantity the guard uses makes it deterministic
      // rather than a guess about how many ticks a blend takes.
      const progress = (rr.xfade + 1) / 2;
      const swapStart = (st.plan?.bassSwapBar ?? 0) / Math.max(1, st.plan?.bars ?? 1);
      if (progress > swapStart + 0.1) {
        heldPast = true;
        rr.engine.B.hasStems = true; // separation finishes only now — too late to switch cleanly
      }
      if (st.plan?.style === "stemswap") sawStemswap = true;
    });
    expect(done).toBe(true);
    expect(heldPast).toBe(true); // the scenario actually happened
    expect(sawStemswap).toBe(false); // …and the mixer declined to upgrade
  });

  test("stems LOST mid-blend degrade to an EQ blend and hand the stem gains back", async () => {
    const r = rig(true, true); // both separated — starts as a stem swap
    let sawStemswap = false;
    let degraded = false;
    const done = await mix(r, (rr) => {
      const style = rr.mixer.getStatus().plan?.style;
      if (style === "stemswap") {
        sawStemswap = true;
        rr.engine.B.hasStems = false; // mobile drops the buffer under memory pressure
      } else if (sawStemswap && style === "blend") {
        degraded = true;
      }
    });
    expect(done).toBe(true);
    expect(sawStemswap).toBe(true);
    expect(degraded).toBe(true);
    // resetStems() was called on the way down, so no half-applied stem mix is left behind.
    expect(r.engine.A.stemResets).toBeGreaterThan(0);
  });

  test("a transition where stems never arrive is a plain blend, start to finish", async () => {
    const r = rig(false, false);
    const styles = new Set<string>();
    const done = await mix(r, (rr) => {
      const s = rr.mixer.getStatus().plan?.style;
      if (s) styles.add(s);
    });
    expect(done).toBe(true);
    expect(styles.has("stemswap")).toBe(false);
  });
});

// ── AUTO-owned FX + loops ───────────────────────────────────────────────────────────────────────
// The auto-mixer borrows the user's decks. Everything it builds for a transition has to be gone
// afterwards — that is the whole contract, and these are the leaks that would break it.
describe("AutoMixer machine — nothing is left behind", () => {
  function rig(stems: boolean): Rig {
    const r = new Rig();
    r.setup("t1", { duration: 60, bpm: 120, hasStems: stems });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: stems });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    return r;
  }

  // The AUTO chain is NOT torn down — it is the user's and it persists. What must not survive is
  // the stem CLAIM: a chain still holding a stem after settle would keep the effect in the signal
  // path over the next track.
  test("the AUTO chain keeps hearing nothing once the transition is over", async () => {
    const r = rig(true);
    let routedDuringMix = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      const c = r.engine.A.rack.chains.find((x) => x.name === "AUTO");
      if (r.phase === "mixing" && (c?.stems ?? 0) !== 0) routedDuringMix = true;
      if (r.live === "B" && r.phase === "armed") break;
    }
    expect(routedDuringMix).toBe(true);
    for (const id of ["A", "B"] as const) {
      const c = r.engine[id].rack.chains.find((x) => x.name === "AUTO");
      if (c) expect(c.stems).toBe(0);
    }
  });

  test("claiming the VOICE stem gives it back to the user's chain afterwards", async () => {
    const r = rig(true);
    // The user owns a stem chain holding VOICE (4) + INST (8) before AUTO touches anything.
    const user = r.engine.A.addFxChain("MY VOX", 0b1100);
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.live === "B" && r.phase === "armed") break;
    }
    expect(r.engine.A.rack.chain(user.id)?.stems).toBe(0b1100);
  });

  test("no deck is left looping after a transition", async () => {
    const r = rig(false);
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.live === "B" && r.phase === "armed") break;
    }
    expect(r.engine.A.loopBeats).toBe(0);
    expect(r.engine.B.loopBeats).toBe(0);
  });

  // Disabling AUTO mid-transition is the harshest teardown path there is.
  test("disable() mid-mix leaves no chain, no loop and no trim behind", async () => {
    const r = rig(true);
    // A genuinely quiet master, so gain staging has something to correct and the restore is a
    // real assertion rather than a coincidence of both values being 1.
    r.engine.A.loudness = 0.05;
    r.engine.B.loudness = 0.05;
    let trimmedDuring = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.engine.A.trim !== 1 || r.engine.B.trim !== 1) trimmedDuring = true;
      if (r.phase === "mixing") break;
    }
    expect(trimmedDuring).toBe(true); // AUTO did level the channels
    r.mixer.disable();
    // The AUTO chain stays — it is the user's — but it must not be left hearing a stem.
    for (const id of ["A", "B"] as const) {
      const c = r.engine[id].rack.chains.find((x) => x.name === "AUTO");
      if (c) expect(c.stems).toBe(0);
    }
    expect(r.engine.A.loopBeats).toBe(0);
    expect(r.engine.A.trim).toBe(1); // …and handed them back at unity
    expect(r.engine.B.trim).toBe(1);
  });

  // Pressing AUTO must not change what you are hearing (operator, 2026-11-25: "when i press auto the
  // trim gets cut and the volume goes down"). The playing track sets the level; the next one is
  // brought to IT, not to a fixed reference quieter than most masters.
  test("pressing AUTO leaves the playing track's level alone and levels the next to it", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.engine.A.loudness = 0.28; // a loud modern master, 6 dB over the old fixed reference
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.engine.B.loudness = 0.14; // the next one 6 dB quieter than what is playing
    r.mixer.enable();
    let bTrim = 1;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      expect(r.engine.A.trim).toBe(1); // never cut on the press, nor while it plays out
      if (r.engine.B.trim !== 1) bTrim = r.engine.B.trim;
      if (r.phase === "mixing") break;
    }
    expect(20 * Math.log10(bTrim)).toBeCloseTo(6, 1); // brought UP to the playing track
  });

  // The other half of the gain-staging contract: a hand on the knob outranks AUTO permanently.
  test("a trim the user moves is never touched again", async () => {
    const r = rig(false);
    r.engine.A.loudness = 0.05;
    for (let i = 0; i < 20; i++) await r.tick(500);
    const auto = r.engine.A.trim;
    expect(auto).not.toBe(1); // AUTO owns it at this point
    r.engine.A.setTrim(0.33); // the user reaches over mid-set
    for (let i = 0; i < 40; i++) await r.tick(500);
    expect(r.engine.A.trim).toBe(0.33);
    r.mixer.disable();
    expect(r.engine.A.trim).toBe(0.33); // not even reset on the way out — it is theirs now
  });
});

// ── EFFECTS WITHOUT STEMS ───────────────────────────────────────────────────────────────────────
// Separation is optional and often late, so the gestures that give a transition its character are
// built from the channel FX bank and the loop engine — both of which every deck always has. These
// drive real transitions on decks with NO stems at all and assert that something actually happened
// to the audio, and that everything borrowed came back.
describe("AutoMixer machine — effects carry a stem-free transition", () => {
  function rig(perf: "subtle" | "standard" | "showy" = "showy"): Rig {
    const r = new Rig(perf);
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    return r;
  }

  async function run(r: Rig, during: (r: Rig) => void = () => {}): Promise<boolean> {
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") during(r);
      if (r.live === "B" && r.phase === "armed") return true;
    }
    return false;
  }

  // A well-matched pair SHOULD get a long blend — that is correct, not a failure of imagination.
  // What must not happen is every transition being the same one, so this runs several in a row on
  // one mixer (which is what carries `lastStyle`) and asks for variety across them.
  test("consecutive transitions do not all come out the same", async () => {
    const r = new Rig("showy");
    for (let i = 1; i <= 5; i++) r.setup(`t${i}`, { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2"), mkTrack("t3"), mkTrack("t4"), mkTrack("t5")];
    r.autoAdvance = true;
    r.mixer.enable();

    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      await r.tick(500);
      const s = r.mixer.getStatus().plan?.style;
      if (r.phase === "mixing" && s) seen.add(s);
      if (seen.size >= 2) break;
    }
    expect(seen.has("stemswap")).toBe(false); // no stems anywhere
    expect(seen.size).toBeGreaterThan(1); // it did not just blend every time
  });

  // A pair whose tempos genuinely clash is where the effects have to carry the change — there is
  // no beatmatch to hide behind.
  test("a clashing pair reaches for an effect gesture, and borrows the device to do it", async () => {
    const r = new Rig("showy");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 175, hasStems: false }); // no octave fold rescues this
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();

    const delay = r.engine.A.rack.device({ chain: "master", kind: "delay" })!;
    delay.setParam("mix", 0.33);
    delay.setParam("feedback", 0.11);
    const wasBypassed = delay.bypassed;

    let engagedSomething = false;
    let style: string | undefined;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") {
        style = r.mixer.getStatus().plan?.style;
        for (const d of r.engine.A.rack.chain("master")!.devices) if (!d.bypassed) engagedSomething = true;
      }
      if (r.live === "B" && r.phase === "armed") break;
    }

    expect(style).not.toBe("blend"); // a clash is never blended
    expect(engagedSomething).toBe(true); // an effect actually fired
    // …and the user's delay is back exactly as they left it.
    expect(delay.bypassed).toBe(wasBypassed);
    expect(delay.params.mix).toBeCloseTo(0.33, 6);
    expect(delay.params.feedback).toBeCloseTo(0.11, 6);
  });

  test("every FX device on both decks is dormant again once the transition settles", async () => {
    const r = rig();
    await run(r);
    for (const id of ["A", "B"] as const) {
      for (const d of r.engine[id].rack.chain("master")!.devices) {
        expect(d.bypassed).toBe(true);
      }
    }
  });

  // loopChop is the one gesture that needs no FX device at all — just the loop engine and a filter.
  test("a loop-driven gesture never leaves the outgoing deck looping", async () => {
    const r = rig();
    let looped = false;
    await run(r, (rr) => {
      if (rr.engine.A.loopBeats > 0) looped = true;
    });
    expect(r.engine.A.loopBeats).toBe(0);
    expect(r.engine.B.loopBeats).toBe(0);
    void looped; // whether a loop gesture was CHOSEN is up to resolveStyle; the release is not
  });

  test("under 'subtle' the mixer still completes transitions and leaves nothing engaged", async () => {
    const r = rig("subtle");
    expect(await run(r)).toBe(true);
    for (const d of r.engine.A.rack.chain("master")!.devices) expect(d.bypassed).toBe(true);
    expect(r.engine.A.loopBeats).toBe(0);
  });
});

// ── THE AUTO CHAIN ─────────────────────────────────────────────────────────────────────────────
// AUTO's transition effect is not AUTO's. It is a real, persistent chain in the user's rack named
// AUTO, which they edit like any other; AUTO only ROUTES a stem into it for the length of a
// transition and releases it at settle. So there is nothing to arbitrate — whatever they dialled is
// what plays — and the chain, and their edits, outlive the mix.
describe("AutoMixer machine — the AUTO chain is the user's", () => {
  function rig(): Rig {
    const r = new Rig("standard");
    for (const t of ["t1", "t2", "t3"]) r.setup(t, { duration: 60, bpm: 120, hasStems: true });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2"), mkTrack("t3")];
    r.autoAdvance = true;
    r.mixer.enable();
    return r;
  }

  const autoChain = (r: Rig, id: "A" | "B") => r.engine[id].rack.chains.find((c) => c.name === "AUTO");

  // Direction-agnostic: a set alternates A→B→A, so waiting for "B is live" only ever catches the
  // first transition. Wait for the live deck to CHANGE and settle.
  async function transition(r: Rig, during: (r: Rig) => void = () => {}): Promise<boolean> {
    const from = r.live;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") during(r);
      if (r.live !== from && r.phase === "armed") return true;
    }
    return false;
  }

  test("seeds ONE chain named AUTO, with a starting device, and reports it so it is never re-offered", async () => {
    const r = rig();
    await transition(r);
    const c = autoChain(r, "A");
    expect(c).toBeDefined();
    expect(c!.devices.length).toBeGreaterThan(0);
    expect(r.autoFx.seeded).toBe(true);
  });

  // ★ The chain PERSISTS. That is the whole point: it outlives the transition, so the user's edits
  // to it stick and editing it mid-mix is coherent.
  test("the chain survives the transition — only the stem routing is transient", async () => {
    const r = rig();
    let routedDuring = false;
    await transition(r, (rr) => {
      if ((autoChain(rr, "A")?.stems ?? 0) !== 0) routedDuring = true;
    });
    expect(routedDuring).toBe(true); // it heard the stem while the mix ran
    expect(autoChain(r, "A")).toBeDefined(); // …and it is still there afterwards
    expect(autoChain(r, "A")!.stems).toBe(0); // …silent again, claiming nothing
  });

  test("routes the stem the settings name", async () => {
    const r = rig();
    r.autoFx = { stem: "drums", seeded: false };
    let sawBit = 0;
    await transition(r, (rr) => {
      sawBit |= autoChain(rr, "A")?.stems ?? 0;
    });
    expect(sawBit).toBe(0b0001);
  });

  // AUTO must never write a device param — the user's dial is the truth.
  test("never touches what is in the chain", async () => {
    const r = rig();
    await transition(r); // seeds it
    const dev = autoChain(r, "A")!.devices[0];
    dev.setParam("mix", 0.17);
    dev.setBypass(false);
    await transition(r); // a second transition routes through it again
    expect(dev.params.mix).toBeCloseTo(0.17, 6);
  });

  // Deleting the chain IS how the tail is turned off — a mixer that put it back would be arguing.
  test("a deleted AUTO chain is not recreated, and the mix still completes", async () => {
    const r = rig();
    await transition(r);
    const c = autoChain(r, "A")!;
    r.engine.A.removeFxChain(c.id);
    r.autoFx = { ...r.autoFx, seeded: true };
    expect(await transition(r)).toBe(true);
    expect(autoChain(r, "A")).toBeUndefined();
  });

  test("a stem it borrows is handed back to whoever held it", async () => {
    const r = rig();
    const user = r.engine.A.addFxChain("MY VOX", 0b1100); // VOICE + INST
    await transition(r);
    expect(r.engine.A.rack.chain(user.id)?.stems).toBe(0b1100);
  });
});

// ── the separation schedule ────────────────────────────────────────────────────────────────────
// Two rules, both about WHEN the GPU is allowed to be busy rather than what it computes:
//   • warm the track after next, so separation has two tracks of lead instead of one;
//   • and never START one during a transition, when a dropped frame is actually visible.
describe("AutoMixer — the separation schedule", () => {
  test("warms the track AFTER next, not the one being preloaded", async () => {
    const r = new Rig();
    const [t2, t3] = [mkTrack("t2"), mkTrack("t3")];
    for (const v of ["t1", "t2", "t3"]) r.setup(v, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2, t3];
    r.mixer.enable();
    await r.tick();
    await r.tick();
    // t2 goes to the idle DECK (ensurePreload separates it there); t3 is the one nothing else owns.
    expect(r.warmed).toContain("t3");
    expect(r.warmed).not.toContain("t2");
  });

  test("does not re-ask for the same track on every 150ms tick", async () => {
    const r = new Rig();
    const [t2, t3] = [mkTrack("t2"), mkTrack("t3")];
    for (const v of ["t1", "t2", "t3"]) r.setup(v, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2, t3];
    r.mixer.enable();
    for (let i = 0; i < 20; i++) await r.tick();
    expect(r.warmed.filter((v) => v === "t3")).toHaveLength(1);
  });

  test("nothing to warm when the queue holds only the next track", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    for (const v of ["t1", "t2"]) r.setup(v, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.mixer.enable();
    for (let i = 0; i < 5; i++) await r.tick();
    expect(r.warmed).toEqual([]);
  });

  // ★ THE LAG FIX. The hold must be up for the whole visible part of the transition and DOWN
  // again by the time the mixer is armed on the new deck — a leaked hold starves separation for
  // the rest of the session, which is worse than the jank it was fixing.
  test("holds the GPU across the transition and releases it after the landing", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 200, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.autoAdvance = true;
    r.mixer.enable();

    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.live === "B" && r.phase === "armed") break;
    }
    expect(r.live).toBe("B");

    // Held during cueing and mixing…
    const heldDuring = r.phaseHist
      .map((p, i) => ({ p, held: r.gpuHeldHist[i] }))
      .filter((x) => x.p === "cueing" || x.p === "mixing");
    expect(heldDuring.length).toBeGreaterThan(0);
    expect(heldDuring.every((x) => x.held)).toBe(true);
    // …still held through the LANDING (the next load must not stall the transition's last bars)…
    expect(gpuHeld()).toBe(true);
    for (let i = 0; i < 18; i++) await r.tick(500); // 9 s
    expect(gpuHeld()).toBe(true);
    // …and released once it is over, armed on the new deck.
    for (let i = 0; i < 4; i++) await r.tick(500);
    expect(gpuHeld()).toBe(false);
  });

  test("a cancelled mix releases the hold too (the mixing branch never reaches abandonCue)", async () => {
    const r = new Rig();
    const t2 = mkTrack("t2");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [t2];
    r.autoAdvance = true;
    r.mixer.enable();

    let reachedMixing = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") {
        reachedMixing = true;
        break;
      }
    }
    expect(reachedMixing).toBe(true);
    expect(gpuHeld()).toBe(true);
    r.mixer.disable(); // → cancel() from inside the mixing branch
    expect(gpuHeld()).toBe(false);
  });
});

// ── the tail needs ONE deck, not two ───────────────────────────────────────────────────────────
// beginVocalTail routes an OUTGOING stem and never touches the incoming deck, but it used to live
// inside the `useStems` branch — and useStems requires BOTH decks separated. So the user's AUTO
// chain sat in the rack doing nothing unless a full stem swap happened to win the separation race.
describe("AutoMixer machine — the AUTO chain engages on the outgoing deck alone", () => {
  const autoChain = (r: Rig, id: "A" | "B") => r.engine[id].rack.chains.find((c) => c.name === "AUTO");

  async function transition(r: Rig, during: (r: Rig) => void = () => {}): Promise<boolean> {
    const from = r.live;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") during(r);
      if (r.live !== from && r.phase === "armed") return true;
    }
    return false;
  }

  // ★ THE FIX. Outgoing separated, incoming NOT — so no stem swap is possible — and the tail must
  // still run, because it only ever needed the deck it is routing from.
  test("routes the outgoing stem even when the incoming deck has no stems", async () => {
    const r = new Rig("standard");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: true }); // outgoing: separated
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false }); // incoming: lost the race
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();

    let routedDuring = false;
    const done = await transition(r, (rr) => {
      if ((autoChain(rr, "A")?.stems ?? 0) !== 0) routedDuring = true;
    });
    expect(done).toBe(true);
    expect(routedDuring).toBe(true);
    // …and it is handed back exactly as before: the chain persists, silent.
    expect(autoChain(r, "A")).toBeDefined();
    expect(autoChain(r, "A")!.stems).toBe(0);
  });

  // The other half: neither deck separated → nothing to route, and nothing seeded either.
  test("no stems on the outgoing deck → no routing, and no chain forced into the rack", async () => {
    const r = new Rig("standard");
    for (const t of ["t1", "t2"]) r.setup(t, { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();

    let routedDuring = false;
    await transition(r, (rr) => {
      if ((autoChain(rr, "A")?.stems ?? 0) !== 0) routedDuring = true;
    });
    expect(routedDuring).toBe(false);
    expect(r.autoFx.seeded).toBe(false); // never offered — there was nothing it could do
  });

  // Subtle taste still opts out of every flourish, tail included.
  test("subtle performance still declines the tail", async () => {
    const r = new Rig("subtle");
    for (const t of ["t1", "t2"]) r.setup(t, { duration: 60, bpm: 120, hasStems: true });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();

    let routedDuring = false;
    await transition(r, (rr) => {
      if ((autoChain(rr, "A")?.stems ?? 0) !== 0) routedDuring = true;
    });
    expect(routedDuring).toBe(false);
  });

  // ★ A DEGRADE IS USUALLY THE INCOMING DECK'S FAULT, and the tail does not depend on it. Yanking
  // the user's effect off a vocal mid-phrase for an unrelated reason is the bug being fixed.
  test("the tail survives a stem-race degrade caused by the incoming deck", async () => {
    const r = new Rig("standard");
    r.setup("t1", { duration: 60, bpm: 120, hasStems: true });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: true });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();

    let routedAfterDegrade = false;
    let degraded = false;
    await transition(r, (rr) => {
      const inc = rr.live === "A" ? rr.engine.B : rr.engine.A;
      if (!degraded && rr.phase === "mixing") {
        inc.hasStems = false; // the incoming loses its stems mid-blend
        degraded = true;
        return;
      }
      if (degraded && (autoChain(rr, "A")?.stems ?? 0) !== 0) routedAfterDegrade = true;
    });
    expect(degraded).toBe(true);
    expect(routedAfterDegrade).toBe(true); // the outgoing tail kept playing
    expect(autoChain(r, "A")!.stems).toBe(0); // …and was still released at settle
  });
});

// ── THE AUDIT SCENARIOS (P1–P7) ──────────────────────────────────────────────────────────────────
// Each of these reproduced a user-visible fault before the fix: AUTO doing nothing from stopped
// decks, the queue wiped on the AUTO press, Skip/Hold/Mix now not doing what they say, overlapping
// ticks double-advancing, and settle popping the wrong track.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// t1 (60 s / 120 bpm) playing on A + a queue, driven until the mixer reaches `phase`.
async function driveTo(r: Rig, phase: AutoMixPhase, queue: string[] = ["q1", "q2", "q3"]): Promise<void> {
  for (const id of ["t1", ...queue]) r.setup(id, { duration: 60, bpm: 120, hasStems: false });
  r.loadAndPlay("A", mkTrack("t1"));
  r.queue.upcoming = queue.map(mkTrack);
  r.autoAdvance = true;
  r.mixer.enable();
  for (let i = 0; i < 600 && r.phase !== phase; i++) await r.tick(500);
  expect(r.phase).toBe(phase);
}

describe("AutoMixer machine — AUTO from stopped decks (P1)", () => {
  test("a loaded, stopped deck is STARTED by the AUTO press, and the queue is left alone", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.deckTracks.A = mkTrack("t1"); // loaded, not playing
    r.queue.upcoming = [mkTrack("q1"), mkTrack("q2"), mkTrack("q3"), mkTrack("q4")];
    r.mixer.enable();
    await r.tick();
    expect(r.engine.A.playing).toBe(true);
    expect(r.live).toBe("A");
    expect(r.phase).toBe("armed");
    expect(r.queue.reseeds).toBe(0); // enabling never wipes the queue
    expect(r.queue.upcoming.map((t) => t.videoId)).toEqual(["q1", "q2", "q3", "q4"]);
    expect(r.queue.current?.videoId).toBe("t1");
  });

  test("prefers the deck the crossfader lets through", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.deckTracks.A = mkTrack("t1");
    r.deckTracks.B = mkTrack("t2");
    r.xfade = 0.8; // B side
    r.mixer.enable();
    await r.tick();
    expect(r.engine.B.playing).toBe(true);
    expect(r.engine.A.playing).toBe(false);
    expect(r.live).toBe("B");
  });

  test("the OTHER loaded deck is the user's track: it is queued next, not loaded over (#12)", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("mine", { duration: 100, bpm: 120, hasStems: false });
    r.deckTracks.A = mkTrack("t1");
    r.deckTracks.B = mkTrack("mine");
    r.queue.upcoming = [mkTrack("q1")];
    r.mixer.enable();
    for (let i = 0; i < 4; i++) await r.tick();
    expect(r.engine.A.playing).toBe(true);
    expect(r.deckTracks.B?.videoId).toBe("mine"); // still there
    expect(r.queue.enqueued).toEqual(["mine"]);
    expect(r.queue.upcoming.map((t) => t.videoId)).toEqual(["mine", "q1"]);
    expect(r.mixer.getStatus().nextOnDeck).toEqual({ deck: "B", videoId: "mine" });
  });

  test("a later pause is never force-restarted; status says press-play", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.deckTracks.A = mkTrack("t1");
    r.mixer.enable();
    await r.tick();
    r.pause("A");
    r.setPos("A", 10);
    for (let i = 0; i < 3; i++) await r.tick();
    expect(r.engine.A.playing).toBe(false);
    expect(r.mixer.getStatus().waitReason).toBe("press-play");
  });

  test("a REAL change of live track still reseeds the radio", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.mixer.enable();
    await r.tick();
    expect(r.queue.reseeds).toBe(0);
    r.loadAndPlay("B", mkTrack("t2"));
    await r.tick();
    expect(r.queue.reseeds).toBe(1);
  });

  // Operator, 2026-11-05: loading a song that was IN the suggestions threw the whole list away.
  test("playing a track picked FROM the list keeps the rest of the list", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1", "q2", "q3"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("q1"), mkTrack("q2"), mkTrack("q3")];
    r.mixer.enable();
    await r.tick();
    r.engine.A.pause();
    r.loadAndPlay("B", mkTrack("q2"));
    await r.tick();
    expect(r.queue.reseeds).toBe(0);
    expect(r.queue.upcoming.map((t) => t.videoId)).toEqual(["q1", "q3"]);
  });
});

describe("AutoMixer machine — re-entrancy (P2)", () => {
  test("ticks fired every 150 ms over a slow ensureNext advance ONCE, onto one deck", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1", "q2", "q3"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("q1"), mkTrack("q2"), mkTrack("q3")];
    r.queue.ensureDelayMs = 400;
    r.mixer.enable();
    r.pause("A");
    r.setPos("A", 99); // ended
    const ps: Promise<void>[] = [];
    for (let i = 0; i < 6; i++) {
      ps.push(r.mixer.tick()); // NOT awaited — exactly what the app's setInterval does
      await sleep(150);
    }
    await Promise.all(ps);
    await sleep(600);
    expect(r.deckTracks.B?.videoId).toBe("q1");
    expect(r.engine.B.playing).toBe(true);
    expect(r.engine.A.playing).toBe(false); // q2 was NOT also started on A
    expect(r.queue.upcoming.map((t) => t.videoId)).toEqual(["q2", "q3"]);
    expect(r.queue.current?.videoId).toBe("q1");
  });
});

describe("AutoMixer machine — settle removes what played (P3)", () => {
  test("a play-next queued during cueing survives the transition; the mixed track leaves the queue", async () => {
    const r = new Rig();
    await driveTo(r, "cueing", ["q1", "q2"]);
    r.queue.upcoming.unshift(mkTrack("USERPICK"));
    for (let i = 0; i < 600 && !(r.phase === "armed" && r.live === "B"); i++) await r.tick(500);
    expect(r.live).toBe("B");
    expect(r.deckTracks.B?.videoId).toBe("q1");
    expect(r.queue.current?.videoId).toBe("q1");
    expect(r.queue.upcoming.map((t) => t.videoId)).toEqual(["USERPICK", "q2"]);
  });
});

describe("AutoMixer machine — Skip (P4, P6)", () => {
  test("Skip while armed drops the preloaded next track and preloads the new head", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1", "q2"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("q1"), mkTrack("q2")];
    r.mixer.enable();
    for (let i = 0; i < 3; i++) await r.tick();
    expect(r.deckTracks.B?.videoId).toBe("q1");
    r.mixer.skip();
    for (let i = 0; i < 3; i++) await r.tick();
    expect(r.queue.upcoming.map((t) => t.videoId)).toEqual(["q2"]);
    expect(r.deckTracks.B?.videoId).toBe("q2");
  });

  test("Skip mid-mix aborts cleanly: incoming paused, fader back on the live deck, locks off", async () => {
    const r = new Rig();
    await driveTo(r, "mixing");
    r.mixer.skip();
    expect(r.engine.B.playing).toBe(false);
    expect(r.xfade).toBe(-1);
    expect(r.engine.syncRole("B")).toBe("off");
    expect(r.engine.keyRole("B")).toBe("off");
    expect(r.queue.removed).toContain("q1");
    expect(r.phase).toBe("armed");
    expect(r.live).toBe("A");
  });
});

describe("AutoMixer machine — Hold (P5)", () => {
  test("Hold mid-mix aborts and STAYS held — no immediate re-mix; the track stays queued", async () => {
    const r = new Rig();
    await driveTo(r, "mixing");
    r.mixer.hold();
    expect(r.mixer.getStatus().held).toBe(true);
    expect(r.engine.B.playing).toBe(false);
    r.autoAdvance = false; // freeze the outgoing short of its end so only the hold is under test
    for (let i = 0; i < 20; i++) await r.tick(500);
    expect(r.phase).toBe("armed");
    expect(r.engine.B.playing).toBe(false);
    expect(r.queue.upcoming[0]?.videoId).toBe("q1");
    // Released → the old mix point is behind us, so it re-plans one just ahead of the playhead
    // (never behind it) and goes as soon as playback reaches it.
    r.mixer.hold();
    expect(r.mixer.getStatus().held).toBe(false);
    r.autoAdvance = true;
    for (let i = 0; i < 10 && r.phase !== "mixing"; i++) await r.tick(500);
    expect(r.phase).toBe("mixing");
  });

  test("held: a natural end still continues onto the next track, and the hold clears", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("q1")];
    r.mixer.enable();
    await r.tick();
    r.mixer.hold();
    r.setPos("A", 90); // well past the mix point: held, so no transition
    for (let i = 0; i < 4; i++) await r.tick();
    expect(r.phase).toBe("armed");
    r.pause("A");
    r.setPos("A", 99);
    await r.tick();
    expect(r.live).toBe("B");
    expect(r.engine.B.playing).toBe(true);
    expect(r.mixer.getStatus().held).toBe(false);
  });
});

describe("AutoMixer machine — Mix now (P7)", () => {
  test("from armed early in the track it MIXES NOW, not at the structural exit", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.setPos("A", 10);
    r.queue.upcoming = [mkTrack("q1")];
    r.mixer.enable();
    await r.tick();
    r.mixer.mixNow();
    for (let i = 0; i < 6 && r.phase !== "mixing"; i++) await r.tick();
    expect(r.phase).toBe("mixing");
    expect(r.engine.A.position()).toBeLessThan(12);
    const s = r.mixer.getStatus();
    expect(s.planResolved).toBe(true);
    expect(s.planLabel).toBeTruthy();
    expect(s.forced).toBe(false); // delivered
  });

  test("Mix now clears Hold", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("q1")];
    r.mixer.enable();
    await r.tick();
    r.mixer.hold();
    r.mixer.mixNow();
    expect(r.mixer.getStatus().held).toBe(false);
    for (let i = 0; i < 6 && r.phase !== "mixing"; i++) await r.tick();
    expect(r.phase).toBe("mixing");
  });
});

describe("AutoMixer machine — status for the UI", () => {
  test("countdown and progress are reported DURING the mix", async () => {
    const r = new Rig();
    await driveTo(r, "mixing");
    await r.tick(500);
    const s = r.mixer.getStatus();
    expect(s.mixProgress).toBeGreaterThan(0);
    expect(s.mixProgress).toBeLessThanOrEqual(1);
    expect(s.countdownSec).not.toBeNull();
    expect(s.liveDuration).toBe(60);
    expect(s.mixOutTime).not.toBeNull();
    expect(s.waitReason).toBeNull();
  });

  test("waitReason: queue-empty / radio-filling / playlist-ended", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.mixer.enable();
    await r.tick();
    expect(r.mixer.getStatus().waitReason).toBe("queue-empty");
    r.queue.filling = true;
    expect(r.mixer.getStatus().waitReason).toBe("radio-filling");
    r.queue.filling = false;
    r.queue.playlistEnded = true;
    expect(r.mixer.getStatus().waitReason).toBe("playlist-ended");
  });

  test("tick() is not re-entrant", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 100, bpm: 120, hasStems: false });
    r.queue.upcoming = [mkTrack("t1")];
    let loads = 0;
    const deps = (r.mixer as unknown as { deps: AutoMixerDeps }).deps;
    const inner = deps.loadDeck;
    deps.loadDeck = async (id, t) => {
      loads++;
      await sleep(50);
      await inner(id, t);
    };
    r.mixer.enable();
    await Promise.all([r.mixer.tick(), r.mixer.tick(), r.mixer.tick()]);
    expect(loads).toBe(1);
    expect(r.engine.A.playing).toBe(true);
  });
});

// ── the jog under AUTO (operator, 2026-11-04: "if i mess with the jog while its on, the timing for
// next song does not respond properly") ──
describe("AutoMixer machine — the jog under AUTO", () => {
  // Walk the live deck to `to` in steps playback explains (≤ 0.5 s per 150 ms tick is a
  // jump-free walk: the mixer caps dt at 0.5 s), ticking as it goes.
  async function walk(r: Rig, id: DeckId, to: number, until?: () => boolean) {
    const d = r.engine.deck(id);
    while (d.position() < to && !(until && until())) {
      d.setPos(Math.min(to, d.position() + 0.4));
      await r.tick(500);
    }
  }
  function rig() {
    const r = new Rig();
    r.setup("t1", { duration: 200, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.mixer.enable();
    return r;
  }

  test("searching PAST the planned exit re-plans it ahead of the playhead, with a blend that fits", async () => {
    const r = rig();
    r.setPos("A", 10);
    await r.tick();
    const planned = r.mixer.getStatus().mixOutTime!;
    expect(planned).toBeGreaterThan(100);
    r.setPos("A", planned + 15); // SHIFT-search well past it
    for (let i = 0; i < 6 && r.phase !== "cueing"; i++) await r.tick();
    expect(r.phase).toBe("cueing");
    const exit = r.mixer.getStatus().mixOutTime!;
    expect(exit).toBeGreaterThanOrEqual(planned + 15); // was: the old exit, already behind us
  });

  test("searching BACK while armed moves the countdown back too", async () => {
    const r = rig();
    r.setPos("A", 100);
    await r.tick();
    await r.tick(); // the next track is preloaded by now: its plan has set the exit (plan first, 2026-11-24)
    const before = r.mixer.getStatus().countdownSec!;
    r.setPos("A", 40);
    await r.tick();
    expect(r.mixer.getStatus().countdownSec!).toBeGreaterThan(before + 50);
  });

  test("a hand on the outgoing platter at the exit holds the mix until it lets go", async () => {
    const r = rig();
    r.setPos("A", 120);
    await walk(r, "A", 190, () => r.phase === "cueing");
    expect(r.phase).toBe("cueing");
    const exit = r.mixer.getStatus().mixOutTime!;
    await walk(r, "A", exit - 0.5);
    expect(r.phase).toBe("cueing");
    r.engine.A.grab();
    r.setPos("A", exit + 0.5); // scratched across the exit
    await r.tick();
    await r.tick();
    expect(r.phase).toBe("cueing"); // was: the incoming started under the hand
    expect(r.engine.B.playing).toBe(false);
    r.engine.A.release();
    await r.tick();
    expect(r.phase).toBe("mixing");
  });

  test("touching the incoming deck's jog mid-blend does not hand the mix to manual", async () => {
    const r = rig();
    r.setPos("A", 120);
    await walk(r, "A", 199, () => r.phase === "mixing");
    expect(r.phase).toBe("mixing");
    r.engine.B.grab();
    await r.tick();
    expect(r.phase).toBe("mixing"); // was: "manual"
    r.engine.B.release();
    await r.tick();
    expect(r.phase).toBe("mixing");
  });
});

describe("AutoMixer machine — a pair too far apart to beat-match", () => {
  test("88 → 130 BPM: no SYNC, no tempo glide, and not a long blend", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 200, bpm: 88, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 130, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 800 && r.phase !== "mixing"; i++) await r.tick(500);
    expect(r.phase).toBe("mixing");
    expect(r.engine.syncRole("B")).toBe("off"); // was: slaved — B played ~30 % slow
    expect(r.engine.commandedRamp).toBe(false); // no glide dragging A toward 130
    const label = (r.mixer.getStatus().planLabel ?? "").toLowerCase();
    expect(label.startsWith("blend") || label.startsWith("stem")).toBe(false);
  });

  test("88 → 130 BPM: the incoming starts AT the cut, on the one — silent and stopped before it", async () => {
    const r = new Rig("showy");
    r.setup("t1", { duration: 200, bpm: 88, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 130, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 800 && r.phase !== "mixing"; i++) await r.tick(500);
    expect(r.phase).toBe("mixing");
    expect(r.mixer.getStatus().plan?.bars).toBe(4); // one short gesture
    expect(r.engine.B.playing).toBe(false); // not yet: it would run unsynced under A
    expect(r.xfade).toBe(-1); // fader still all on A
    // The cut is a BAR LINE of A (half-way through an echo/wash, the last bar otherwise).
    const st = r.mixer.getStatus();
    const k = st.plan!.style === "echoOut" || st.plan!.style === "washOut" ? 2 : 3;
    const line = st.mixOutTime! + k * ((4 * 60) / 88);
    let startedAtPos: number | null = null;
    for (let i = 0; i < 40 && r.phase === "mixing"; i++) {
      await r.tick(500);
      if (startedAtPos == null && r.engine.B.playing) startedAtPos = r.engine.A.position();
    }
    expect(startedAtPos).not.toBeNull();
    expect(startedAtPos!).toBeGreaterThanOrEqual(line - 0.005); // never before the bar line
    expect(startedAtPos!).toBeLessThan(line + 0.51); // and on the first tick at/after it (0.5 s steps here)
    expect(r.phase).not.toBe("manual"); // a deliberately stopped incoming is not a user stop
  });
});

// ── the audio clock (2026-11-04): discrete moments are BAR LINES of the live track, read off its
// playhead, not fractions of a progress counter polled every 150 ms ──
describe("AutoMixer machine — moments land on the live track's bar lines", () => {
  async function toMixing(r: Rig) {
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 800 && r.phase !== "mixing"; i++) await r.tick(500);
    expect(r.phase).toBe("mixing");
    r.autoAdvance = false;
  }

  test("an unmatched pair's cut fires when the PLAYHEAD reaches the bar line, whatever the counter says", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 200, bpm: 88, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 130, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    await toMixing(r);
    const st = r.mixer.getStatus();
    const bar = (4 * 60) / 88;
    const plan = st.plan!;
    const k = plan.style === "echoOut" || plan.style === "washOut" ? 2 : 3;
    const line = st.mixOutTime! + k * bar;
    r.setPos("A", line - 0.03);
    await r.tick(1);
    expect(r.engine.B.playing).toBe(false); // 30 ms early: not yet
    r.setPos("A", line + 0.002);
    await r.tick(1); // 1 ms of counter: the progress fraction has barely moved
    expect(r.engine.B.playing).toBe(true); // …but the bar line is here, so the new track is in
  });

  test("progress counts the live track's own time (tempo), so bar k of the blend is bar k of the music", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 200, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 122, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    await toMixing(r);
    const p0 = r.mixer.getStatus().mixProgress ?? 0;
    r.engine.A.rate = 1.1; // the deck running 10 % fast
    for (let i = 0; i < 10; i++) await r.tick(500);
    const p1 = r.mixer.getStatus().mixProgress ?? 0;
    const bars = r.mixer.getStatus().plan!.bars;
    const barsSeconds = (bars * 4 * 60) / 120;
    expect(p1 - p0).toBeCloseTo((5 * 1.1) / barsSeconds, 3); // 5 s of wall clock = 5.5 s of track
  });
});

describe("AutoMixer machine — the tempo bridge (124 → 145 BPM: 17 % apart)", () => {
  test("catches A in a loop, rides it to 145 with key-lock on, drops B on bar 6, gives everything back", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 200, bpm: 124, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 145, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.engine.A.keylock = false; // the user's own setting, to be handed back
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 800 && r.phase !== "mixing"; i++) await r.tick(500);
    expect(r.phase).toBe("mixing");
    expect(r.mixer.getStatus().plan?.style).toBe("tempoBridge");
    expect(r.mixer.getStatus().plan?.bars).toBe(8);
    expect(r.engine.A.loopBeats).toBe(4); // caught: a one-bar loop
    expect(r.engine.A.keylock).toBe(true); // rides in tempo, not in pitch
    expect(r.engine.B.playing).toBe(false);
    expect(r.engine.syncRole("B")).toBe("off");

    let tempoAt4: number | null = null;
    let droppedAtBar: number | null = null;
    let loopMin = 4;
    for (let i = 0; i < 200 && r.phase === "mixing"; i++) {
      await r.tick(250);
      const bars = (r.mixer.getStatus().mixProgress ?? 0) * 8;
      if (r.engine.A.loopBeats > 0) loopMin = Math.min(loopMin, r.engine.A.loopBeats);
      if (tempoAt4 == null && bars >= 4.05) tempoAt4 = r.engine.A.tempo;
      if (droppedAtBar == null && r.engine.B.playing) droppedAtBar = bars;
    }
    expect(tempoAt4!).toBeCloseTo((145 / 124 - 1) * 100, 0); // A is AT B's tempo before the build
    expect(loopMin).toBe(0.5); // the roll went all the way down
    expect(droppedAtBar!).toBeGreaterThanOrEqual(6); // B lands on the drop bar
    expect(droppedAtBar!).toBeLessThan(6.2); // …on it, not bars later
    // settled onto B; A paused, its tempo and the user's key-lock back, nothing looping
    expect(r.live).toBe("B");
    expect(r.engine.A.tempo).toBe(0);
    expect(r.engine.A.keylock).toBe(false);
    expect(r.engine.A.loopBeats).toBe(0);
  });
});

describe("AutoMixer machine — the double drop", () => {
  test("plans while armed, starts the build eight bars before A's last hook, lands B's drop ON it", async () => {
    const r = new Rig();
    const bar = 240 / 128;
    // A: hook "C" last at 90 s (8 bars long); B: its body (first recurring label) at 30 s.
    r.setup("t1", { duration: 125, bpm: 128, hasStems: false, phrases: [0, 15, 30, 45, 60, 75, 90, 105], labels: ["I", "V", "C", "V", "C", "V", "C", "O"] });
    r.setup("t2", { duration: 125, bpm: 128, hasStems: false, phrases: [0, 15, 30, 45, 60, 75], labels: ["I", "J", "V", "C", "V", "C"] });
    r.loadAndPlay("A", { ...mkTrack("t1"), key: "8A", energy: 0.8 });
    r.queue.upcoming = [{ ...mkTrack("t2"), key: "9A", energy: 0.85 }];
    r.queue.arc = "build";
    r.setPos("A", 20);
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 400 && r.phase !== "mixing"; i++) await r.tick(250);
    expect(r.phase).toBe("mixing");
    const st = r.mixer.getStatus();
    expect(st.plan?.style).toBe("doubleDrop");
    expect(st.plan?.bars).toBe(16);
    expect(st.mixOutTime!).toBeCloseTo(90 - 8 * bar, 1); // the build starts eight bars before the hook
    expect(r.engine.B.playing).toBe(true); // B's build runs under A from the top
    expect(r.engine.syncRole("B")).toBe("slave"); // beat-matched: it is a lockable pair
    // B was cued eight of its own bars before its drop, so after eight bars its drop is playing.
    let bAtDrop: number | null = null;
    for (let i = 0; i < 400 && r.phase === "mixing"; i++) {
      await r.tick(100);
      if (bAtDrop == null && r.engine.A.position() >= 90) bAtDrop = r.engine.B.position();
    }
    expect(bAtDrop!).toBeGreaterThanOrEqual(30 - 0.2);
    expect(bAtDrop!).toBeLessThan(30 + 0.3); // B is AT its drop when A hits its hook
    expect(r.live).toBe("B");
  });

  test("a pair that does not qualify (keys two steps apart) just mixes normally", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 125, bpm: 128, hasStems: false, phrases: [0, 15, 30, 45, 60, 75, 90, 105], labels: ["I", "V", "C", "V", "C", "V", "C", "O"] });
    r.setup("t2", { duration: 125, bpm: 128, hasStems: false, phrases: [0, 15, 30, 45, 60, 75], labels: ["I", "J", "V", "C", "V", "C"] });
    r.loadAndPlay("A", { ...mkTrack("t1"), key: "8A", energy: 0.8 });
    r.queue.upcoming = [{ ...mkTrack("t2"), key: "10A", energy: 0.85 }];
    r.queue.arc = "build";
    r.setPos("A", 20);
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 400 && r.phase !== "mixing"; i++) await r.tick(250);
    expect(r.mixer.getStatus().plan?.style).not.toBe("doubleDrop");
  });
});

describe("AutoMixer machine — a bridge started with Mix now", () => {
  test("the incoming is playing, and live, when the bridge settles", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 200, bpm: 124, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 145, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.setPos("A", 30);
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 20; i++) await r.tick(250);
    r.mixer.mixNow();
    for (let i = 0; i < 40 && r.phase !== "mixing"; i++) await r.tick(250);
    expect(r.mixer.getStatus().plan?.style).toBe("tempoBridge");
    for (let i = 0; i < 400 && r.phase === "mixing"; i++) await r.tick(250);
    expect(r.engine.B.playing).toBe(true);
    expect(r.live).toBe("B");
    expect(r.mixer.getStatus().waitReason).not.toBe("press-play");
  });
});

describe("AutoMixer machine — a transition that throws still lands", () => {
  // Operator, 2026-11-04: the header sat on "Mixes into … in 0s" and the next track never came in.
  // An exception in startMix used to leave the machine cueing past its mix point, rethrowing on
  // every tick. It must cut to the incoming deck instead.
  test("startMix throwing → a clean cut onto the next track, then armed again", async () => {
    const r = new Rig();
    for (const id of ["t1", "q1", "q2"]) r.setup(id, { duration: 100, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.setPos("A", 10);
    r.queue.upcoming = [mkTrack("q1"), mkTrack("q2")];
    r.mixer.enable();
    await r.tick();
    (r.mixer as unknown as { armGesture: () => void }).armGesture = () => {
      throw new Error("worklet unavailable");
    };
    const err = console.error;
    console.error = () => {};
    try {
      r.mixer.mixNow();
      for (let i = 0; i < 8; i++) await r.tick();
    } finally {
      console.error = err;
    }
    expect(r.engine.B.playing).toBe(true);
    expect(r.engine.A.playing).toBe(false);
    expect(r.mixer.getStatus().liveDeck).toBe("B");
    expect(["armed", "preload", "cueing"]).toContain(r.phase);
  });
});

describe("AutoMixer machine — plan the length, then the exit (2026-11-24)", () => {
  test("a well-matched pair leaving after an 8-bar hook keeps a long blend over the outro", async () => {
    // 120 bpm → 2 s a bar. A's last hook "C" runs 116–132 (8 bars), then a long outro to the end.
    // Before: the exit was planned for 12 bars and the blend capped by the hook BEHIND the exit → 8.
    const r = new Rig();
    r.setup("t1", { duration: 260, bpm: 120, hasStems: false, phrases: [0, 20, 52, 84, 116, 132], labels: ["I", "V", "C", "V", "C", "O"] });
    r.setup("t2", { duration: 260, bpm: 120, hasStems: false, phrases: [0, 20, 52, 84], labels: ["I", "V", "C", "V"] });
    r.loadAndPlay("A", { ...mkTrack("t1"), key: "8A" });
    r.queue.upcoming = [{ ...mkTrack("t2"), key: "8A" }];
    r.setPos("A", 30);
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 1200 && r.phase !== "mixing"; i++) await r.tick(250);
    expect(r.phase).toBe("mixing");
    const st = r.mixer.getStatus();
    expect(st.mixOutTime!).toBeCloseTo(132, 0); // leaves on the last hook's end
    expect(st.plan!.bars).toBeGreaterThanOrEqual(16);
  });
});

describe("AutoMixer machine — the outgoing ends while the next track is cued (2026-11-24)", () => {
  test("the cued track plays with its bass back and no cue lock, not cut for the whole song", async () => {
    const r = new Rig();
    await driveTo(r, "cueing");
    const inc = r.engine.deck(r.live === "A" ? "B" : "A");
    expect(inc.eqLowDb).toBeLessThan(-10); // the cue holds the incoming's bass down
    // The outgoing runs out before its exit (a short track, a seek near the end): it stops.
    r.autoAdvance = false;
    const live = r.engine.deck(r.live!);
    live.setPos(live.duration);
    r.pause(r.live!);
    for (let i = 0; i < 6; i++) await r.tick(500);
    expect(inc.playing).toBe(true);
    expect(inc.eqLowDb).toBe(0);
  });
});

describe("AutoMixer machine — a blend never runs into the dead tail (2026-11-24)", () => {
  test("Mix now near the end fits the blend before the music stops, not the file", async () => {
    const r = new Rig();
    // 200 s files whose music ends at 190 s (mkGrid: lastSound = 95 %). 120 bpm → 2 s a bar.
    r.setup("t1", { duration: 200, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 200, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    r.setPos("A", 176);
    await r.tick();
    r.mixer.mixNow();
    for (let i = 0; i < 40 && r.phase !== "mixing"; i++) await r.tick(150);
    expect(r.phase).toBe("mixing");
    const st = r.mixer.getStatus();
    expect(st.mixOutTime! + st.plan!.bars * 2).toBeLessThanOrEqual(190 + 0.01);
  });
});

describe("AutoMixer machine — the label while cued names the move that plays (2026-11-24)", () => {
  test("an unlocked pair does not read as a blend and then play something else", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 120, bpm: 120, hasStems: false });
    r.setup("t2", { duration: 120, bpm: 170, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 600 && r.phase !== "cueing"; i++) await r.tick(500);
    expect(r.phase).toBe("cueing");
    const cued = r.mixer.getStatus().planLabel;
    for (let i = 0; i < 600 && r.phase !== "mixing"; i++) await r.tick(150);
    expect(r.phase).toBe("mixing");
    expect(r.mixer.getStatus().planLabel).toBe(cued);
  });
});

describe("AutoMixer machine — after a stem wait the mix starts on a bar line (2026-11-24)", () => {
  test("the wait runs out mid-bar: the mix point moves to the next downbeat, and the mix starts there", async () => {
    const r = new Rig();
    // 120 bpm, first beat at 0 → a bar every 2 s, downbeats on even seconds.
    r.setup("t1", { duration: 200, bpm: 120, hasStems: true });
    r.setup("t2", { duration: 200, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.stemsPending.add("B"); // B's stems are separating and never arrive
    r.autoAdvance = true;
    r.mixer.enable();
    r.setPos("A", 120);
    for (let i = 0; i < 2000 && r.phase !== "mixing"; i++) await r.tick(130); // 130 ms ticks: never bar-aligned
    expect(r.phase).toBe("mixing");
    const at = r.mixer.getStatus().mixOutTime!;
    expect(Math.abs(at / 2 - Math.round(at / 2))).toBeLessThan(0.01); // on a downbeat
    expect(r.engine.A.position() - at).toBeLessThan(0.3); // and the mix began there, not seconds later
  });
});

describe("AutoMixer machine — an unlocked incoming starts on its body section (2026-11-24)", () => {
  test("a pair too far apart to lock lands the incoming on the part it is built around, not a lull", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 120, bpm: 120, hasStems: false });
    // B at 170 bpm (no lock with 120): intro 0–20, its body "V" from 20 s (it comes back at 84).
    r.setup("t2", { duration: 200, bpm: 170, hasStems: false, phrases: [0, 20, 52, 84], labels: ["I", "V", "C", "V"] });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    for (let i = 0; i < 2000 && r.phase !== "mixing"; i++) await r.tick(150);
    expect(r.phase).toBe("mixing");
    const bar = 240 / 170;
    expect(Math.abs(r.engine.B.position() - 20)).toBeLessThan(bar); // on (the downbeat at) its body
  });
});

describe("AutoMixer machine — a stem upgrade only joins the mashup's first phrase (2026-11-24)", () => {
  test("stems landing after the first phrase, still before the bass swap, do not upgrade", async () => {
    const r = new Rig();
    r.setup("t1", { duration: 60, bpm: 120, hasStems: true });
    r.setup("t2", { duration: 60, bpm: 120, hasStems: false });
    r.loadAndPlay("A", mkTrack("t1"));
    r.queue.upcoming = [mkTrack("t2")];
    r.autoAdvance = true;
    r.mixer.enable();
    let landedAt: number | null = null;
    let sawStemswap = false;
    for (let i = 0; i < 600; i++) {
      await r.tick(500);
      if (r.phase === "mixing") {
        const st = r.mixer.getStatus();
        const progress = st.mixProgress ?? 0; // the mixer's own p, the quantity the guard reads
        const swapStart = (st.plan?.bassSwapBar ?? 0) / Math.max(1, st.plan?.bars ?? 1);
        if (landedAt == null && progress > 0.3 && progress < swapStart) {
          landedAt = progress;
          r.engine.B.hasStems = true; // separation lands in the second phrase
        }
        if (landedAt != null && st.plan?.style === "stemswap") sawStemswap = true;
      }
      if (r.live === "B" && r.phase === "armed") break;
    }
    expect(landedAt).not.toBeNull(); // the scenario actually happened
    expect(sawStemswap).toBe(false);
  });
});
