// Performance session that survives a refresh: which track is on each deck, the
// per-deck control state, and the global mixer/zoom. Audio bytes live in the
// IndexedDB audioCache (keyed by the same videoId), so a reload re-hydrates the
// decks without re-downloading. Pure data + a Store — the app builds snapshots
// from the engine and applies them back, so this module stays audio-agnostic.
import { Store } from "../persistence";
import type { FxSlot, FxChainSlot, SampleMode, StemName } from "../room/protocol";
import type { WireGrid } from "../room/gridWire";
import type { TakeSnapshot } from "../studio/takeWire";
import type { PackedDoc } from "../studio/arrangement";

/** One REGION sampler pad (a slice of the track on its deck), as the board describes it. */
export interface RegionPadSnapshot {
  start: number;
  end: number;
  name: string;
  mode: SampleMode;
  gain: number;
  pitch?: number;
  stems?: StemName[];
}
/** One GLOBAL sampler pad (an account-stored clip, fetched by id). */
export interface GlobalPadSnapshot {
  sampleId?: string;
  name: string;
  mode: SampleMode;
  gain: number;
  pitch: number;
}
/** ★ The sampler pads ride the board (operator, 2026-11-11: session sync audit): a pad assignment
 *  crossed only as a one-shot `sample` intent, so a device that joined after the host grabbed its
 *  pads never had them. Region pads are keyed by the videoId they slice, so they only ever land on
 *  the track they describe. */
export interface PadsSnapshot {
  regions?: { A?: { vid: string; pads: (RegionPadSnapshot | null)[] }; B?: { vid: string; pads: (RegionPadSnapshot | null)[] } };
  globals?: (GlobalPadSnapshot | null)[];
}

export interface LoopSnapshot {
  active: boolean;
  start: number;
  end: number;
  beats: number;
}

export interface DeckSnapshot {
  videoId: string | null;
  name: string;
  artist: string;
  bpm: number | null;
  duration: number;
  tempo: number;
  trim: number; // linear gain
  level: number; // linear gain
  eqLow: number; // dB
  eqMid: number;
  eqHigh: number;
  // Pro-Q-style movable band frequencies (Hz) + mid bell width. Optional so old
  // snapshots load fine — the deck falls back to the default fixed positions.
  eqLowFreq?: number;
  eqMidFreq?: number;
  eqHighFreq?: number;
  eqMidQ?: number;
  eqLowQ?: number; // shelf/bell width — live when the band is in bell SHAPE
  eqHighQ?: number;
  // Per-band SHAPE index (0 bell / 1 lo-shelf / 2 hi-shelf). Optional → old snapshots
  // fall back to the default shapes (lo-shelf / bell / hi-shelf).
  eqLowShape?: number;
  eqMidShape?: number;
  eqHighShape?: number;
  eqHpFreq?: number; // low-cut cutoff (Hz)
  eqHpQ?: number;
  eqLpFreq?: number; // high-cut cutoff (Hz)
  eqLpQ?: number;
  eqBypass?: boolean; // EQ out of circuit
  eqMix?: number; // EQ wet/dry (1 = full EQ, 0 = flat/dry)
  eqOut?: number; // EQ output trim (dB, wet path) — what lets a boost-heavy curve pay for itself
  filter: number; // -1..1 color filter
  // Channel-strip effects AFTER the EQ (delay/reverb/chorus…), in order. Optional so old
  // snapshots load fine (no effects). The EQ itself is the eq* fields above, not here.
  fx?: FxSlot[]; // the MASTER chain
  /** The stem chains. Optional: absent in every snapshot written before chains were persisted. */
  fxChains?: FxChainSlot[];
  keylock: boolean;
  pitchSemis?: number; // musical key shift in semitones
  quantize: boolean;
  skipBeats?: number; // per-deck jog skip resolution (beats)
  cuePoint: number;
  hotCues: (number | null)[];
  hotLoops: (LoopSnapshot | null)[];
  loop: LoopSnapshot | null;
  loopInPoint: number | null;
  position: number;
  playing: boolean;
  // Per-stem mixer state (keyed by stem name). Part of the session so a reload /
  // a co-DJ joining restores which stems are muted and at what level.
  stemGains?: Record<string, number>; // 0–1.5, 1 = unity
  stemMutes?: Record<string, boolean>;
  // Whether THIS deck has 4 stems on the source device — so a stem-less remote (a
  // phone driving a desktop host) lights up its mixer cells and reflects/drives the
  // host's stems even though it holds no stem buffers of its own. The actual 4-lane
  // waveforms ride a separate envelope channel (the host streams them).
  hasStems?: boolean;
  stemsNeural?: boolean; // neural split (4 real lanes) vs DSP/none
  // ★ THE PAD BANK (operator, 2026-11-16: "if the host currently has fx2 the guest does not reflect
  // that"). A bank switch crossed as a board intent only, so a device that joined after it showed its
  // own bank. Optional: older peers omit it and each keeps its own.
  padMode?: string;
  // ★ THE ANCHOR'S BEAT GRID for this track (operator, 2026-11-11: session sync audit). Every device
  // used to analyse the track itself, so two devices could disagree on where the beats are and
  // quantize / beat loops / beat jump / sync phase landed in different places. A follower adopts
  // this one for the videoId it describes. Optional: absent on older peers (each keeps its own).
  grid?: WireGrid;
}

export interface SessionSnapshot {
  decks: { A: DeckSnapshot; B: DeckSnapshot };
  crossfade: number;
  zoom: { A: number; B: number }; // per-deck waveform zoom (real seconds shown)
  tempoRange?: number; // global tempo-fader range (±%) — scales the fader, so it's session state
  // Beat-sync / key-match relationship (which deck follows; null = off) so a device
  // joining mid-session sees the SYNC/KEY buttons already lit, not just on next toggle.
  syncSlave?: "A" | "B" | null;
  keySlave?: "A" | "B" | null;
  // ★ ORDERING (operator, 2026-11-11: session sync audit). `rev` grows with every publish from one
  // anchor and `by` names that anchor, so a follower can tell a newer board from a stale catch-up
  // (a reconnect's request-state, a cold room's persisted copy) and never apply the older one. A
  // different `by` is a new anchor, whose counter is not compared with the old one's. Both optional:
  // an older anchor omits them and its snapshots apply exactly as before.
  rev?: number;
  by?: string;
  pads?: PadsSnapshot;
  /** Each deck's take loop (studio/takeWire.ts), so a late joiner hears the loop already playing.
   *  null = no take on that deck (a follower drops its own copy). Absent = an older anchor. */
  takes?: { A?: TakeSnapshot | null; B?: TakeSnapshot | null };
  /** The song (studio/studio.ts), packed (arrangement.ts packDoc). A follower MERGES it — LWW on
   *  stamps — so it needs no hold: nothing newer can be lost to it. Absent = an older anchor. */
  song?: PackedDoc;
}

const store = new Store<SessionSnapshot | null>("session", null, 1);

export function loadSession(): SessionSnapshot | null {
  const s = store.get();
  if (!s) return null;
  // Migrate the old shared single zoom (a number) to the per-deck shape.
  if (typeof (s.zoom as unknown) === "number") {
    const z = s.zoom as unknown as number;
    s.zoom = { A: z, B: z };
  }
  return s;
}

export function saveSession(s: SessionSnapshot): void {
  store.set(s);
}

export function clearSession(): void {
  store.clear();
}
