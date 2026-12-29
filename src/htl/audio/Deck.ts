import type { ScratchKind } from "./scratchPatterns";
import { snapUnit, beatIndexAt, timeAtBeatIndex } from "./gridSnap";
import type { Beatgrid, KeyInfo, Pyramid, PyramidLevel } from "../analysis/analyze";
import { perfWork } from "../debug/perfCapture";
import { barAnchor, beatTimeOffset, shiftKey } from "../analysis/analyze";
import { quantizeStep, jumpInPhase, type QuantizeMode, type QuantizeRef } from "./quantize";
import { event } from "../debug/trace";
import { rackDelta } from "./fxSnapshotReconcile";
import { chainPlan } from "./fxChainReconcile";
import { isSameStemApply, stemApplyId } from "./stemApply";
import { stemViewGeometryAgrees, type StemPick } from "./stemViewGeometry";
import { stemLaneGeometryAgrees, type StemLane } from "./stemLaneGeometry";
import { stemsLostOnLoad } from "./stemsLost";
import { BAND_BUCKETS, MAX_BUCKETS } from "./stemViewBudget";
import { LoopEngine, type LoopEdit } from "./LoopEngine";
export { HOT_CUE_COUNT, HOT_CUE_BANK, type Loop } from "./LoopEngine";
import { HOT_CUE_BANK } from "./LoopEngine";
import { JogEngine } from "./JogEngine";
import { pcmMark, pcmResident } from "./pcmMeter";
import { ENGINE_RATE_MAX, ENGINE_RATE_MIN } from "./stretchWorklet";

// Per-deck id for the PCM meter breadcrumbs (iOS OOM hunt) — "0"/"1" for A/B.
let _deckMeterSeq = 0;

// WSOLA stretch-engine config posted to the worklet. The preset numbers (frame/
// search/stride) plus the optional quality toggles wired from the Audio settings tab.
/** PCM for a region, however the deck happens to be storing it (see Deck.regionPcm).
 *  `shared: true` = a slice of a LIVE deck buffer — play it with `offset`, and never cache or
 *  retain it (the memory pager owns it). `shared: false` = a private copy pulled back out of the
 *  stretch worklet — safe to keep. */
export interface RegionPcm {
  buffer: AudioBuffer;
  offset: number;
  duration: number;
  shared: boolean;
}

export interface StretchEngineConfig {
  frame: number;
  search: number;
  stride: number;
  engine?: "wsola" | "pv"; // time-stretch algorithm: WSOLA (time-domain) or phase-locked vocoder (STFT)
  transient?: boolean; // preserve attacks (copy 1:1, no WSOLA doubling / PV phase reset)
  aa?: boolean; // anti-aliased windowed-sinc resampling when pitching up
  tThresh?: number; // transient-detector flux/EMA threshold (lower = more sensitive)
  reserve?: number; // pre-roll FIFO headroom (samples) the worklet keeps ahead; raised during stem separation
}

// Base (level-0) waveform envelope for one stem: per-256-sample-bucket min/max + the
// normalized low/mid/high band energies. On mobile this is computed in the SAME pass
// that packs the stem to int16 (loadEnginePcm), so the raw float32 buffers can be freed
// the instant stems are handed off — the LOD ladder downsamples from this, no PCM needed.
const STEM_BASE_BUCKET = 256;
// Cross-device contract (desktop side): the raw float32 stem AudioBuffers are ~92 MB/min and
// held TWICE (deck originals + the worklet's transferred copy), so they only bite on LONG
// tracks. Desktop keeps them for normal tracks (crisp deep-zoom + safe stretch-node reattach)
// but releases them past this length to roughly double its headroom. (Mobile always releases.)
const DESKTOP_FREE_STEMS_SECONDS = 480; // 8 min
interface StemBaseLevel {
  min: Float32Array;
  max: Float32Array;
  low: Float32Array;
  mid: Float32Array;
  high: Float32Array;
  length: number;
  sampleRate: number;
  bucket: number;
}

// LOD pyramid from a precomputed level-0 min/max envelope (bands zeroed — stems
// colour per-stem, not by band). Cheap O(count) downsample; the O(n) min/max pass
// is done time-sliced by the caller so nothing blocks.
function buildLodPyramid(
  min: Float32Array,
  max: Float32Array,
  length: number,
  sr: number,
  bucket: number,
  // Optional per-bucket band energy (0..1) for the level-0 mip — gives stem lanes the
  // same rekordbox frequency colouring as the mix. Omitted (remote-stem display, which
  // has no PCM to band-split) → zeroed, and the renderer falls back to the flat colour.
  low0?: Float32Array,
  mid0?: Float32Array,
  high0?: Float32Array,
): Pyramid {
  const zeros = (k: number) => new Float32Array(k);
  const L0 = low0 ?? zeros(min.length);
  const M0 = mid0 ?? zeros(min.length);
  const H0 = high0 ?? zeros(min.length);
  const levels: PyramidLevel[] = [{ bucket, min, max, low: L0, mid: M0, high: H0 }];
  while (levels[levels.length - 1].min.length > 1) {
    const prev = levels[levels.length - 1];
    const pc = prev.min.length;
    const nc = Math.ceil(pc / 2);
    const lvl: PyramidLevel = { bucket: prev.bucket * 2, min: zeros(nc), max: zeros(nc), low: zeros(nc), mid: zeros(nc), high: zeros(nc) };
    for (let i = 0; i < nc; i++) {
      const a = i * 2;
      const b = Math.min(pc - 1, a + 1);
      lvl.min[i] = Math.min(prev.min[a], prev.min[b]);
      lvl.max[i] = Math.max(prev.max[a], prev.max[b]);
      lvl.low[i] = (prev.low[a] + prev.low[b]) * 0.5;
      lvl.mid[i] = (prev.mid[a] + prev.mid[b]) * 0.5;
      lvl.high[i] = (prev.high[a] + prev.high[b]) * 0.5;
    }
    levels.push(lvl);
  }
  return { sampleRate: sr, length, levels };
}
import { STEM_NAMES, type StemName, type Stems, type PackedStems } from "../stems";
/** The stem behind each FX-chain stem bit, bit 0 first (drums=1, bass=2, vocals=4, other=8) — the
 *  order StemPicker, the chain chips and the chain presets use. NOT STEM_NAMES' order. */
export const CHAIN_STEM_ORDER: readonly StemName[] = ["drums", "bass", "vocals", "other"];
import { isMobileDevice } from "../stems/models";
import { decodeAudio } from "./decode";
import { Eq3, EQ_HP, EQ_LP } from "./Eq3";
import { FxRack, MixFloorGuard, MIX_SILENT, type FxDevice, type FxKind, type FxSlot, type FxChain, type FxAddr } from "./Fx";
import type { FxChainSlot } from "../room/protocol";
import type { FxPreset } from "./fxPresets";

/** The EQ pad's throw until an EQ preset is applied: the classic bass kill. */
const EQ_THROW_DEFAULT: FxPreset = { name: "Bass Kill", params: { low: -40, mid: 0, high: 0, lowFreq: 90, midFreq: 1000, highFreq: 3200, midQ: 0.9, hpFreq: 20, hpQ: 0.3, lpFreq: 20000, lpQ: 0.3, lowShape: 1, midShape: 0, highShape: 2, lowQ: 1, highQ: 1, out: 0 } };
import { CompFx } from "./CompFx";
import { DelayFx } from "./DelayFx";
import { ReverbFx } from "./ReverbFx";
import { SaturatorFx } from "./SaturatorFx";
import { CrushFx } from "./CrushFx";
import { ModFx } from "./ModFx";
import { GateFx } from "./GateFx";
import { NoiseFx } from "./NoiseFx";
import { RING_BEND, stepBend } from "./bendPhysics";
import { nextFollowRate } from "./followClock";
import { NO_PUSH, keyHzOf, pushTempoGrid, type PushMemo } from "./tempoPush";
import { deckClock } from "../clock/deckClock";
import type { SongClockState } from "../clock/songClock";

// A single deck: source -> EQ3 -> trim gain -> output (into the crossfader).
//
// AudioBufferSourceNode is one-shot, so play/seek/tempo rebuild it; position is
// reconstructed from context time so the playhead stays continuous. The deck
// owns tempo (so Sync can drive it and the UI reflects it), 8 hot cues, and a
// beat-based loop implemented with the source node's native loopStart/loopEnd.

// Serializable per-deck stem waveform envelopes — the host ships these over the
// session so a stem-less remote (a phone) can render the 4-lane display. A COARSE
// LOD level (≈2048-sample buckets), min/max quantized to int8 + base64, keeps it
// ~70 KB/track. The remote rebuilds a full pyramid from it (deep zoom goes coarse —
// fine, it has no local PCM anyway).
export interface StemView {
  videoId?: string; // the track these envelopes are FOR — a guest drops a view whose id
  //   doesn't match the song currently on that deck (the slot-vs-song staleness fix).
  //   Optional so an older peer that omits it still renders (best-effort, as before).
  length: number; // total samples (pyramid length)
  sampleRate: number;
  bucket: number; // sample bucket of the shipped level
  stems: Record<StemName, { min: string; max: string }>; // base64(Int8Array)
  // Optional COARSE per-stem band energy (low/mid/high, base64 int8) so a stem-less remote
  // (a phone — it has no PCM to band-split) gets the SAME rekordbox frequency colouring as the
  // host. Shipped at a low bucket count (~768) since colour changes slowly across a waveform;
  // the remote upsamples to the min/max resolution on rebuild. Optional → an older peer that
  // omits them still renders (flat per-stem colour, the prior behaviour). Adds ~12 KB/track,
  // well under the session/DO size budget. Rides INSIDE the opaque stemview `view` — no
  // protocol change.
  bands?: Record<StemName, { low: string; mid: string; high: string }>;
}

function quantizeI8(f: Float32Array): Int8Array {
  const out = new Int8Array(f.length);
  for (let i = 0; i < f.length; i++) {
    let v = Math.round(f[i] * 127);
    out[i] = v > 127 ? 127 : v < -127 ? -127 : v;
  }
  return out;
}
function i8ToB64(a: Int8Array): string {
  const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < u.length; i += CH) s += String.fromCharCode(...u.subarray(i, i + CH));
  return btoa(s);
}
function b64ToF32(b: string): Float32Array {
  const bin = atob(b);
  const out = new Float32Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    const v = bin.charCodeAt(i); // 0..255
    out[i] = (v < 128 ? v : v - 256) / 127; // int8 → −1..1
  }
  return out;
}

// Average-pool a band envelope down to n buckets (host → wire). Colour changes slowly across
// a waveform, so a coarse band track upsamples back to full resolution with no visible loss.
function downsampleAvg(src: Float32Array, n: number): Float32Array {
  if (src.length <= n) return src;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * src.length) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * src.length) / n));
    let s = 0;
    for (let j = a; j < b; j++) s += src[j];
    out[i] = s / (b - a);
  }
  return out;
}
// Linearly stretch a coarse band envelope back up to n buckets (remote rebuild).
function upsampleTo(src: Float32Array, n: number): Float32Array {
  if (src.length === n) return src;
  const out = new Float32Array(n);
  if (src.length === 0 || n === 0) return out;
  if (src.length === 1) return out.fill(src[0]);
  for (let i = 0; i < n; i++) {
    const x = (i * (src.length - 1)) / (n - 1 || 1);
    const a = Math.floor(x);
    const b = Math.min(src.length - 1, a + 1);
    out[i] = src[a] + (src[b] - src[a]) * (x - a);
  }
  return out;
}

// Peak amplitude of an analyser's current time-domain frame, in dBFS.
function peakDb(an: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  an.getFloatTimeDomainData(buf);
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > peak) peak = a;
  }
  return peak > 1e-5 ? 20 * Math.log10(peak) : -100;
}

// Beat-sync role of a deck. "master" is the tempo reference; "slave" follows it.
// Directional: at most one master + one slave at a time (resolved by AudioEngine).
export type SyncRole = "off" | "master" | "slave";

// Performance-pad modes. Unshifted: cue / fx / loop / sampler (the deck's LOCAL sample pads).
// Shifted peers (SHIFT on the mode row): roll (momentary loop) ↔ loop, global (the account's
// GLOBAL sample bank) ↔ sampler, fx2 ↔ fx. CUE has NO shift peer
// (the old KEY/keyboard slot was retired — pitched playback now lives as a per-pad sampler param).
//
// ★ fx2 IS THE SECOND BANK: same 8 pads, aimed at the MASTER chain instead of the focused one —
// see `padChain` below for why, and for the hardware it mirrors. It WAS an exact duplicate until
// 2026-09-10, while three comments (this one included) described a latch-vs-throw split per bank
// that the code never implemented. The latch/momentary split is per-GESTURE (plain press = hot while
// held, SHIFT+press = toggle latch; fxPads.ts), so it applies identically in both banks.
// ★ cue2 IS THE SECOND HOT-CUE BANK (operator, 2026-11-06: "a second layer to cue so shift cue / u
// gives me cue 2 and 8 more cue points/pads 9-16"). The same 8 pads, aimed at hot cues 9–16
// (HOT_CUE_BANK offset). SHIFT + HOT CUE on the board, SHIFT + U on the keyboard.
export type PadMode = "cue" | "fx" | "loop" | "sampler" | "roll" | "global" | "fx2" | "cue2";
/** First hot-cue slot a pad bank addresses: CUE pads are cues 1–8, CUE 2 pads are 9–16. */
export const cueBankBase = (m: PadMode): number => (m === "cue2" ? HOT_CUE_BANK : 0);
// Each unshifted mode's shifted peer (mirrors the FLX silkscreen's gray labels).
export const PAD_MODE_SHIFT: Record<PadMode, PadMode> = {
  cue: "cue2",
  cue2: "cue",
  fx: "fx2",
  loop: "roll",
  sampler: "sampler", // GLBL is gone (operator, 2026-12-11): SMP has no shifted peer
  roll: "loop",
  global: "sampler",
  fx2: "fx",
};
// Shifted peers that are labelled but not yet functional (dimmed/disabled). None currently — kept
// for the next reserved mode (was KEY, now retired).
export const PAD_MODE_RESERVED = new Set<PadMode>();

/** The FX2 deck moves that run on the move stack (see Deck.moveDown). */
export type MoveKind = "censor" | "brake" | "spin" | "freeze" | ScratchKind;

export class Deck {
  readonly output: GainNode; // channel level fader (feeds the crossfader)
  readonly cueSend: GainNode; // pre-fader PFL tap (headphone cue) — AudioEngine wires it to the cue bus
  private readonly cueTrim: GainNode; // the trim, mirrored onto the pre-fader cue tap
  private readonly trimNode: GainNode;
  private readonly cutNode: GainNode;
  private _cut = false;
  private readonly eq: Eq3;
  readonly rack: FxRack; // the channel-strip device chain (EQ is dev0; effects splice in after)
  // Post-fader stereo meter: split L/R into two analysers (sinks). The UI reads
  // instantaneous peak per channel and applies its own ballistics, so any number
  // of readers a frame is fine (no shared smoothed state to fight over).
  private readonly meterL: AnalyserNode;
  private readonly meterR: AnalyserNode;
  private readonly meterPre: AnalyserNode; // pre-EQ spectrum tap (raw track) for the EQ backdrop
  private readonly meterBuf: Float32Array<ArrayBuffer>; // scratch buffer for time-domain reads
  private readonly ctx: AudioContext;
  private _trim = 1;
  private _level = 1;
  private _cueLevel = 0; // headphone-cue send level 0..1 (0 = not in the cue bus); local monitor only
  // Filter = two INDEPENDENT cut amounts (0 = off … 1 = full), so HP and LP can be on
  // together (band-pass). The legacy one-knob bipolar filter just drives one side and
  // zeroes the other; the Starrypad's two knobs drive each side on its own.
  private _hp = 0; // high-pass amount 0..1
  private _lp = 0; // low-pass amount 0..1
  private _loudness: number | null = null; // cached integrated RMS of the track
  // Scalars that outlive `this.buffer`: on mobile we RELEASE the ~92 MB float32 mix once stems
  // are packed into the worklet (releaseMixBuffer) — the worklet is the audio source from then
  // on, so duration + "a track is loaded" must come from these, not the (now null) buffer.
  private _duration = 0;
  private _loaded = false;
  skipBeats = 4; // per-deck jog skip / beat-jump resolution (beats; 4 = one bar)

  buffer: AudioBuffer | null = null;
  beatgrid: Beatgrid | null = null;
  private running = false; // is the stretch engine voicing this deck (vs idle/scrub)
  // Optional 4-stem playback: when set, each stem gets its own live-toggleable gain
  // and the sum (all stems on) is the original mix. null = play the plain buffer.
  private stems: Stems | null = null;
  // Stem base envelopes captured during the mobile int16 pack (loadEnginePcm) and
  // consumed synchronously by setStems to build the pyramids + free the float32 stems.
  private pendingStemBase: Record<StemName, StemBaseLevel> | null = null;
  // "Stems are active" is tracked SEPARATELY from holding the raw `stems` AudioBuffers,
  // because on mobile we FREE those buffers once the engine owns the PCM and the
  // pyramids are built (the iPhone OOM fix — see buildStemPyramidsLazy). hasStems and
  // the stem mixer stay live off this flag + the worklet, not the (freed) buffers.
  private stemsLoaded = false;
  // Id of the stem set the ENGINE last received through setStems — survives the float32 release,
  // reset wherever the engine's stems are replaced. See stemApply.ts.
  private lastAppliedStemId: number | undefined;
  // Resident int16 stem bytes handed to the worklet for THIS deck (0 when mix-only). The mobile
  // seatbelt sums this across decks to refuse a stem load that would OOM the tab, instead of
  // crashing — a byte-accurate budget replacing the old (bytes-blind) seconds proxy.
  private _stemBytes = 0;
  private readonly _meterId = String(_deckMeterSeq++); // PCM-meter breadcrumb id (iOS OOM hunt)
  // Does the STRETCH ENGINE currently hold the 4 separate stems (vs a single mix)?
  // The per-stem gain path (rampStem) is gated on this so it no-ops on a mix-only
  // track — stem index 0 aliases the mix group, so posting would scale the whole mix.
  // Mobile DOES load stems (mixer works); the iPhone silent-playback bug was the
  // worklet's AudioParams, not memory — see stretchWorklet.
  private engineStems = false;
  // ★ WHAT THE ENGINE HOLDS WHEN IT HOLDS THE PLAIN MIX: the node and the AudioBuffer last packed
  // into it. A clear-to-mix (setStems(null)) on a deck whose engine already plays exactly this mix
  // re-sent the whole track to the audio thread for nothing: the derive step's "no stems" verdict
  // after every load posted the new track a second time (thread 00a61245, fault 2). null whenever the
  // engine holds stems, a packed set, or nothing.
  private engineMix: { node: AudioWorkletNode; buf: AudioBuffer } | null = null;
  // A clear-to-mix whose engine reload was DEFERRED (setStems(null, …, { deferEngine: true })): the
  // load path clears stems up front and then setBuffer replaces the PCM anyway, so reloading the OLD
  // track's mix in between copied and posted ~50–100 MB to the audio thread right before it was
  // thrown away (fault 1). settleEngine() pays the debt if no setBuffer came (an aborted load).
  private engineReloadOwed = false;
  private stemMuted: Record<StemName, boolean> = { vocals: false, drums: false, bass: false, other: false };
  private stemGain: Record<StemName, number> = { vocals: 1, drums: 1, bass: 1, other: 1 }; // per-stem level (knob)
  // Per-stem waveform envelopes for the viewport (null until built off the hot
  // path). `stemPyramidJob` supersedes an in-flight lazy build when stems change.
  stemPyramids: Record<StemName, Pyramid> | null = null;
  private stemPyramidJob = 0;
  onStemPyramids?: () => void; // viewport hook: async envelopes are ready → redraw
  onStemsReady?: () => void; // App hook: local neural pyramids built → publish to a session
  /** App hook: a stem set this deck was marked as holding never reached the engine (applied before
   *  the playback node attached) and is gone. The deck has already reset itself to honest
   *  no-stems; the app should derive the set again. Called with the track the set belonged to. */
  onStemsLost?: (videoId: string | null) => void;
  // True only when the CURRENT stems are a NEURAL split (Demucs/Open-Unmix). The viewport
  // shows a per-stem 4-lane waveform for neural stems and one collapsed waveform otherwise.
  // (The "otherwise" is currently unreachable — see setStems: every call site passes neural=true
  // and the DSP split was deleted in f2004f2, 2026-07-01. Kept because the flag is still the
  // right question to ask, not because a DSP path is coming back.)
  // stems (or none / mid-separation) — the DSP split is too rough to be worth 4 lanes.
  stemsNeural = false;
  /** The track the CURRENT stems belong to. Without it, "does this deck have neural vocals?"
   *  is answerable but "are they THIS song's?" is not — and a fresh load asks the first
   *  question while the previous track's stems are still attached (the audio download hasn't
   *  even landed yet). Lyrics used to take that yes and transcribe the wrong song. */
  stemsVideoId: string | null = null;

  private _playing = false;
  private startOffset = 0;
  private startedAt = 0;
  private _rate = 1;
  private _tempo = 0; // percent
  private _keylock = true; // keep pitch constant under tempo by default (modern DJ)
  private _keylockPinnedOff = false; // Smart Fader pins keylock off so setPitch can't re-engage it
  private _pitchSemis = 0; // musical key shift, −12 … +12 semitones
  key: KeyInfo | null = null; // detected musical key (set after setBuffer)
  private stretchNode: AudioWorkletNode | null = null; // unified tempo+pitch engine (owns playback)
  // STEM TAPS — outputs [1..4] of the stretch node (DRUM/BASS/VOICE/INST), the substrate a
  // stem-routed FX chain sends from. Off by default: the worklet does not even allocate the side
  // FIFOs, and the mix path (output 0 → rack) is untouched either way. One GainNode per stem is
  // interposed so a caller has a stable node to fan out from — the tap itself is a fixed output
  // index and cannot be reconnected per chain.
  private stemTapsOn = false;
  private stemTapNodes: GainNode[] | null = null;
  private extractSeq = 0; // request id for extractRegion round-trips to the worklet
  lastDiag: Record<string, number> | null = null; // TEMP iPhone playback diagnostics (worklet heartbeat)
  get stretchAttached() { return this.stretchNode != null; } // did the playback worklet attach?
  get scratchAttached() { return this.jog.attached; } // did the scrub worklet attach?
  quantizeOn = false; // magnet: snap cues/loops/jumps to the beatgrid
  // Performance-pad mode: the one 8-pad bank (+ the keyboard 1-8) acts as hot cues, beat
  // loops, the sampler, or performance FX (Pad-FX). Lives on the deck (not just the UI) so
  // the keymap + MIDI route 1-8 by it.
  // Unshifted modes (CUE/FX/LOOP/SMP) + their shifted-layer peers, selected via SHIFT on the
  // mode-selector row. ROLL = loop sizes that momentary-roll; SONG = the loaded track's stems.
  padMode: PadMode = "cue";
  setPadMode(m: PadMode) {
    // ★ GLBL IS GONE (operator, 2026-12-11: one pad matrix; its sounds moved to bank H). "global" from an
    // older board, a stored session or a controller's shifted sampler bank means the sampler now.
    this.padMode = m === "global" ? "sampler" : m;
  }
  // --- Slip mode (the shadow-playhead primitive) ---
  // rekordbox SLIP: while a scratch / hold / loop-roll overrides the audio, the track
  // keeps advancing SILENTLY underneath; on release, playback snaps to where it would be
  // had the override never happened (back on-beat). Generalises the loop-roll's analytic
  // un-wrap (rollOut) to any platter action via an explicit anchor (pos + ctx time) taken
  // when the action begins; slipShadow() reads the elapsed·rate offset off it on release.
  slipEnabled = false; // the SLIP toggle (live per-deck mode, like quantize; default off)
  private slipAnchor: { pos: number; t: number } | null = null;
  // Beat-sync role, OWNED by AudioEngine (the 2-deck relationship lives there) and
  // mirrored here so the UI can light the SYNC button. "slave" follows the master.
  syncRole: SyncRole = "off";
  onCueStart?: () => void; // AudioEngine hook, fired as the headphone cue goes from off to on
  onTempoChange?: () => void; // AudioEngine hook, fired at the end of setTempo
  /** AudioEngine hook: where this deck should really START (play, or a jump while playing) so a
   *  SYNC pair starts in phase. Returns the position unchanged when not synced. See syncAlign.ts. */
  startAlign?: (pos: number) => number;
  /** The OTHER deck as a quantize reference while it is playing, else null (AudioEngine). */
  quantizeRef?: () => QuantizeRef | null;
  private qTimer: ReturnType<typeof setTimeout> | null = null;
  onRateChange?: () => void; // Sampler hook — region voices ride the deck tempo; fired at the end of setTempo
  keyRole: SyncRole = "off"; // harmonic (KEY) lock role — same gate as syncRole
  /** Following on TEMPO only: a ring nudge took the phase (AudioEngine.syncPhaseFree). */
  syncPhaseFree = false;
  onPitchChange?: () => void; // AudioEngine hook, fired at the end of setPitch

  // --- jog/platter physics + scratch resampler (state + driver) ---
  // Extracted into JogEngine (grab/coast + Vinyl Speed Adjust motor ramps/spinback + the
  // scratch worklet node), wired to this deck's transport via the host callbacks built in
  // the ctor. Deck forwards the public surface (scrubBegin/Move/End, spinback,
  // setJogPhysics/setVinylSpeed/…) to it; bend/sync-trim/clock stay native below.
  readonly jog: JogEngine;
  // --- pitch-bend (jog outer-ring / un-gripped turn / scroll while playing) ---
  // A momentary tempo push for beat-matching: `_bend` is a fractional offset folded
  // into the sounding rate (effRate = _rate·(1+_bend)). Each nudge adds to it and it
  // decays back to 0, so a faster turn piles up a bigger sustained push and letting go
  // eases home to the set tempo. NEVER a re-seek (that would glitch at the tick rate).
  private _bend = 0;
  private bendRaf = 0;
  private _bendAcc = 0; // roll distance banked since the last physics frame (bendPhysics.ts)
  private _ringVel = 0; // the ring's smoothed velocity (bendPhysics.ts)
  private _bendScale = 1; // user multiplier on BEND_GAIN (pitch-bend strength)
  private _bendMax: number = RING_BEND.max; // the ring's bend clamp, fraction of tempo (= the tempo range)
  // Gain / decay / clamp of the ring bend live in bendPhysics (RING_BEND), shared with the
  // Settings ▸ Turntable graph so the curve drawn there is this deck's own.
  private static readonly BEND_SEARCH = 6; // paused: scale a bend nudge into a frame-search seek
  // --- continuous beat-sync phase-lock (driven by AudioEngine.phaseCorrect) ---
  // A tiny rate trim the SYNC slave rides to null residual beat-phase drift. Tempo-match
  // alone can't hold phase forever (the best-fit BPM is rounded to 0.01 and dynamic
  // beatgrids waver), so beats slowly slide; this folds into effRate exactly like _bend,
  // so the clock + audio stay together and the slave imperceptibly speeds/slows to stay
  // locked. 0 whenever the deck isn't following.
  private _syncTrim = 0;
  // ±6 % rate: headroom to actually FOLLOW a master's local tempo / rubato (feed-forward + phase PI),
  // not just nudge a sub-beat slip. SMC's failure study calls even ±20 % detection bounds "too rigid"
  // for expressive music, so ±2 % was 10× tighter than that. Pitch-SAFE under keylock (default on —
  // WSOLA holds pitch as the rate moves); it only moves pitch when keylock is off (varispeed).
  static readonly SYNC_TRIM_MAX = 0.06;
  // Loop / cue / hot-cue subsystem (state + editing logic), constructed in the ctor.
  // Deck forwards `deck.loop` / `deck.cuePoint` etc. to it (getters below) and delegates
  // the public methods, so every existing reader/caller is unchanged. See LoopEngine.ts.
  readonly loops: LoopEngine;
  get loop() { return this.loops.loop; }
  set loop(v) { this.loops.loop = v; }
  get cuePoint() { return this.loops.cuePoint; }
  set cuePoint(v) { this.loops.cuePoint = v; }
  get hotCues() { return this.loops.hotCues; }
  set hotCues(v) { this.loops.hotCues = v; }
  get hotLoops() { return this.loops.hotLoops; }
  set hotLoops(v) { this.loops.hotLoops = v; }
  get loopInPoint() { return this.loops.loopInPoint; }
  set loopInPoint(v) { this.loops.loopInPoint = v; }
  get adjusting() { return this.loops.adjusting; }
  /** Fired after EVERY local loop mutation (in/out/beat/exit/reloop/roll/clear/move/adjust/recall)
   *  so the App can broadcast the absolute result to a session (★ operator, 2026-11-11: session sync
   *  audit). Never fired by applyLoopState/applyLoopRegion (a peer's or a tick's region). */
  onLoopEdit?: (edit: LoopEdit) => void;

  // --- follower visual clock (shared session) ---
  // A co-DJ mirrors the anchor's ~12 Hz playhead tick. Reading the LOCAL audio clock
  // for the WAVEFORM stutters: a muted passenger never starts a source and a backgrounded
  // / un-gestured mobile tab keeps the AudioContext SUSPENDED, so ctx.currentTime is
  // frozen and the head only jumps on each 80 ms tick ("sippy" / "the rate collapses").
  // So a follower draws from a CONTINUOUS wall-clock extrapolation of the anchor tick
  // instead — phase-locked to the master like the scrub stream. Visual ONLY: position()
  // stays the audio truth. The phase error is absorbed as a small velocity bias (never a
  // position jump), so re-anchoring on each tick is seamless — no per-tick step.
  private followOn = false;
  private followPos = 0; // extrapolation anchor (track sec) — set for continuity each tick
  private followAt = 0; // performance.now() (sec) when the anchor was set
  private followPlaying = false;
  private followBias = 0; // extra velocity (track-sec/sec) that eases the head onto the tick
  // The anchor's effective rate streamed in the tick. When set (following), it OVERRIDES our
  // locally-computed effRate so our clock + (listener) audio run at the host's exact rate —
  // the host's bend/sync-trim never cross as intents, so self-computing the rate drifts.
  private _followRate: number | null = null;
  // The session follower's speed trim (sessionFollow.decideTimedFollow): a fraction (±1.5 % max)
  // folded into the followed rate so a small timing error glides out instead of seeking.
  private _followTrim = 0;

  onEnded?: () => void;

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    // Wire the loop/cue subsystem to this deck's transport via bound callbacks, so
    // its clock/worklet internals stay private (mirrors the eq/rack composition).
    this.loops = new LoopEngine({
      position: () => this.position(),
      seek: (t) => this.seek(t),
      reanchorClock: () => this.reanchorClock(),
      rebaseClock: () => this.rebaseClock(),
      rawOffset: () => this.startOffset + (this.ctx.currentTime - this.startedAt) * this.effRate(),
      postLoop: (active, start, end) => this.stretchNode?.port.postMessage({ type: "loop", active, start, end }),
      beatgrid: () => this.beatgrid,
      duration: () => this.duration,
      playing: () => this._playing,
      loaded: () => this._loaded,
      quantize: () => this.quantizeOn,
      quantizeCues: () => this.quantizeOn && this.gridLockCues,
      snapUnit: () => snapUnit(this.skipBeats),
      onLoopEdit: (edit) => this.onLoopEdit?.(edit),
    });
    // The FX rack is the deck's channel-strip device chain. The EQ is the first
    // (pinned, but reorderable) device; new effects (delay/reverb/chorus) slot in
    // after it. The deck keeps a direct `this.eq` reference so the EQ proxy methods
    // (and the curve UI, automix, MIDI, the color filter) address it without going
    // through the rack — the rack only owns ROUTING.
    this.eq = new Eq3(ctx);
    this.rack = new FxRack(ctx);
    this.rack.add(this.eq);
    // rack(eq → …) -> trim -> level(output) -> crossfader. The one-knob "filter" now drives
    // the EQ's own HP/LP cut nodes (see applyFilter) — there's no separate color-filter node.
    this.trimNode = ctx.createGain();
    this.output = ctx.createGain();
    this.rack.output.connect(this.trimNode);
    // CUT (FX2): its own gain between trim and the channel fader, so the fader keeps working
    // through a cut and the headphone cue (tapped off trim, below) still hears the track.
    this.cutNode = ctx.createGain();
    this.trimNode.connect(this.cutNode);
    this.cutNode.connect(this.output);
    // Pre-fader headphone cue (PFL) tap: a parallel send off the trim node (post-EQ,
    // BEFORE the channel fader/crossfader) so a deck can be auditioned in the cue
    // device even while faded out of the master mix. Starts silent (gain 0);
    // AudioEngine connects cueSend to the cue bus — see setCueSinkId.
    this.cueSend = ctx.createGain();
    this.cueSend.gain.value = 0;
    // ★ Tapped BEFORE the channel fader, which now sits inside the rack after the EQ (FxRack.fader),
    // so a deck faded out of the mix is still previewable. cueTrim mirrors the trim, so gain
    // matching still reads in the headphones.
    this.cueTrim = ctx.createGain();
    this.rack.preFader.connect(this.cueTrim);
    this.cueTrim.connect(this.cueSend);
    // Post-fader meter tap: a channel splitter feeding two analyser sinks (no
    // onward connection) so the meter reads exactly what feeds the crossfader,
    // per channel, without altering the audio path.
    const split = ctx.createChannelSplitter(2);
    this.meterL = ctx.createAnalyser();
    this.meterR = ctx.createAnalyser();
    this.meterL.fftSize = 1024;
    this.meterR.fftSize = 1024;
    this.meterBuf = new Float32Array(1024);
    this.output.connect(split);
    split.connect(this.meterL, 0);
    split.connect(this.meterR, 1);
    // Pre-rack spectrum tap (raw track entering the channel) — a silent analyser sink
    // on the rack input, for the curve's PRE/POST spectrum toggle.
    this.meterPre = ctx.createAnalyser();
    this.meterPre.fftSize = 1024;
    this.rack.input.connect(this.meterPre);
    // The jog/scratch/motor physics, wired to this deck's transport via bound callbacks
    // (its platter state + the scratch worklet stay private; mirrors the loops/eq/rack
    // composition). Deck's bend/clock read its phase via `this.jog.jogging`.
    this.jog = new JogEngine(ctx, {
      position: () => this.position(),
      startOffset: () => this.startOffset,
      setStartOffset: (v) => { this.startOffset = v; },
      playing: () => this._playing,
      setPlaying: (v) => { this._playing = v; },
      loaded: () => this._loaded,
      duration: () => this._duration,
      rate: () => this._rate,
      effRate: () => this.effRate(),
      play: () => this.play(),
      pause: () => this.pause(),
      spawnSource: (at) => this.spawnSource(at),
      stopSource: () => this.stopSource(),
      clearBend: () => this.clearBend(),
      connectScratch: (node) => { node.connect(this.rack.inject); }, // no stem tap carries a scratch — see FxRack.inject
      slipArm: () => this.slipArm(),
      slipArmForce: () => this.slipArmForce(),
      slipReleasePos: () => this.slipReleasePos(),
      loopBounds: () => (this.loop?.active ? { start: this.loop.start, end: this.loop.end } : null),
    });
  }

  /** Instantaneous post-fader peak per channel in dBFS (−100 = silence … 0 = full
   *  scale). No smoothing — the UI applies its own meter ballistics, so it's safe
   *  to call from several meters a frame. */
  meterStereo(): { l: number; r: number } {
    return { l: peakDb(this.meterL, this.meterBuf), r: peakDb(this.meterR, this.meterBuf) };
  }

  get playing() {
    // During a soft-start ramp the audio is spinning up but the transport INTENT is
    // "playing", so the UI / emit / session see play immediately (a brake reads paused —
    // _playing is already false there). Internal logic uses the _playing field directly.
    return this._playing || this.jog.ramping === "start";
  }
  get duration() {
    return this._duration;
  }
  get tempo() {
    return this._tempo;
  }
  get rate() {
    return this._rate;
  }
  get keylock() {
    return this._keylock;
  }

  /** Turn the per-stem taps on or off. OFF is the default and costs nothing anywhere: the worklet
   *  skips the per-group overlap-add and allocates no side FIFOs, and no nodes exist here.
   *  ⚠ While ON the producer is forced to WSOLA — the phase vocoder sums the stems before its FFT
   *  by design, so per-stem taps there would cost four FFTs a frame instead of one. */
  setStemTaps(on: boolean) {
    if (on === this.stemTapsOn) return;
    this.stemTapsOn = on;
    this.stretchNode?.port.postMessage({ type: "taps", on });
    if (!on && this.stemTapNodes) {
      for (const g of this.stemTapNodes) { try { g.disconnect(); } catch { /* ignore */ } }
      this.stemTapNodes = null;
    }
  }
  get stemTapsEnabled() { return this.stemTapsOn; }
  /** The tap for one stem by CHAIN BIT position (0=DRUM 1=BASS 2=VOICE 3=INST, see CHAIN_STEM_ORDER)
   *  — a GainNode fed by the matching worklet
   *  output. Turns the taps on as a side effect, because asking for one is the only reason to have
   *  them. Null if no stretch node is attached yet (pre-gesture); ask again after attach. */
  stemTap(index: number): GainNode | null {
    const node = this.stretchNode;
    if (!node || index < 0 || index > 3) return null;
    if (!this.stemTapsOn) this.setStemTaps(true);
    if (!this.stemTapNodes) {
      this.stemTapNodes = [];
      for (let g = 0; g < 4; g++) {
        const n = this.ctx.createGain();
        try {
          node.connect(n, g + 1); // output 0 is the mix; 1..4 are the stems
        } catch {
          /* a node built before taps existed (1 output) — leave it silent rather than throw */
        }
        this.stemTapNodes.push(n);
      }
    }
    // ★ BY NAME, NOT BY POSITION (operator, 2026-11-08: the chain's stem buttons were "mismatched").
    // `index` is a CHAIN BIT (1=drums 2=bass 4=vocals 8=other: the picker, the chips and the chain
    // presets), but the worklet's outputs follow the order the stems were PUSHED in, which is
    // STEM_NAMES (vocals, drums, bass, other). Indexing one with the other routed D→vocals,
    // B→drums, V→bass; only I happened to line up.
    const g = STEM_NAMES.indexOf(CHAIN_STEM_ORDER[index]);
    return g >= 0 ? this.stemTapNodes[g] : null;
  }

  /** Attach (or hot-swap) the unified time-stretch worklet — THE playback engine: it owns the
   *  playhead, looping, stems, and tempo+pitch, and its output feeds the rack (→ EQ → fader).
   *  Re-attach reloads the current PCM and re-sends speed/pitch (they're port messages). */
  attachStretchNode(node: AudioWorkletNode) {
    this.stemTapNodes = null; // the taps belong to the OLD node; rebuilt lazily against the new one
    if (this.stretchNode) {
      try {
        this.stretchNode.disconnect();
      } catch {
        /* ignore */
      }
    }
    node.connect(this.rack.input);
    this.stretchNode = node;
    node.port.onmessage = (e: MessageEvent) => {
      const m = e.data as { type?: string };
      if (m?.type === "diag") { this.lastDiag = e.data as Record<string, number>; return; }
      if (m?.type === "ended" && this.running) {
        this._playing = false;
        this.running = false;
        this.startOffset = this._duration;
        this.onEnded?.();
      }
    };
    // (Re)load the current PCM in case a track was set before the node attached, and
    // re-assert the current tempo/pitch (now port messages, so they must be re-sent).
    this.loadEnginePcm();
    if (this.stemTapsOn) {
      node.port.postMessage({ type: "taps", on: true });
      // The taps belonged to the previous node; the rack is holding dead references until it
      // re-asks. A hot-swap mid-set (or the first attach after a chain was configured before the
      // gesture that built the engine) is exactly when a stem chain would otherwise go silent.
      this.rack.setStemSource((i) => this.stemTap(i));
    }
    this.stretchNode?.port.postMessage({ type: "speed", value: this.effRate() });
    this.updatePitch();
  }

  // Pack the current PCM (mix, or 4 time-aligned stems in STEM_NAMES order) into
  // fresh INT16 arrays and hand them to the stretch engine (transferred — the deck
  // keeps its own AudioBuffer for the waveform/analysis). int16 HALVES the audio-
  // thread footprint vs float32, which is what lets 4 stems × 2 decks fit on a phone
  // (the OOM that kept mobile mix-only). The worklet runs ONE WSOLA search over the
  // gain-weighted sum and overlap-adds all groups, so there's no per-stem stretch
  // duplication — the stems are resident once. The engine owns playback from here;
  // this is the only place it gets audio.
  /** `seamless`: the new PCM is the SAME audio at the same position (a stem set landing under a playing
   *  deck: all stems at unity sum to the mix), so the engine swaps it in and keeps playing — see the
   *  worklet's loadPcm. */
  private loadEnginePcm(seamless = false) {
    const node = this.stretchNode;
    const buf = this.buffer;
    const useStems = !!this.stems;
    this.engineReloadOwed = false; // whatever was owed, this call is the reload
    // ★ A SET THAT NEVER ARRIVED. Checked BEFORE the early return, because the case that matters most
    // is exactly the one that returns early: on mobile the mix buffer can be gone too, and then this
    // function would load NOTHING and the deck would be silent under lit stem controls. See
    // stemsLost.ts. Reset to honest no-stems (controls dim, hasStems false so no host streams a view it
    // does not have) and ask the app to derive again — after this load finishes, not during it.
    if (stemsLostOnLoad({ nodeAttached: !!node, loadingStems: useStems, stemsLoaded: this.stemsLoaded, remote: this.remoteStems })) {
      const lostVideoId = this.stemsVideoId;
      this.stemsLoaded = false;
      this.syncStemTaps(); // stems leaving changes whether stem chains can be honoured
      this.stemsNeural = false;
      this.stemsVideoId = null;
      this.stemPyramids = null;
      this.engineStems = false;
      this.lastAppliedStemId = undefined;
      queueMicrotask(() => this.onStemsLost?.(lostVideoId));
    }
    // Need a source: stems play from `this.stems`, the plain mix from `buf`. On mobile we
    // release `buf` once stems are packed (releaseMixBuffer), so a stems pack must NOT be
    // gated on `buf` — only the mix path requires it.
    if (!node || (!useStems && !buf)) return;
    // ★ lastAppliedStemId DESCRIBES WHAT THE ENGINE HOLDS, so it is maintained HERE — the only place the
    // engine gets audio — not only at the sites that clear stems. From this line on the engine is about
    // to be (re)loaded; if that load is the MIX, no stem set is applied any more. The per-site resets
    // (setBuffer, markRemoteStems, loadPackedStems) missed a fifth path: a stretch-node REATTACH after
    // the float32 release (mobile always; desktop over 480 s) repacks the mix because `this.stems` is
    // null, while stemsLoaded stays true and the id survives — so a later re-apply of the same set was
    // skipped and the deck played the plain mix under stem controls. Owning the invariant at the
    // chokepoint covers that path and any future one.
    if (!useStems) this.lastAppliedStemId = undefined;
    // Mobile packs INT16 (halves the audio-thread footprint so 4 stems × 2 decks fit a
    // phone). Desktop keeps raw FLOAT32 — RAM is plentiful and a `.slice` memcpy is far
    // cheaper than a per-sample pack loop on the load path (the pack froze the main
    // thread ~0.2 s per stem swap; the seamless re-seat below tolerates it, but desktop
    // shouldn't pay it at all).
    const packInt16 = isMobileDevice();
    // On mobile + stems, FUSE the base waveform envelope (min/max + low/mid/high bands)
    // into the SAME pass that packs int16. That lets setStems free the raw ~460 MB
    // float32 stems the instant the handoff completes, instead of holding them across
    // the async pyramid build — the lingering that caused the two-deck ~1.15 GB iOS peak
    // (it collapses to the single-deck ~800 MB). Desktop keeps the buffers + async build.
    const wantBase = packInt16 && useStems;
    this.pendingStemBase = wantBase ? ({} as Record<StemName, StemBaseLevel>) : null;
    const gL: (Int16Array | Float32Array)[] = [];
    const gR: (Int16Array | Float32Array)[] = [];
    const transfer: ArrayBuffer[] = [];
    const pushGroup = (b: AudioBuffer, name?: StemName) => {
      const n = b.length;
      const fL = b.getChannelData(0);
      const fR = b.numberOfChannels > 1 ? b.getChannelData(1) : fL;
      let L: Int16Array | Float32Array;
      let R: Int16Array | Float32Array;
      if (packInt16 && wantBase && name) {
        // Fused: pack int16 AND accumulate the base min/max + band envelope in one
        // traversal of the float32 (matches buildStemPyramidsLazy's math exactly).
        const li = new Int16Array(n);
        const ri = new Int16Array(n);
        const sr = b.sampleRate;
        const cnt = Math.max(1, Math.ceil(n / STEM_BASE_BUCKET));
        const min = new Float32Array(cnt);
        const max = new Float32Array(cnt);
        const low = new Float32Array(cnt);
        const mid = new Float32Array(cnt);
        const high = new Float32Array(cnt);
        const aLow = 1 - Math.exp((-2 * Math.PI * 200) / sr);
        const aMid = 1 - Math.exp((-2 * Math.PI * 2000) / sr);
        let lp200 = 0, lp2000 = 0, lSum = 0, mSum = 0, hSum = 0;
        let maxLow = 1e-9, maxMid = 1e-9, maxHigh = 1e-9, bMin = 1, bMax = -1, c = 0, bi = 0;
        for (let i = 0; i < n; i++) {
          const fl = fL[i], fr = fR[i];
          const sl = fl * 32767, srr = fr * 32767;
          li[i] = sl < -32767 ? -32767 : sl > 32767 ? 32767 : Math.round(sl);
          ri[i] = srr < -32767 ? -32767 : srr > 32767 ? 32767 : Math.round(srr);
          const s = (fl + fr) * 0.5;
          lp200 += aLow * (s - lp200);
          lp2000 += aMid * (s - lp2000);
          const lo = lp200, md = lp2000 - lp200, hi = s - lp2000;
          if (s < bMin) bMin = s;
          if (s > bMax) bMax = s;
          lSum += lo * lo; mSum += md * md; hSum += hi * hi;
          if (++c >= STEM_BASE_BUCKET || i === n - 1) {
            const lv = Math.sqrt(lSum / c), mv = Math.sqrt(mSum / c), hv = Math.sqrt(hSum / c);
            min[bi] = bMin; max[bi] = bMax; low[bi] = lv; mid[bi] = mv; high[bi] = hv;
            if (lv > maxLow) maxLow = lv;
            if (mv > maxMid) maxMid = mv;
            if (hv > maxHigh) maxHigh = hv;
            bi++; bMin = 1; bMax = -1; lSum = mSum = hSum = 0; c = 0;
          }
        }
        for (let i = 0; i < cnt; i++) { low[i] /= maxLow; mid[i] /= maxMid; high[i] /= maxHigh; }
        this.pendingStemBase![name] = { min, max, low, mid, high, length: n, sampleRate: sr, bucket: STEM_BASE_BUCKET };
        L = li;
        R = ri;
      } else if (packInt16) {
        const li = new Int16Array(n);
        const ri = new Int16Array(n);
        for (let i = 0; i < n; i++) {
          // round-to-nearest, full-scale ±32767 (symmetric, unity gain); clamp the rare
          // inter-sample / source overshoot beyond ±1.0.
          const sl = fL[i] * 32767;
          const sr = fR[i] * 32767;
          li[i] = sl < -32767 ? -32767 : sl > 32767 ? 32767 : Math.round(sl);
          ri[i] = sr < -32767 ? -32767 : sr > 32767 ? 32767 : Math.round(sr);
        }
        L = li;
        R = ri;
      } else {
        L = fL.slice();
        R = fR.slice();
      }
      gL.push(L);
      gR.push(R);
      transfer.push(L.buffer as ArrayBuffer, R.buffer as ArrayBuffer);
    };
    // Stems → 4 engine groups (drives the per-stem mixer); else the single mix.
    // Mobile loads stems too — the iPhone silent-playback bug was the worklet's
    // AudioParams, not memory, so there's no reason to starve the phone of the mixer.
    if (useStems) for (const name of STEM_NAMES) pushGroup(this.stems![name], name);
    else pushGroup(buf!); // guard above guarantees buf when !useStems
    this.engineStems = useStems;
    // Track length comes from whichever source we packed — `buf` may be null (mobile, mix
    // released after a stems pack), so read it from the first stem in that case.
    const length = useStems ? this.stems![STEM_NAMES[0]].length : buf!.length;
    // Resident-byte tally for the seatbelt: sum the group buffers we're handing off (stems only;
    // the mix isn't counted as stem memory). Read BEFORE postMessage detaches them.
    this._stemBytes = useStems ? gL.reduce((s, a, i) => s + a.byteLength + gR[i].byteLength, 0) : 0;
    // iOS OOM instrumentation (#69/#70): the transient PEAK is HERE — the int16 groups (gL/gR)
    // are built AND `this.stems` still holds all 4 float32 AudioBuffers AND the float32 mix may be
    // live, all on top of the other deck's resident int16. Breadcrumb the computed total before the
    // postMessage detaches the int16 and setStems frees the float32. This proves/refutes the
    // load-transient theory before we refactor the pack. See pcmMeter.ts / docs/engine-stem-paging.md.
    if (useStems) {
      const f32 = STEM_NAMES.reduce((s, name) => {
        const b = this.stems![name];
        return s + b.length * b.numberOfChannels * 4;
      }, 0);
      const mixB = this.buffer ? this.buffer.length * this.buffer.numberOfChannels * 4 : 0;
      pcmMark(`deck${this._meterId} stempack`, f32 + this._stemBytes + mixB);
    }
    node.port.postMessage({ type: "loadPcm", gL, gR, length, int16: packInt16, seamless }, transfer);
    this.engineMix = useStems ? null : { node, buf: buf! };
    // Steady state after the handoff: int16 lives in the worklet, the float32 stems get freed next
    // (setStems). This is what each deck contributes to the resident total for the next load's peak.
    if (useStems) pcmResident(this._meterId, this._stemBytes);
  }

  /** Push WSOLA engine config (grain/search/stride + transient/AA toggles) to the worklet. */
  configureStretch(cfg: StretchEngineConfig) {
    this.stretchNode?.port.postMessage({ type: "config", ...cfg });
  }

  setKeylock(on: boolean) {
    this._keylock = on;
    this.updatePitch();
  }

  /** Pin key-lock OFF (Smart Fader): keeps the tempo-pitch GLIDE alive AND stops setPitch from
   *  silently re-enabling key-lock when the key is nudged mid-transition — so a manual KEY shift
   *  rides ON TOP of the glide (additive) instead of killing it. Unpin restores normal behaviour. */
  setKeylockPinnedOff(on: boolean) {
    this._keylockPinnedOff = on;
    if (on && this._keylock) {
      this._keylock = false;
      this.updatePitch();
    }
  }
  get keylockPinnedOff() {
    return this._keylockPinnedOff;
  }

  /** Wire the scratch resampler in parallel with the source (into the channel input, raw
   *  pitch — scrubbing should pitch like vinyl). The JogEngine owns the node + its PCM. */
  attachScratchNode(node: AudioWorkletNode) {
    this.jog.attachNode(node);
  }

  // De-tangled pitch: the stretch engine takes a `pitch` factor INDEPENDENT of
  // tempo (the engine handles time-stretch separately), so there is no 1/rate
  // correction. key-lock ON → pitch = the musical key shift only; key-lock OFF →
  // pitch also rides the tempo rate (vinyl: faster = higher).
  private updatePitch() {
    const shift = Math.pow(2, this._pitchSemis / 12);
    const pitch = this._keylock ? shift : this.effRate() * shift;
    // Port message, not an AudioParam — the worklet de-zippers it (see stretchWorklet).
    this.stretchNode?.port.postMessage({ type: "pitch", value: pitch });
  }

  /** Musical key shift in semitones (−24 … +24, up to ±2 octaves). Engages key-lock
   *  so the shift is pitch-only (tempo-independent). */
  get pitch() {
    return this._pitchSemis;
  }
  setPitch(semis: number) {
    this._pitchSemis = Math.max(-24, Math.min(24, Math.round(semis))); // up to ±2 octaves (PITCH_RANGES)
    // A manual key shift normally engages key-lock (pitch-only) — UNLESS pinned off (Smart Fader),
    // where the nudge must add to the live tempo-pitch glide rather than freeze it.
    if (this._pitchSemis !== 0 && !this._keylockPinnedOff) this._keylock = true;
    this.updatePitch();
    this.onPitchChange?.(); // AudioEngine KEY hook: master→slave follow / release
  }
  /** The track's key after the current pitch shift (null if un-analysed). */
  get effectiveKey(): KeyInfo | null {
    return this.key ? shiftKey(this.key, this._pitchSemis) : null;
  }
  /** LIVE sounding pitch shift in semitones — the integer manual `pitch` PLUS the continuous
   *  tempo-induced shift when key-lock is OFF (the Smart-Fader / vinyl glide). Equals `pitch`
   *  when key-locked. Lets the UI surface the sub-semitone drift that `pitch` alone hides. */
  get livePitchSemis(): number {
    const r = this.shownRate();
    return this._pitchSemis + (this._keylock || r <= 0 ? 0 : 12 * Math.log2(r));
  }
  /** The rate the READOUTS show: the fader and a live bend, not the SYNC phase-lock's trim. The trim
   *  is the lock pulling the beat into place (measured: +2.4 % for a second after a SYNC), so counting
   *  it made a freshly synced deck read 156.18 BPM against a 152.8 master and its key drift by cents
   *  (operator, 2026-11-16: "revisit the ui feedback" of a sync with key lock off). A follower shows
   *  the anchor's streamed rate, which is what the anchor shows plus its own trim. */
  private shownRate(): number {
    if (this._followRate != null && this._followRate > 0) return clampEngineRate(this._followRate);
    return clampEngineRate(this._rate * (1 + this._bend));
  }
  /** The track's key at the LIVE sounding pitch (nearest semitone) — tracks the glide, unlike
   *  `effectiveKey` which counts only the integer manual shift. */
  get liveKey(): KeyInfo | null {
    return this.key ? shiftKey(this.key, Math.round(this.livePitchSemis)) : null;
  }
  /** BPM after the tempo fader is applied. */
  get effectiveBpm(): number | null {
    return this.beatgrid ? this.beatgrid.bpm * this._rate : null;
  }
  /** The SOUNDING tempo, % — the fader plus a live bend (the outer jog ring, a lane nudge), without the
   *  sync phase-lock's momentary trim (shownRate); on a follower, the anchor's streamed rate. Equals `tempo` at rest (operator,
   *  2026-11-16: "when using the outer jog wheel the tempo and pitch react in real time"). */
  get liveTempo(): number {
    return (this.shownRate() - 1) * 100;
  }
  /** BPM at the sounding rate (see liveTempo). */
  get liveBpm(): number | null {
    return this.beatgrid ? this.beatgrid.bpm * this.shownRate() : null;
  }

  async loadArrayBuffer(data: ArrayBuffer) {
    this.setBuffer(await decodeAudio(this.ctx, data));
  }

  setBuffer(buffer: AudioBuffer, beatgrid: Beatgrid | null = null) {
    this.stopSource();
    this._playing = false;
    this.startOffset = 0;
    this._syncTrim = 0; // a new track invalidates any inherited phase-lock trim
    this.cancelQuantized(); // a start or jump queued for the old track
    this.loops.reset();
    this.jog.reset(); // cancel any platter coast + stale the scratch PCM
    // Drop any decaying pitch-bend (the platter reset above handled the jog half).
    if (this.bendRaf) {
      if (typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(this.bendRaf);
      this.bendRaf = 0;
    }
    this._bend = 0;
    this._bendAcc = 0;
    this._ringVel = 0;
    this.stems = null; // new track: drop stems until re-derived, reset mutes to all-on
    this.lastAppliedStemId = undefined; // INVALIDATION: the engine gets the plain mix
    this.stemsLoaded = false;
    this.syncStemTaps(); // stems arriving or leaving changes whether stem chains can be honoured
    this.stemsNeural = false; // ...and it is NOT this track's neural split until one lands
    this.stemsVideoId = null;
    this.stemMuted = { vocals: false, drums: false, bass: false, other: false };
    this.stemGain = { vocals: 1, drums: 1, bass: 1, other: 1 };
    this.stemPyramids = null;
    this.buffer = buffer;
    this._duration = buffer.duration;
    this._loaded = true;
    this.beatgrid = beatgrid;
    this.key = null; // re-set by the caller from the track analysis
    this._pitchSemis = 0;
    this.updatePitch();
    this._loudness = null; // recompute lazily for the new track
    this.loadEnginePcm(); // hand the mix PCM to the stretch engine — scratch reads it live from there
    for (const name of STEM_NAMES) this.rampStem(name); // reset engine stem gains to all-on
  }

  /** ★ EJECT: back to an empty deck, as if nothing had ever been loaded. A set replay (and a follower)
   *  meets a deck the recording or the anchor had EMPTY; all it could do was pause, so the deck went on
   *  showing, and holding, whatever was on it before: often the viewer's own track (operator's list,
   *  2026-12-20, item 1). It undoes exactly what setBuffer and the stem loads set up, and tells the
   *  stretch engine to drop its PCM (the worklet's `clear`, which until now nothing sent). What belongs
   *  to the DECK rather than the track stays: the FX rack and chains, EQ, fader, trim, tempo range,
   *  key-lock. Idempotent. */
  eject(): void {
    this.stopSource();
    this._playing = false;
    this.startOffset = 0;
    this._syncTrim = 0;
    this.cancelQuantized();
    this.loops.reset();
    this.jog.reset();
    if (this.bendRaf) {
      if (typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(this.bendRaf);
      this.bendRaf = 0;
    }
    this._bend = 0;
    this._bendAcc = 0;
    this._ringVel = 0;
    this.stems = null;
    this.lastAppliedStemId = undefined;
    this.stemsLoaded = false;
    this.syncStemTaps();
    this.stemsNeural = false;
    this.stemsVideoId = null;
    this.remoteStems = false;
    this.engineStems = false;
    this.stemPyramids = null;
    this.stemMuted = { vocals: false, drums: false, bass: false, other: false };
    this.stemGain = { vocals: 1, drums: 1, bass: 1, other: 1 };
    for (const name of STEM_NAMES) this.rampStem(name);
    this.buffer = null;
    this._duration = 0;
    this._loaded = false;
    this.beatgrid = null;
    this.key = null;
    this._pitchSemis = 0;
    this.updatePitch();
    this._loudness = null;
    if (this._stemBytes) pcmResident(this._meterId, 0); // nothing of this deck's is resident now
    this._stemBytes = 0;
    this.engineMix = null;
    this.engineReloadOwed = false;
    this.stretchNode?.port.postMessage({ type: "clear" });
  }

  /** Pay a deferred clear-to-mix reload (see engineReloadOwed): the load that cleared stems up front
   *  ended without a setBuffer, so the engine still holds the old track's stems while the deck says
   *  plain mix. No-op when nothing is owed. */
  settleEngine(): void {
    if (this.engineReloadOwed) this.loadEnginePcm(this._playing);
  }

  /** Release the decoded float32 mix buffer (~92 MB) — called on MOBILE once this deck's stems
   *  are packed into the worklet, since the worklet stems are the audio source from then on and
   *  the float32 mix is dead weight (the dominant steady-state cost of following a 2-deck session
   *  with stems on a phone). Playback/seek/duration run off `_loaded`/`_duration`; loudness is
   *  force-cached first; the waveform uses the LOD pyramid (no raw-PCM read on mobile). Cost:
   *  scratch and a revert-to-plain-mix (setStems(null)) need a re-load until then — fine for a
   *  phone following a stem session. The caller also drops the shared trackCache reference
   *  (dropCachedBuffer) — BOTH must go for the buffer to actually free. No-op if already gone. */
  releaseMixBuffer() {
    if (!this.buffer) return;
    // ★ NEVER FREE THE ONLY AUDIO THE ENGINE COULD PLAY. Callers release the mix because "stems are the
    // worklet's audio source now" — false when stems were applied before the playback node attached, in
    // which case the engine holds nothing. Freeing the mix then left a deck that loads NOTHING on attach:
    // silent. Keeping ~92 MB until the engine truly holds stems costs far less than the float32 set the
    // stem release still frees, and the caller's next successful apply releases it.
    if (!this.engineStems) return;
    void this.loudness; // force the lazy RMS scan to cache `_loudness` before the buffer drops
    this.buffer = null;
  }

  // --- stems -----------------------------------------------------------------
  // A track can carry 4 time-aligned stem buffers (vocals/drums/bass/other) that
  // share the deck's clock, loop and tempo. With stems set, playback sums their
  // per-stem gains so any can be muted live; with all on the sum IS the mix.
  /** Resident int16 stem bytes this deck handed to the worklet (0 = mix-only). Feeds the
   *  mobile stem-load seatbelt so two long stem sets can't blow the iOS memory ceiling. */
  get stemBytes(): number {
    return this.stemsLoaded ? this._stemBytes : 0;
  }
  get hasStems(): boolean {
    return this.stemsLoaded;
  }
  /** ★ THE FLOAT32 MIX THIS DECK IS STILL HOLDING, in bytes. The counterpart to stemBytes, and it
   *  did not exist — so the one allocation that is ALWAYS present on the plain path was the one
   *  nothing could count. 4 bytes per sample per channel: ~92 MB for a 4-minute 48 kHz stereo
   *  track, ~230 MB for a ten-minute one, which is why "large tracks" is the operator's own
   *  description of when the tab dies. releaseMixBuffer only frees this when the engine holds
   *  STEMS (see its guard), so on an ordinary mobile load it is never released at all. */
  get mixBytes(): number {
    const b = this.buffer;
    return b ? b.length * b.numberOfChannels * 4 : 0;
  }
  /** The single invariant the whole session path keys on: this deck has its OWN local
   *  stems (real buffers / pyramids), NOT a mirrored host view. Snapshots advertise this
   *  (never remote-only stems), extractStemView only serialises this, and a guest only
   *  mirrors when this is false — so reuse one getter instead of `hasStems && !remoteStems`
   *  scattered at each site (where the two could drift). */
  get ownStems(): boolean {
    return this.stemsLoaded && !this.remoteStems;
  }
  /** Should the per-stem mixer cells render? For LOCAL stems (desktop split/neural/DSP)
   *  → yes the moment they're loaded. For a REMOTE-display deck (a mobile guest mirroring
   *  a host) → only once the host's 4-lane envelopes have actually arrived (stemPyramids),
   *  so the cells never sit above a single combined waveform when the host hasn't — or
   *  can't — stream them. That mismatch (controls with no stems behind them) reads as a bug. */
  get stemControlsReady(): boolean {
    return this.stemsLoaded && (!this.remoteStems || this.stemPyramids != null);
  }
  // True when stems are present only as REMOTE display/control (no local buffers) —
  // this device is a controller for a host that has stems. Lets the UI/deep-zoom know
  // there's no local PCM to read (stemChannel returns null → LOD/envelope only).
  remoteStems = false;
  /** Mark that stems EXIST for this deck WITHOUT holding their buffers — for a device
   *  acting as a remote controller of a host that has stems. The mixer cells light up
   *  and reflect/drive the host's per-stem state over the session; local audio stays
   *  the plain mix (engineStems stays false, so rampStem no-ops). The 4-lane waveform
   *  fills in when the host's stem envelopes arrive (setRemoteStemView, phase 2). */
  markRemoteStems(present: boolean, neural = true) {
    this.remoteStems = present;
    this.lastAppliedStemId = undefined; // INVALIDATION: a mirror holds no local set
    this.stemsLoaded = present;
    this.syncStemTaps(); // stems arriving or leaving changes whether stem chains can be honoured
    this.stemsNeural = present && neural;
    if (!present) this.stemPyramids = null;
  }
  /** HOST: snapshot this deck's stem waveform envelopes for transmission to remotes.
   *  null until the neural pyramids are built. Coarse level → small payload. */
  extractStemView(videoId?: string): StemView | null {
    // A remote-display deck holds the HOST's envelopes (rebuilt via setRemoteStemView),
    // not its own — it must never re-publish them, or a granted/clock remote would
    // overwrite the host's real stem view with a coarser re-derivation (feedback).
    if (!this.ownStems) return null;
    const py = this.stemPyramids;
    // Stream whenever REAL local stem pyramids exist — neural OR DSP. (Previously
    // neural-only, which stranded a DSP-stem host: it advertised hasStems in the snapshot
    // — so a mobile guest lit up the stem cells — yet extractStemView refused to serialise
    // the view, so the guest's 4-lane waveform never arrived. Controls over a single
    // combined waveform, permanently. DSP pyramids carry band energy too, so they colour fine.)
    if (!py) return null;
    const stems = {} as Record<StemName, { min: string; max: string }>;
    // Each stem picks its own LOD level below, while the view ships ONE bucket/length/sampleRate —
    // the last stem's. Record what each one actually chose so the two can be compared. See
    // stemViewGeometry.ts: if they ever disagree, the mis-described lanes collapse mid-track on the
    // receiving device, which is the 2026-09-15 report (thread f2b8f545).
    const picks: StemPick[] = [];
    const bands = {} as Record<StemName, { low: string; mid: string; high: string }>;
    // BAND_BUCKETS and MAX_BUCKETS now live in stemViewBudget.ts, because the SERVER derives its
    // wire bound from them — the ceiling is a shared invariant and belongs to neither side alone.
    let bucket = 256;
    let length = 0;
    let sampleRate = this.ctx.sampleRate;
    for (const name of STEM_NAMES) {
      const p = py[name];
      if (!p || !p.levels.length) return null;
      length = p.length;
      sampleRate = p.sampleRate;
      // Pick a level coarse enough to cap the BUCKET COUNT, so a long track's envelope
      // stays small: a 1024-sample floor (≈2× the old 2048 → visibly finer guest lanes),
      // coarsened further once a long track would blow past ~4500 buckets. The byte
      // ceiling stays bounded for the 4-deck payload; oversized still rides in-memory only
      // (the DO 128 KiB cap — see server/room.ts), it just won't persist.
      const minBucket = Math.max(1024, Math.ceil(p.length / MAX_BUCKETS));
      const lvl = p.levels.find((l) => l.bucket >= minBucket) ?? p.levels[p.levels.length - 1];
      bucket = lvl.bucket;
      picks.push({ name, bucket: lvl.bucket, length: p.length, sampleRate: p.sampleRate });
      stems[name] = { min: i8ToB64(quantizeI8(lvl.min)), max: i8ToB64(quantizeI8(lvl.max)) };
      // Coarse band energy (0..1) → int8 → base64, downsampled to ≤768 buckets.
      const bb = Math.min(BAND_BUCKETS, lvl.min.length);
      bands[name] = {
        low: i8ToB64(quantizeI8(downsampleAvg(lvl.low, bb))),
        mid: i8ToB64(quantizeI8(downsampleAvg(lvl.mid, bb))),
        high: i8ToB64(quantizeI8(downsampleAvg(lvl.high, bb))),
      };
    }
    // ★ REPORT, DO NOT REPAIR. Nobody has shown the four stems CAN choose different levels — one
    // separation, one length — so this changes nothing about what is sent; it turns "can this
    // happen?" into an answer from the machine that actually produced the envelopes. If it ever
    // fires, the repair is a per-stem geometry on the wire, which is a schema change and needs both
    // peers' agreement, not a quiet normalisation here.
    const verdict = stemViewGeometryAgrees(picks);
    if (!verdict.agreed) {
      console.warn(
        `[htl] stem view geometry disagrees — ${verdict.disagreeing.join(", ")} differ from ${picks[0]?.name}; ` +
          `the view ships one bucket/length for all four, so those lanes will render against the wrong scale (thread f2b8f545)`,
      );
    }
    return { videoId, length, sampleRate, bucket, stems, bands };
  }
  /** REMOTE: rebuild the 4-lane stem display from a host's transmitted envelopes.
   *  No local PCM — marks remote stems present so the mixer cells light up too. */
  setRemoteStemView(view: StemView): void {
    if (!view?.stems) return;
    const out = {} as Record<StemName, Pyramid>;
    const lanes: StemLane[] = [];
    for (const name of STEM_NAMES) {
      const s = view.stems[name];
      if (!s) return;
      const min = b64ToF32(s.min);
      const max = b64ToF32(s.max);
      // Band energy when the host shipped it (newer peers) → upsampled to the min/max
      // resolution → real rekordbox stem colouring. Omitted → zeroed → flat colour (old peers).
      const b = view.bands?.[name];
      const low = b ? upsampleTo(b64ToF32(b.low), min.length) : undefined;
      const mid = b ? upsampleTo(b64ToF32(b.mid), min.length) : undefined;
      const high = b ? upsampleTo(b64ToF32(b.high), min.length) : undefined;
      out[name] = buildLodPyramid(min, max, view.length, view.sampleRate, view.bucket, low, mid, high);
      lanes.push({ name, samples: min.length });
    }
    // The receiving half of the geometry question (stemLaneGeometry.ts): the host's own check runs
    // before serialisation and cannot see what the wire did. REPORTS only — normalising a
    // mis-described lane here would hide a host bug behind a receiver's repair.
    const laneVerdict = stemLaneGeometryAgrees(lanes, { length: view.length, bucket: view.bucket });
    if (!laneVerdict.agreed) {
      console.warn(
        `[htl] arrived stem lanes disagree — ${[...new Set([...laneVerdict.disagreeing, ...laneVerdict.shortOfClaim])].join(", ")} ` +
          `against ${laneVerdict.expected ?? "?"} buckets claimed by length ${view.length} / bucket ${view.bucket}; ` +
          `those lanes will run out of samples and flatten mid-track (thread f2b8f545)`,
      );
    }
    this.markRemoteStems(true, true);
    this.stemPyramids = out; // markRemoteStems cleared it; set the real envelopes
    this.onStemPyramids?.();
  }
  stemActive(name: StemName): boolean {
    return !this.stemMuted[name];
  }
  /** The stems currently AUDIBLE (un-muted) — used to derive a region's stem set at grab time
   *  ("sample what I'm hearing": solo drums → drums pad; drums+bass on → both). Empty if no stems. */
  activeStems(): StemName[] {
    return this.stemsLoaded ? STEM_NAMES.filter((n) => this.stemActive(n)) : [];
  }
  /** Raw PCM (channel 0) of a stem — for the deep-zoom oscilloscope, which reads the
   *  real signal instead of the 256-sample LOD. The buffers are already resident (the
   *  deck plays them), so this is zero-copy. null when the track has no stems. */
  stemChannel(name: StemName): Float32Array | null {
    return this.stems ? this.stems[name].getChannelData(0) : null;
  }
  /** A stem's full decoded buffer — for the sampler's stem-aware region pads (chop just the
   *  vocal / drums). Resident only on desktop, short tracks (mobile + long tracks release
   *  `this.stems`), so a null here makes the sampler fall back to the full-mix region. */
  stemBuffer(name: StemName): AudioBuffer | null {
    return this.stems ? this.stems[name] : null;
  }

  /** ★ PCM for [start, end) of these stems — however the deck happens to be storing it right now.
   *
   *  ASK FOR WHAT YOU WANT; LET THE OWNER DECIDE WHERE IT LIVES. Returns a buffer plus the offset
   *  INTO it: the resident AudioBuffer sliced in place when there is one (zero-copy), otherwise the
   *  region summed back out of the stretch worklet. null ONLY when this deck genuinely has no local
   *  PCM for that request.
   *
   *  ★ WHY THIS EXISTS RATHER THAN A FLAG THE CALLER CHECKS. The sampler used to gate its
   *  worklet-extract path on `ownStems` — which is not the question it needed answered ("can I get
   *  PCM?"), only a PROXY for it that happened to be true. It held solely because releaseMixBuffer()
   *  has exactly one call site today: free the mix buffer for any OTHER reason (memory pressure, a
   *  cache eviction) and `buffer` is null while `ownStems` is false, so playRegion would return
   *  SILENTLY and every sampler pad would go dead — no throw, no type error, no failing test. That
   *  is the same disease that killed lyrics for the entire life of the feature (see vocalPcm): a
   *  consumer reaching through the deck's MEMORY POLICY instead of asking it a question. The read is
   *  legal and the answer is legitimately "I don't have that". Found by Metron V, whose grep this is. */
  /** ★ regionPcm's SYNCHRONOUS companion: can this deck hand out PCM at all, right now?
   *
   *  Some callers must decide BEFORE they commit to an async round-trip — the sampler's GRAB, for
   *  one, which has to know whether there is anything to capture before it writes a pad. Give them a
   *  real answer rather than leaving them to reconstruct one out of the deck's private fields, which
   *  is how the whole family of bugs above got started.
   *
   *  True whenever the audio is somewhere reachable: the resident float32 mix, or the stretch worklet
   *  holding it as int16 — and the worklet IS the audio source, so if this deck can PLAY the track it
   *  can hand it back. The old test was `!buffer && !ownStems`, and ownStems answers "was this track
   *  separated" — a different question that merely CORRELATED with this one, and only because
   *  releaseMixBuffer() happens to have a single call site. A proxy that happens to be right is a bug
   *  waiting for its trigger. */
  /** A track is loaded and playable. ★ ASK THIS, NOT `buffer`. The float32 mix is freed once
   *  downloaded stems are packed into the worklet (releaseMixBuffer), on desktop as well as phones,
   *  so `!buffer` means "the mix was released", not "nothing is loaded". SYNC read it as the latter
   *  and refused, silently, to engage any deck that had stems (operator, 2026-11-15: "one of the
   *  decks cannot be synced to the other, the sync button is inert"). */
  get isLoaded(): boolean {
    return this._loaded;
  }
  get hasLocalPcm(): boolean {
    return this._loaded && (!!this.buffer || !!this.stretchNode);
  }
  async regionPcm(start: number, end: number, stems?: StemName[]): Promise<RegionPcm | null> {
    const want = stems?.length ? stems : null;
    // Zero-copy when one live buffer covers it: the whole mix, or a single resident stem. A
    // multi-stem subset has no single buffer, so it always sums out of the worklet.
    const live = !want ? this.buffer : want.length === 1 ? this.stemBuffer(want[0]) : null;
    // `shared` says which we handed back, because the caller cannot tell from `offset` alone — a
    // region starting at 0 has offset 0 either way, and mistaking a SHARED buffer for an extracted
    // one would both pin a buffer the pager wants to free and play the whole track instead of a loop.
    if (live) return { buffer: live, offset: start, duration: end - start, shared: true };
    // A stem SUBSET can only come back out of the worklet if the worklet is actually holding stems
    // (a plain-mix deck would hand us silence for a mask it has no groups for).
    if (want && !this.engineStems) return null;
    const b = await this.extractRegion(start, end, want ?? undefined);
    return b ? { buffer: b, offset: 0, duration: b.duration, shared: false } : null;
  }

  /** ★ The vocal stem's PCM for `videoId` — the ONE dependable source, whatever the memory
   *  pager has done with it.
   *
   *  The lyrics aligner reads this. It used to read `stemChannel("vocals")`, which is
   *  `this.stems` — the float32 AudioBuffers. Those are DELIBERATELY FREED: always on the
   *  packed-int16 path (which is every load whose stems come from the cache, i.e. every load
   *  after the first separation), always on mobile, and on desktop past
   *  DESKTOP_FREE_STEMS_SECONDS. So the old Whisper-era transcriber sat waiting four minutes for
   *  a buffer that had been thrown away on purpose, timed out, and fell back to YouTube
   *  captions — every single time. That is why `vocalPcm` exists.
   *
   *  The PCM was never gone: the stretch worklet holds all four stems as int16 (it is the audio
   *  source). So pull it back from THERE when the float32 copy is absent — in short chunks, so
   *  the audio thread never stalls copying a 5-minute track inside one render quantum.
   *
   *  Refuses unless the resident stems are a NEURAL split OF THIS TRACK: a DSP split is too
   *  dirty to transcribe (and would poison the shared pool), and a fresh load asks this question
   *  while the PREVIOUS track's stems are still attached. */
  async vocalPcm(videoId: string): Promise<Float32Array | null> {
    if (!this.stemsLoaded || !this.stemsNeural || !videoId || this.stemsVideoId !== videoId) return null;
    const resident = this.stems?.vocals.getChannelData(0);
    if (resident && resident.length > 16000) return resident; // float32 still here → zero-copy
    const dur = this._duration;
    const node = this.stretchNode;
    if (!node || dur < 1) return null;
    // ~2 s per chunk: a few hundred thousand samples, well under a render quantum's budget, so
    // a playing deck doesn't click. A 5-minute track is ~150 round trips — under a second, once,
    // in front of a decode that takes tens of seconds.
    const CHUNK = 2;
    const out = new Float32Array(Math.ceil(dur * this.ctx.sampleRate));
    let n = 0;
    for (let t = 0; t < dur; t += CHUNK) {
      // Re-check every chunk: a track change mid-pull must abandon it, or we'd hand the aligner
      // a Frankenstein of two songs.
      if (this.stemsVideoId !== videoId) return null;
      const buf = await this.extractRegion(t, Math.min(dur, t + CHUNK), ["vocals"]);
      if (!buf) return null;
      const ch = buf.getChannelData(0);
      if (n + ch.length > out.length) break; // duration/PCM disagree → take what fits
      out.set(ch, n);
      n += ch.length;
    }
    return n > 16000 ? out.subarray(0, n) : null;
  }
  /** Pull a [start,end]-second region's PCM back out of the stretch worklet as a small AudioBuffer.
   *  On mobile the raw mix + stem AudioBuffers are freed once stems pack into the worklet
   *  (releaseMixBuffer + `this.stems = null`), so the local sampler — which slices an AudioBuffer —
   *  has nothing to grab. The int16 PCM still lives in the worklet, so copy just the slice back (a
   *  loop = a few seconds = cheap, no OOM). `stem` picks one stem group; undefined = the full mix
   *  (sum of all groups). Resolves null if the worklet isn't loaded or the node hot-swaps mid-call. */
  extractRegion(start: number, end: number, stems?: StemName[]): Promise<AudioBuffer | null> {
    const node = this.stretchNode;
    if (!node || end - start < 0.02) return Promise.resolve(null);
    // Which stem groups to sum, as a bitmask. -1 = every group (the full mix); a proper subset →
    // just those bits. All-four collapses to the mix (-1) so it takes the cheaper sum-everything path.
    let mask = -1;
    if (stems && stems.length && stems.length < STEM_NAMES.length) {
      mask = 0;
      for (const s of stems) { const g = STEM_NAMES.indexOf(s); if (g >= 0) mask |= 1 << g; }
    }
    const id = ++this.extractSeq;
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (buf: AudioBuffer | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        node.port.removeEventListener("message", onMsg);
        resolve(buf);
      };
      const onMsg = (e: MessageEvent) => {
        const d = e.data as { type?: string; id?: number; length?: number; sampleRate?: number; L?: Float32Array; R?: Float32Array };
        if (d?.type !== "region" || d.id !== id) return; // not our reply (rides alongside the node's onmessage)
        if (!d.length || !d.L || !d.R) return finish(null);
        const buf = this.ctx.createBuffer(2, d.length, d.sampleRate || this.ctx.sampleRate);
        buf.getChannelData(0).set(d.L); // .set (not copyToChannel) sidesteps the ArrayBuffer/SAB generic
        buf.getChannelData(1).set(d.R);
        finish(buf);
      };
      node.port.addEventListener("message", onMsg); // the port is already started (onmessage is set in attachStretchNode)
      timer = setTimeout(() => finish(null), 2000); // safety: never hang if the node swaps out
      node.port.postMessage({ type: "extractRegion", id, start, end, mask });
    });
  }
  /** The knob level for a stem (0..1.5; 1 = unity). */
  stemLevel(name: StemName): number {
    return this.stemGain[name];
  }
  /** Actual gain applied = level, or 0 when muted. */
  private effectiveStemGain(name: StemName): number {
    return this.stemMuted[name] ? 0 : this.stemGain[name];
  }
  // Push a stem's live gain to the engine. The grain overlap-add (~one grain ≈
  // 20 ms) cross-fades the change, so mutes/level moves stay click-free.
  private rampStem(name: StemName) {
    // Mix-only engine (mobile): there are no stem groups to address — and stem index
    // 0 aliases the mix group, so posting would scale the whole mix. Leave it alone.
    if (!this.engineStems) return;
    const index = STEM_NAMES.indexOf(name);
    const value = this.effectiveStemGain(name);
    this.stretchNode?.port.postMessage({ type: "stemGain", index, value });
    this.jog.postStemGain(index, value); // scratch reads the same live mix, not always-unity
  }
  /** Set a stem's level (the mixer knob). Independent of the mute button. */
  setStemGain(name: StemName, level: number) {
    this.stemGain[name] = Math.max(0, Math.min(1.5, level));
    this.rampStem(name);
  }
  /** Attach (or clear with null) the stem buffers. Swaps a live source group over
   *  seamlessly — all-on sums to the same mix, so there's no audible jump. Also
   *  builds the per-stem waveform envelopes so the viewport can render them. */
  setStems(stems: Stems | null, neural = false, videoId?: string, opts?: { deferEngine?: boolean }) {
    // ★ THE SAME SET, APPLIED AGAIN, IS A NO-OP. Applying stems is NOT cheap or idempotent: it
    // restarts the pyramid build, re-packs four stems to int16 on the MAIN THREAD, and re-seats
    // playback. When a remote stem request joins the host's own separation of a track (one shared
    // job — see loadStems), BOTH callers resume on that job's result and both apply it, back to
    // back, at the exact moment stems land. The separation was deduped; the work after it was not.
    // Keyed on object IDENTITY plus the flags, so only a literal re-apply is skipped — a re-analyze
    // produces a NEW object and still replaces the set, which is its whole purpose. Guarding here,
    // not at the callers, covers every ordering (request-then-derive as well as derive-then-request).
    if (
      isSameStemApply(
        { stems: this.stems, appliedId: this.lastAppliedStemId, loaded: this.stemsLoaded, remote: this.remoteStems, neural: this.stemsNeural, videoId: this.stemsVideoId },
        { stems, neural, videoId: videoId ?? null },
      )
    )
      return;
    const applyT0 = performance.now();
    this.lastAppliedStemId = stems ? stemApplyId(stems) : undefined;
    this.stems = stems;
    this.stemsLoaded = !!stems;
    this.syncStemTaps(); // stems arriving or leaving changes whether stem chains can be honoured
    this.stemsNeural = !!stems && neural;
    this.stemsVideoId = stems ? (videoId ?? null) : null;
    // Real local stems (desktop neural OR the on-device DSP baseline) are authoritative —
    // this device plays them, so it's no longer just mirroring a host's remote stem view.
    // Clearing this lets local stems win over a session's streamed envelopes (display + audio
    // stay consistent) and lets the device advertise its own stems again.
    if (stems) this.remoteStems = false;
    // Audio swaps in instantly (all-on === the mix, so it's seamless). The
    // per-stem waveform envelopes are SECOND-CLASS: built lazily off the hot path.
    // KEEP the old envelopes on screen while the new ones build, so upgrading
    // DSP→neural shows the (DSP) quad continuously instead of flashing back to the
    // single mix waveform. Only clear when stems are removed (setBuffer handles a
    // fresh track).
    if (!stems) this.stemPyramids = null;
    const job = ++this.stemPyramidJob;
    // Hand the new PCM (mix or 4 stems) to the engine; resume in place if playing.
    // Sample the playhead AFTER loadEnginePcm, not before: int16-packing 4 stems is a
    // non-trivial main-thread loop, during which the engine keeps playing the old PCM
    // and advances ~0.2 s. Capturing pos beforehand re-seated at that stale point →
    // the engine REPLAYED the gap (the "repeats a few times then plays" stutter on
    // every stem swap). all-on === the mix, so re-seating at the live position is
    // seamless.
    // ★ A SET LANDING UNDER A PLAYING DECK DOES NOT RESTART IT (operator, 2026-11-25: "when stems are
    // lowered or I'm transitioning to another song the current song briefly resets and plays… so it
    // overlaps and makes unwanted noise"). Measured in the app: every set that landed mid-play sent the
    // engine loadPcm and then a hard `start` at the playhead — the queued output thrown away and the
    // grain machinery restarted with no fade, an audible jolt. AUTO defers a set that misses the cue
    // to just after the landing, so it hit right as a transition finished. The set is the same audio
    // at the same position, so the engine swaps it in and carries on; no start.
    const seamless = this._playing;
    // ★ A CLEAR THAT CHANGES NOTHING IN THE ENGINE DOES NOT REACH IT (thread 00a61245). Every post
    // here copies the whole track on the main thread and lands a 50–300 MB message on the AUDIO
    // thread, which every deck shares: measured, the playing deck's render gap went from 11 ms to
    // 14–31 ms in the second each such post landed. Two clears were pure waste: the load path's
    // up-front clear (setBuffer replaces the PCM moments later: deferred, see engineReloadOwed) and
    // the derive step's "no stems" clear on an engine already holding this exact mix (skipped).
    if (!stems && opts?.deferEngine && this.stretchNode) this.engineReloadOwed = true;
    else if (!stems && this.engineHoldsCurrentMix()) this.engineReloadOwed = false;
    else this.loadEnginePcm(seamless);
    for (const name of STEM_NAMES) this.rampStem(name); // re-assert current stem gains
    // Applying a set copies every stem to the engine on THIS thread (hundreds of MB on desktop):
    // time it, so a capture can tell a stem landing from anything else that stalls a frame.
    perfWork("stems.apply", performance.now() - applyT0);
    if (this.pendingStemBase) {
      // Mobile: loadEnginePcm already computed the base envelopes in its pack pass.
      // Build the (cheap, downsampled) LOD ladders from them, publish, and FREE the raw
      // float32 stems NOW — synchronously, before control returns — so a serialized
      // second-deck derive can't overlap this deck's ~460 MB (collapses the iOS peak).
      const base = this.pendingStemBase;
      this.pendingStemBase = null;
      const out = {} as Record<StemName, Pyramid>;
      for (const name of STEM_NAMES) {
        const bse = base[name];
        out[name] = buildLodPyramid(bse.min, bse.max, bse.length, bse.sampleRate, bse.bucket, bse.low, bse.mid, bse.high);
      }
      this.stemPyramids = out;
      this.stems = null; // engine has the int16 PCM, pyramids have the visuals — drop the float32
      this.onStemPyramids?.();
      this.onStemsReady?.();
    } else if (stems) {
      void this.buildStemPyramidsLazy(stems, job); // desktop: async build, keep the buffers
    }
  }
  /** The engine is already playing exactly this deck's plain mix, on the current node. */
  private engineHoldsCurrentMix(): boolean {
    const m = this.engineMix;
    return !this.engineStems && !!m && !!this.buffer && m.node === this.stretchNode && m.buf === this.buffer;
  }
  // Time-sliced min/max envelope build (yields ~every 1M samples) — never blocks,
  // and a newer setStems supersedes an in-flight build via the job token.
  private async buildStemPyramidsLazy(stems: Stems, job: number): Promise<void> {
    const idle: () => Promise<void> = () =>
      new Promise((r) =>
        typeof requestIdleCallback !== "undefined" ? requestIdleCallback(() => r()) : setTimeout(r, 0),
      );
    const BUCKET = 256;
    // Under one 60 Hz frame, so a build in progress can never be the reason a frame is dropped.
    const SLICE_MS = 8;
    let sliceStart = performance.now();
    const out = {} as Record<StemName, Pyramid>;
    for (const name of STEM_NAMES) {
      const b = stems[name];
      const ch0 = b.getChannelData(0);
      const ch1 = b.numberOfChannels > 1 ? b.getChannelData(1) : null;
      const n = ch0.length;
      const count = Math.max(1, Math.ceil(n / BUCKET));
      const min = new Float32Array(count);
      const max = new Float32Array(count);
      // Per-bucket low/mid/high band energy so each stem lane gets its OWN frequency
      // colouring (cheap: two one-pole LPFs per sample, same split as the mix pyramid).
      const low = new Float32Array(count);
      const mid = new Float32Array(count);
      const high = new Float32Array(count);
      const aLow = 1 - Math.exp((-2 * Math.PI * 200) / b.sampleRate);
      const aMid = 1 - Math.exp((-2 * Math.PI * 2000) / b.sampleRate);
      let lp200 = 0;
      let lp2000 = 0;
      let lSum = 0;
      let mSum = 0;
      let hSum = 0;
      let maxLow = 1e-9;
      let maxMid = 1e-9;
      let maxHigh = 1e-9;
      let bMin = 1;
      let bMax = -1;
      let cnt = 0;
      let bi = 0;
      for (let i = 0; i < n; i++) {
        const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
        lp200 += aLow * (s - lp200);
        lp2000 += aMid * (s - lp2000);
        const lo = lp200;
        const md = lp2000 - lp200;
        const hi = s - lp2000;
        if (s < bMin) bMin = s;
        if (s > bMax) bMax = s;
        lSum += lo * lo;
        mSum += md * md;
        hSum += hi * hi;
        if (++cnt >= BUCKET || i === n - 1) {
          const lv = Math.sqrt(lSum / cnt);
          const mv = Math.sqrt(mSum / cnt);
          const hv = Math.sqrt(hSum / cnt);
          min[bi] = bMin;
          max[bi] = bMax;
          low[bi] = lv;
          mid[bi] = mv;
          high[bi] = hv;
          if (lv > maxLow) maxLow = lv;
          if (mv > maxMid) maxMid = mv;
          if (hv > maxHigh) maxHigh = hv;
          bi++;
          bMin = 1;
          bMax = -1;
          lSum = mSum = hSum = 0;
          cnt = 0;
        }
        // ★ YIELD ON ELAPSED TIME, NOT ON A SAMPLE COUNT. This used to break every 0x100000
        // samples, which sounds frequent and is not: at 48 kHz it is ~22 SECONDS of audio in one
        // uninterrupted pass, so a 4-minute stem yielded about eleven times and each stretch
        // between yields was a long task in its own right. A sample count is a guess about how
        // fast the machine is, and it is wrong in the direction that matters — the slower the
        // device, the longer each fixed-size chunk blocks it, so the phones that can least afford
        // the stall get the biggest one. Measured at 4x CPU with a real track: the song-load
        // window blocked 3.1 s with a single 1195 ms frame.
        //
        // A clock adapts by itself: fast machines run long chunks and yield rarely, slow ones cut
        // the chunk down until it fits. SLICE_MS is under a frame, so a build in flight cannot
        // cost a dropped frame however slow the device is. The sample mask stays as the cheap
        // gate — reading the clock 11 million times would cost more than the stall it prevents.
        if ((i & 0xffff) === 0xffff && performance.now() - sliceStart > SLICE_MS) {
          await idle();
          if (job !== this.stemPyramidJob) return; // superseded by a newer track/stems
          sliceStart = performance.now();
        }
      }
      for (let i = 0; i < count; i++) {
        low[i] /= maxLow;
        mid[i] /= maxMid;
        high[i] /= maxHigh;
      }
      out[name] = buildLodPyramid(min, max, n, b.sampleRate, BUCKET, low, mid, high);
      await idle();
      if (job !== this.stemPyramidJob) return;
      sliceStart = performance.now();
    }
    if (job === this.stemPyramidJob) {
      this.stemPyramids = out;
      this.onStemPyramids?.(); // nudge the viewport to re-rasterise the quad lanes
      this.onStemsReady?.(); // host: publish the envelopes to any shared session

      // iPhone OOM FIX. The stretch engine already holds its OWN copy of the 4 stem
      // PCM channels (transferred in loadEnginePcm) and the pyramids now own the
      // visuals — so the deck's raw `stems` AudioBuffers (~424 MB for a 5-min track)
      // are pure redundant memory. On MOBILE, where two stem'd decks otherwise hold
      // ~2× and jetsam-kill the tab (→ crash loop), release them now. hasStems and
      // the stem mixer keep working off `stemsLoaded` + the worklet; only the
      // deep-zoom true-signal stem render (stemChannel) falls back to LOD, which is
      // an acceptable trade. ALWAYS on a phone (the 2-deck OOM). On DESKTOP only past
      // DESKTOP_FREE_STEMS_SECONDS — short tracks keep the buffers (crisp deep-zoom + safe
      // against a stretch-node reattach), long tracks release them to ~2× the headroom
      // (a reattach there re-packs the mix, losing stems until reload — fine on a long track).
      if (isMobileDevice() || this._duration > DESKTOP_FREE_STEMS_SECONDS) this.stems = null;
    }
  }

  /** Load PRE-PACKED int16 stems (from `loadStemsPackedInt16`) with NO float32 intermediate —
   *  the packed build never holds the full float32 set, so this is the OOM-safe path for LONG
   *  tracks on mobile. Posts the int16 PCM straight to the worklet and builds the LOD pyramids
   *  from the supplied envelopes (no PCM re-scan). `this.stems` stays null (deep-zoom stem render
   *  → LOD only). Mirrors the tail of setStems' mobile branch, minus the float32 pack. */
  loadPackedStems(packed: PackedStems, neural = false, videoId?: string) {
    this.stems = null;
    this.lastAppliedStemId = undefined; // INVALIDATION: the engine gets a packed set, not a setStems one
    this.stemsLoaded = true;
    this.syncStemTaps(); // stems arriving or leaving changes whether stem chains can be honoured
    this.stemsNeural = neural;
    this.stemsVideoId = videoId ?? null;
    this.remoteStems = false; // real local stems — no longer mirroring a host's remote view
    // TRUE only if the packed PCM actually reaches a node. The post below is `stretchNode?.port`, which
    // silently drops the stems when no node is attached yet — so a hardcoded `true` here claimed the
    // engine held a set it never received, and releaseMixBuffer then trusted that claim.
    this.engineStems = !!this.stretchNode;
    if (this.stretchNode) {
      this.engineMix = null; // the engine is about to hold this packed set, not a mix
      this.engineReloadOwed = false;
    }
    this.stemPyramids = null;
    const job = ++this.stemPyramidJob;
    const transfer: ArrayBuffer[] = [];
    for (let i = 0; i < packed.gL.length; i++)
      transfer.push(packed.gL[i].buffer as ArrayBuffer, packed.gR[i].buffer as ArrayBuffer);
    // Resident-byte tally for the seatbelt (read before postMessage detaches the buffers).
    this._stemBytes = transfer.reduce((s, b) => s + b.byteLength, 0);
    // iOS OOM instrumentation: the OOM-SAFE path (int16 already packed, no float32 intermediate) —
    // so the only in-flight cost is the int16 itself over the other deck's resident. Breadcrumb it
    // for contrast with the fresh-separation transient above.
    pcmMark(`deck${this._meterId} packed`, this._stemBytes);
    pcmResident(this._meterId, this._stemBytes);
    // int16 PCM straight to the worklet (it sets nG, scales by INV16, resets gains to 1).
    this.stretchNode?.port.postMessage(
      { type: "loadPcm", gL: packed.gL, gR: packed.gR, length: packed.length, int16: true },
      transfer,
    );
    for (const name of STEM_NAMES) this.rampStem(name); // re-assert the current per-stem gains
    if (this._playing) this.spawnSource(this.position());
    if (job !== this.stemPyramidJob) return; // superseded mid-call
    const out = {} as Record<StemName, Pyramid>;
    for (const name of STEM_NAMES) {
      const b = packed.base[name];
      out[name] = buildLodPyramid(b.min, b.max, packed.length, packed.sampleRate, b.bucket, b.low, b.mid, b.high);
    }
    this.stemPyramids = out;
    this.onStemPyramids?.();
    this.onStemsReady?.();
  }

  setStemMute(name: StemName, muted: boolean) {
    this.stemMuted[name] = muted;
    this.rampStem(name);
  }
  toggleStem(name: StemName) {
    this.setStemMute(name, !this.stemMuted[name]);
  }

  /** Solo a stem: mute every other stem (so only this one plays). If it's already
   *  the sole one playing, restore them all — so the same tap toggles solo on/off. */
  soloStem(name: StemName) {
    if (!this.hasStems) return;
    const isSolo = this.stemActive(name) && STEM_NAMES.every((n) => n === name || !this.stemActive(n));
    for (const n of STEM_NAMES) this.setStemMute(n, isSolo ? false : n !== name);
  }
  /** Reset every stem to its default: level back to unity (1) and un-muted. */
  resetStems() {
    for (const name of STEM_NAMES) {
      this.stemGain[name] = 1;
      this.stemMuted[name] = false;
      this.rampStem(name);
    }
  }

  /** Sounding playback rate = the set tempo, momentarily scaled by an active bend.
   *  Everything that advances the playhead reads THIS, not the raw tempo, so a bend
   *  speeds/slows the audio + clock together and stays drift-free. */
  private effRate(): number {
    // A follower runs at the ANCHOR's streamed rate (folds in the host's bend + sync-trim,
    // which never cross as intents) so audio + clock stay in lockstep instead of drifting.
    if (this._followRate != null && this._followRate > 0) return clampEngineRate(this._followRate * (1 + this._followTrim));
    return clampEngineRate(this._rate * (1 + this._bend) * (1 + this._syncTrim));
  }
  /** The effective sounding rate (tempo·bend·sync-trim) — the anchor publishes this in its tick
   *  so followers can match it. */
  get effectiveRate(): number {
    return this.effRate();
  }

  /** Current playhead position in seconds (wraps inside an active loop). */
  position(): number {
    if (!this._loaded) return 0;
    let pos = this._playing
      ? this.startOffset + (this.ctx.currentTime - this.startedAt) * this.effRate()
      : this.startOffset;
    if (this._playing && this.loop?.active) {
      const len = this.loop.end - this.loop.start;
      if (len > 0 && pos > this.loop.start) pos = this.loop.start + ((pos - this.loop.start) % len);
    }
    return Math.max(0, Math.min(this._duration, pos));
  }

  /**
   * The deck's BAR GRID expressed in AUDIO-CONTEXT time: `at` = the ctx time of the bar line at
   * or before the playhead, `bar` = that bar's length in ctx seconds. Null when there is nothing
   * to lock to (stopped, unloaded, or unanalysed).
   *
   * ★ It is derived from `barAnchor(beatgrid)` — the SAME dynamic tracked-beat grid the waveform
   * draws its bar lines from — so a tempo-synced effect that anchors to this lands on the lines
   * the human is already reading, not on a second, subtly different re-derivation of the beat.
   * Track seconds convert by the sounding rate, which folds in tempo, bend and sync trim, so a
   * nudge moves the grid exactly as much as it moves the music.
   */
  barGridCtx(): { at: number; bar: number } | null {
    const g = this.beatgrid;
    if (!g || !this._loaded || !this._playing) return null;
    const rate = this.effRate();
    if (!(rate > 0)) return null;
    const pos = this.position();
    const { start, length } = barAnchor(g, pos);
    if (!(length > 0)) return null;
    return { at: this.ctx.currentTime + (start - pos) / rate, bar: length / rate };
  }

  /**
   * This deck's clock for its pads (operator ruling 3efa87e3: in DJ mode pads anchor to their OWN
   * deck's grid). ★ TIME BASE = AUDIO-CONTEXT MILLISECONDS, not server time and not performance.now():
   * position() is defined on ctx.currentTime, and a pad voice is scheduled on ctx.currentTime, so both
   * sit on one clock and pass through the same output latency. Mapping through getOutputTimestamp would
   * shift every pad by that latency relative to the deck it is meant to lock to. Null with no grid.
   */
  padClock(): SongClockState | null {
    const g = this.beatgrid;
    if (!g || !this._loaded) return null;
    return deckClock(g, { trackSec: this.position(), rate: this.effRate(), playing: this._playing }, this.ctx.currentTime * 1000);
  }

  private tempoPushMemo: PushMemo = NO_PUSH;
  /**
   * ★ PUSH tempo and bar grid to this deck's tempo-synced FX (Gate, Noise, Mod) — thread cd162078.
   * Called by the ENGINE's sync tick, so it runs whether or not any FX panel is mounted. Before this,
   * those devices got tempo/grid only from their viz rAF loops and ran on stale values with the panel
   * closed. Pushes only on change (tempoPush.ts). docs/daw-layer.md §3.0: the clock pushes, nothing pulls.
   */
  pushTempoGrid(): void {
    this.tempoPushMemo = pushTempoGrid(this.rack.allDevices, this.effectiveBpm, this.barGridCtx(), this.tempoPushMemo, keyHzOf(this.effectiveKey));
  }

  // --- follower visual clock ---
  private static nowSec(): number {
    return (typeof performance !== "undefined" ? performance.now() : 0) / 1000;
  }
  // Track-sec the follow clock has reached right now (anchor + elapsed·velocity).
  private followExtrapolate(now: number): number {
    const dt = Math.min(Math.max(0, now - this.followAt), 0.5); // cap a stalled tick
    const base = this._followRate != null && this._followRate > 0 ? this._followRate : this._rate > 0 ? this._rate : 1;
    return this.followPos + dt * (base + this.followBias);
  }
  /** Feed the anchor's playhead tick (a co-DJ following the session). Re-anchors the
   *  clock to where it ALREADY is (continuity — no step) and folds the phase error into
   *  a gentle velocity bias that eases onto the tick over ~0.4 s; a real jump (seek /
   *  loop / big desync) or a play-state change snaps hard. */
  followTick(pos: number, playing: boolean, rate?: number): void {
    const now = Deck.nowSec();
    // Adopt the anchor's effective rate so our clock + (listener) audio run in lockstep with
    // the host (its bend/sync-trim never cross as intents). Re-speed the worklet only when it
    // moved meaningfully, so a listener's own audio tracks the host's tempo/jog.
    // ★ Re-anchor BEFORE the rate changes, and compare against the rate last PUSHED (operator,
    // 2026-11-11: session sync audit). Swapping the rate un-anchored rescaled the whole elapsed time
    // (a playhead jump of elapsed × Δrate, then a needless seek), and comparing to the previous tick
    // let a slow ramp move the clock without ever reaching the worklet. See followClock.ts.
    const next = nextFollowRate(this._followRate, rate);
    if (next != null) {
      this.reanchorClock();
      this._followRate = next;
      this.pushRate();
    }
    if (this.followOn && this.followPlaying && playing) {
      const predicted = this.followExtrapolate(now);
      const err = pos - predicted;
      if (Math.abs(err) > 0.35) {
        this.followPos = pos; // real jump → snap
        this.followBias = 0;
      } else {
        this.followPos = predicted; // continuity: start the next segment where we are
        this.followBias = Math.max(-0.5, Math.min(0.5, err / 0.4)); // absorb phase via velocity
      }
    } else {
      this.followPos = pos; // first tick / play-state flip → hard anchor
      this.followBias = 0;
    }
    this.followPlaying = playing;
    this.followAt = now;
    this.followOn = true;
  }
  /** The follower's speed trim (fraction). Re-speeds the voice only when it moved. */
  setFollowTrim(trim: number): void {
    const t = Math.max(-0.05, Math.min(0.05, trim));
    if (Math.abs(t - this._followTrim) < 1e-4) return;
    this.reanchorClock(); // freeze position() at the OLD rate before it changes
    this._followTrim = t;
    this.pushRate();
  }
  get followTrim(): number {
    return this._followTrim;
  }
  /** True while the anchor's tick drives this deck (a session follower). AudioEngine's SYNC loop
   *  stands down on such a deck: its rate and position are the anchor's (audit 2026-11-11). */
  get tickFollowing(): boolean {
    return this.followOn;
  }
  /** Stop following — the local clock drives the drawn playhead again. */
  endFollow(): void {
    this.followOn = false;
    this.followBias = 0;
    if (this._followRate == null && this._followTrim === 0) return;
    // ★ Role flip (operator, 2026-11-11: session sync audit). Becoming the anchor (or leaving) used to
    // drop the host's rate un-anchored (a playhead jump) and step straight to our own _rate (an
    // audible tempo step: the host's bend + sync trim + our follow trim gone at once). Re-anchor so
    // the position is continuous, then hand the residual rate difference to the BEND, whose decay
    // glides it home to the set tempo like a released jog nudge. Clamped to the bend's range.
    const was = this.effRate();
    this.reanchorClock();
    this._followTrim = 0;
    this._followRate = null; // back to our own tempo/pitch
    const own = this._rate * (1 + this._syncTrim);
    if (this._playing && own > 0 && Math.abs(was / own - 1) > 1e-4) {
      this._bend = Math.max(-this._bendMax, Math.min(this._bendMax, was / own - 1));
      this.startBendDecay();
    }
    this.pushRate();
  }
  /** Playhead for DRAWING. A follower draws the smooth, phase-locked extrapolation of
   *  the anchor tick (so the head glides at the display rate even when the local audio
   *  clock is frozen/suspended); everyone else draws their real local clock. */
  visualPosition(): number {
    if (!this.followOn || this.jogging || !this._loaded) return this.position();
    // When our OWN audio clock is live (context running), it's the smoothest, most
    // accurate playhead AND it's exactly what we hear — draw it. The tick-extrapolated
    // clock is only a fallback for a SUSPENDED context (a mobile passenger), where
    // position() would freeze between ticks; on desktop it just added per-tick jitter.
    if (this.ctx.state === "running") return this.position();
    let pos = this.followPlaying ? this.followExtrapolate(Deck.nowSec()) : this.followPos;
    if (this.followPlaying && this.loop?.active) {
      const len = this.loop.end - this.loop.start;
      if (len > 0 && pos > this.loop.start) pos = this.loop.start + ((pos - this.loop.start) % len);
    }
    return Math.max(0, Math.min(this._duration, pos));
  }
  /** Is the DRAWN playhead advancing? (drives the viewport's rAF.) */
  get visualPlaying(): boolean {
    if (!this.followOn || this.jogging || this.ctx.state === "running") return this._playing;
    return this.followPlaying;
  }

  /** `exact`: start precisely at startOffset, no SYNC phase snap (the session follower's own starts). */
  play(opts?: { exact?: boolean }) {
    this.moveCancel();
    this.jog.cancelJog(); // a transport action wins over an in-flight platter coast
    this.clearBend();
    if (!this._loaded || this._playing) return;
    // iOS boots the AudioContext SUSPENDED (clock frozen) until a gesture resumes
    // it. Scrub/needle-drop already do this, but tapping Play first does not — so a
    // fresh load + Play (no prior scrub) rendered silence. Resume on the Play gesture.
    if (this.ctx.state === "suspended") void this.ctx.resume();
    // A synced deck starts in phase with the other (nearest in-phase point, ≤ half a beat away).
    // ★ Not while following the session clock (operator, 2026-11-11: session sync audit): the anchor's
    // tick governs a follower's position, and a phase snap against our OTHER deck (up to half a beat)
    // made every follow start land off target, so the next tick seeked again, forever.
    if (this.startAlign && !opts?.exact && !this.followOn) this.startOffset = Math.max(0, Math.min(this._duration, this.startAlign(this.startOffset)));
    this.spawnSource(this.startOffset);
    this._playing = true;
  }
  pause() {
    this.cancelQuantized(); // a jump queued while playing is called off by stopping
    this.jog.cancelJog();
    this.clearBend();
    this.moveCancel();
    if (!this._playing) return;
    this.startOffset = this.position();
    this.stopSource();
    this._playing = false;
  }
  togglePlay() {
    this.playing ? this.requestPause() : this.requestPlay();
  }
  /** User-initiated play (button / key / MIDI): soft-start when Vinyl Speed is on, else
   *  instant. Session-follow / cue-drop paths keep calling play() directly for no ramp.
   *  softStart() falls back to play() when the motor feel is off. */
  requestPlay() {
    this.jog.softStart();
  }
  /** User-initiated pause: brake when Vinyl Speed is on, else instant (brakeStop falls
   *  back to pause() when off). */
  requestPause() {
    this.jog.brakeStop();
  }

  /** `exact`: land precisely on `seconds`, no SYNC phase snap (the session follower's own seeks). */
  seek(seconds: number, opts?: { exact?: boolean }) {
    this.moveCancel(); // a jump ends any held FX2 move (no-op on the move stack's own landing)
    this.jog.cancelJog();
    this.clearBend();
    let target = Math.max(0, Math.min(this.duration, seconds));
    if (this._playing) {
      // A jump while playing lands in phase with a synced partner (paused, the exact spot is kept:
      // a cue point must stay where it was set, and play() aligns when it starts).
      // Never for a follower (see play): the anchor's tick already says where this deck is.
      if (this.startAlign && !opts?.exact && !this.followOn) target = Math.max(0, Math.min(this.duration, this.startAlign(target)));
      // Declicked gapless re-seat. The old stopSource()+spawnSource() pair coalesced in
      // the worklet before any audio rendered, so the 5 ms fade never happened → a hard
      // click at the discontinuity on every cue/loop jump (worse on rapid fire). One
      // 'seek' message fades across the jump instead.
      this.spawnSource(target, true);
    } else {
      this.startOffset = target;
    }
  }

  // --- scrubbing (jog-wheel / vinyl feel) ---
  //
  // The waveform drag is modelled as a weighted platter. While the finger is down
  // ("grab") a critically-damped spring pulls the platter toward the finger — a
  // heavier platter trails it (drag you can feel + hear). On release ("coast") the
  // platter keeps its spin and either glides to rest under friction (was paused)
  // or eases back up to play speed like a motor catching it (was playing). One
  // audio grain per animation frame voices the slice the platter sweeps, so the
  // pitch tracks the real platter speed and there's no grain pile-up.

  /** Tune the platter feel. Both 0..1. weight = inertia, drag = coast friction. */
  setJogPhysics(weight: number, drag: number) {
    this.jog.setJogPhysics(weight, drag);
  }

  /** ★ The ring can bend at most as far as the tempo fader reaches (operator, 2026-11-10: "the outer
   *  wheel tempo limits to line up with the setting on the tempo range"). `range` is the tempo
   *  range's ± fraction (0.08 for ±8 %); the ring's own physics clamp stays the ceiling. */
  setBendMax(range: number) {
    this._bendMax = Math.max(0.005, Math.min(RING_BEND.max, range));
  }

  /** Scale how hard a pitch-bend nudge pushes the tempo (0.25..2, 1 = default). */
  setBendStrength(mult: number) {
    this._bendScale = Math.max(0.1, Math.min(4, mult));
  }

  /** Vinyl Speed Adjust — the turntable motor feel. enabled=false restores instant
   *  play/pause + a dead platter stop. brake/start are 0..1 (→ stop / spin-up times). */
  setVinylSpeed(enabled: boolean, brake: number, start: number) {
    this.jog.setVinylSpeed(enabled, brake, start);
  }
  /** Spinback length + strength, 0..1 (Short … Long). */
  setBackSpinLength(v: number) {
    this.jog.setBackSpinLength(v);
  }

  get scrubbing() {
    return this.jog.scrubbing;
  }
  /** True only while the finger holds the platter (the grab phase) — see JogEngine.grabbing. */
  get grabbing() {
    return this.jog.grabbing;
  }
  /** True while the platter is being dragged OR still coasting after release. */
  get jogging() {
    return this.jog.jogging;
  }
  /** The gripped platter's smoothed velocity (track-sec per sec) — see JogEngine.handVelocity. */
  get jogVelocity() {
    return this.jog.handVelocity;
  }
  /** Whether releasing the platter would return to play — see JogEngine.returnsToPlay. */
  get jogReturnsToPlay() {
    return this.jog.returnsToPlay;
  }
  /** True while a momentary pitch-bend is decaying — pauses the sync phase-lock so the
   *  corrector doesn't chase a transient ear-nudge. */
  get bending() {
    return this._bend !== 0 || this._ringVel !== 0; // a turning ring counts before its push builds
  }

  /** Apply the SYNC phase-lock rate trim (AudioEngine drives this each correction tick).
   *  Folds into effRate like a bend, so the math clock and the audio glide together and
   *  the slave imperceptibly speeds/slows to hold beat phase. No-op when unchanged. */
  setSyncTrim(trim: number) {
    const t = Math.max(-Deck.SYNC_TRIM_MAX, Math.min(Deck.SYNC_TRIM_MAX, trim));
    if (t === this._syncTrim) return;
    this.reanchorClock(); // freeze position() at the OLD rate before it changes (continuity)
    this._syncTrim = t;
    this.pushRate();
  }
  /** The applied (clamped) phase-lock trim — for the sync diagnostic (saturation = |requested|>this). */
  get syncTrim() {
    return this._syncTrim;
  }

  /** Grip the platter (pointer/jog down) — stops it dead, then it follows the finger.
   *  `slip` (a session peer's grab) arms the slip shadow by the SENDER's slip setting instead of
   *  this device's, so a remote scratch releases where it did on the device that made it
   *  (operator, 2026-11-11: session sync audit). Omitted = this device's own toggle, as before. */
  scrubBegin(slip?: boolean) {
    this.slipOverride = slip ?? null;
    try {
      this.jog.scrubBegin(); // calls slipArm synchronously (JogEngine.scrubBegin)
    } finally {
      this.slipOverride = null;
    }
  }

  /** One (coalesced) pointer sample of finger motion, in track seconds — applied straight
   *  to the platter and voiced on the worklet immediately (tracks the mouse's true report
   *  rate, not the display refresh). */
  scrubMove(deltaSec: number, ts?: number) {
    this.jog.scrubMove(deltaSec, ts);
  }

  /** Release the platter — hands it its fling velocity to coast (or a back-spin). `vel` = a release
   *  speed measured on the session sender's platter (JogEngine.scrubEnd). */
  scrubEnd(vel?: number) {
    this.jog.scrubEnd(undefined, vel);
  }

  /** The release speed this deck's last platter release used, if it was within `withinMs`. */
  releaseVel(withinMs = 250): number | undefined {
    const r = this.jog.lastRelease;
    return r && performance.now() - r.at <= withinMs ? r.vel : undefined;
  }

  // --- Vinyl Speed Adjust: transport motor ramps (brake / soft-start / spinback) ---
  // Each hands the audio to the scratch resampler and drives it through stepCoast at a
  // MOTOR time (not the jog weight/drag), so the playhead + pitch glide like a deck
  // powering down or up. The coast machinery already knows how to ramp toward play speed
  // (resumePlay) or down to a stop; these just seed it from a transport action.

  /** Spin the platter backward then let the motor catch it back to play — a triggerable
   *  back-spin (key / pad / FX), independent of a physical jog flick. */
  spinback(strength?: number) {
    this.jog.spinback(strength);
  }
  /** Release-FX Vinyl Brake: decelerate to a stop now (always, even with Vinyl Speed off). */
  releaseBrake() {
    this.jog.brakeNow();
  }
  // ★ FX2 MOVES ARE A STACK — LAST PRESSED WINS (operator, 2026-11-07: "gotta solve the interaction
  // when one is held and another is triggered"). Before, a second move was ignored (they all needed
  // a normally-playing deck, which mid-move it is not) or fought the first (FREEZE + CENSOR left a
  // stuck layer). Now, like a monophonic synth's note priority:
  //   • pressing a move while another is held HANDS OVER at once, starting from where the audio is
  //     (continuous), and the earlier one waits underneath;
  //   • releasing the sounding move falls back to the most recent one still held;
  //   • releasing the last lands on the beat.
  // There is ONE slip shadow for the whole run, armed on the first press, so however many moves
  // were chained the landing is where the track would be. (CUT is not a move here: it only mutes, so
  // it layers over anything.)
  // ★ AND EVERY MOVE HAS TWO LAYERS — PLAIN = SLIP, SHIFT = COMMIT (operator, 2026-11-07: "those are
  // missing a piece where the actually shift the timeline instead of resuming … i want to
  // standardize the feeling of all 8 fx2"). A slip move lands where the track would be; a COMMITTED
  // one leaves the track where the move took it: release carries on from wherever the audio got to
  // (FREEZE: the frozen instant; CENSOR: where the reverse reached; BRAKE: where it stopped, spun
  // back up; DRAG/PUSH: a beat behind / ahead). Each stack entry remembers its layer, and the move
  // SOUNDING when the stack empties decides the landing.
  private moveStack: { k: MoveKind; commit: boolean }[] = [];
  private moveActive: MoveKind | null = null;
  private _moveCommit = false; // the sounding move's layer
  private _freezeAt: number | null = null; // FREEZE's frozen instant while it sounds
  private static readonly FREEZE_SPRAY = 0.03; // s each grain may wander around the frozen instant

  /** A move pad went down. `commit` = its SHIFT layer: the move really moves the track. */
  moveDown(k: MoveKind, commit = false) {
    if (this.moveStack.some((e) => e.k === k)) return;
    let from: number;
    if (this.moveActive) from = this.moveStop(this.moveActive);
    else {
      if (!this._loaded || !this._playing || this.jogging) return;
      this.slipArmForce(); // the one shadow for the whole run
      from = this.position();
    }
    this.moveStack.push({ k, commit });
    this.moveGo(k, from, commit);
  }
  /** A move pad came up. */
  moveUp(k: MoveKind) {
    const i = this.moveStack.findIndex((e) => e.k === k);
    if (i < 0) return;
    this.moveStack.splice(i, 1);
    if (this.moveActive !== k) return; // it was waiting underneath: just forget it
    const commit = this._moveCommit;
    const from = this.moveStop(k);
    const back = this.moveStack[this.moveStack.length - 1];
    if (back) this.moveGo(back.k, from, back.commit);
    else this.moveLand(from, k, commit);
  }
  /** Is this move sounding? */
  moveHeld(k: MoveKind): boolean {
    return this.moveActive === k;
  }
  /** Is the sounding move its committed (SHIFT) layer? */
  get moveCommitted(): boolean {
    return this.moveActive != null && this._moveCommit;
  }
  private moveGo(k: MoveKind, from: number, commit: boolean) {
    this.moveActive = k;
    this._moveCommit = commit;
    if (k === "freeze") {
      if (!this._playing) {
        // Coming from a platter move: the engine voice restarts on the audio's point, frozen.
        this.startOffset = from;
        this.spawnSource(from);
        this._playing = true;
      }
      this._freezeAt = from;
      this.stretchNode?.port.postMessage({ type: "freeze", on: true, spray: Deck.FREEZE_SPRAY });
    } else {
      // A platter pattern needs the grid: the track-seconds of a beat, and — for a rhythmic one
      // (RUB) — where in the beat `from` is, so it locks to the bar. DRAG and PUSH start at the press.
      const g = this.beatgrid;
      const interval = g?.interval || 0.5;
      const phase0 = g && k === "rub" ? (((from - g.firstBeat) / interval) % 1 + 1) % 1 : 0;
      this.jog.moveEnter(k, from, { interval, phase0 });
    }
  }
  /** Stop the sounding move WITHOUT landing; returns where its audio got to. */
  private moveStop(k: MoveKind): number {
    this.moveActive = null;
    this._moveCommit = false;
    if (k === "freeze") {
      const at = this._freezeAt ?? this.position();
      this._freezeAt = null;
      this.stretchNode?.port.postMessage({ type: "freeze", on: false });
      return at;
    }
    return this.jog.moveExit();
  }
  /** The run is over. Slip: land where the track would be. Commit: carry on from where the audio
   *  got to (a committed BRAKE spins back up from rest, on the Play spin-up time). */
  private moveLand(from: number, k: MoveKind, commit: boolean) {
    const shadow = this.slipReleasePos(); // consumed either way: the run is over
    const pos = commit ? from : (shadow ?? from);
    if (this._playing) {
      this.seek(pos); // FREEZE: the voice is running — a declicked re-seat
      return;
    }
    this.startOffset = pos;
    if (commit && k === "brake") {
      this.jog.softStart();
      return;
    }
    this.spawnSource(pos);
    this._playing = true;
  }
  /** Drop every held move at once (a transport action took over): no landing. */
  private moveCancel() {
    this.moveStack = [];
    this.moveActive = null;
    this._moveCommit = false;
    if (this._freezeAt != null) {
      this._freezeAt = null;
      this.stretchNode?.port.postMessage({ type: "freeze", on: false });
    }
  }

  /** The slip move in flight — a held FX2 move, or the keyboard / board CENSOR — or null. While it
   *  runs the track is still going underneath; the waveform follows that, not the audio. */
  get slipMove(): MoveKind | null {
    if (this.moveActive) return this.moveActive;
    return this.slipAnchor && this.jog.reversing ? "censor" : null;
  }
  /** Where the track would be now under a slip move (the shadow), WITHOUT consuming it. */
  slipShadow(): number | null {
    const a = this.slipAnchor;
    return a ? this.shadowOf(a.pos, a.t) : null;
  }
  /** Where the AUDIO is during a slip move (the waveform's ghost): FREEZE's frozen instant, else
   *  the platter's own position. */
  slipGhost(): number {
    return this._freezeAt ?? this.visualPosition();
  }

  // A tap/click on the waveform: an instant seek with no grab, scrub or momentum.
  // (The viewport only grabs the platter once the finger actually moves, so a tap
  // never enters the jog at all — this just jumps from the current playhead.)
  needleDrop(deltaSec: number) {
    if (this.ctx.state === "suspended") void this.ctx.resume();
    this.seek(this.position() + deltaSec);
  }

  // --- pitch-bend (the jog's outer ring, an un-gripped turn, or scroll while playing) ---
  //
  // A momentary tempo push for beat-matching. The platter ISN'T gripped, so we don't
  // scratch or stop — we nudge the sounding rate and let it ease back to the set tempo,
  // exactly like leaning on a spinning record. Driven by relative ticks: turn faster
  // and the pushes pile up into a bigger sustained bend; stop and it decays home. While
  // PAUSED there's nothing to bend, so the same gesture frame-searches through the track
  // (how you fine-tune a cue point) instead of doing nothing.

  /** One relative bend nudge. `deltaSec` = how far the platter rolled (sign = direction).
   *  Playing → bends the tempo and auto-reverts; paused → needle-searches. */
  bend(deltaSec: number) {
    if (this.jog.jogging) return; // a gripped / coasting platter owns the motion
    if (this.ctx.state === "suspended") void this.ctx.resume();
    if (!this._playing) {
      this.needleDrop(deltaSec * Deck.BEND_SEARCH);
      return;
    }
    // Bank the roll distance (relative to the set tempo, so it feels the same at any pitch-fader
    // setting). The physics loop turns it into a velocity once per FRAME (bendPhysics.ts), so a
    // burst of ticks is distance rather than a stack of instant pushes — the old per-tick push is
    // what made a jog ring's bend move in steps with "missing physics".
    this._bendAcc += deltaSec / Math.max(0.05, this._rate);
    this.startBendDecay();
  }

  // Freeze position() at its CURRENT value and restart the linear clock from there.
  // Used before a rate change (so the new rate continues seamlessly) AND before a
  // loop-bounds change: position() folds a monotonic accumulator (startOffset +
  // elapsed·rate) through `(pos - loopStart) % loopLen`; if loopStart/loopLen change
  // while that accumulator is large, the modulo lands on a phase unrelated to where
  // the audio actually is (the worklet keeps idealPos as a real in-loop value), so the
  // drawn playhead "loses track" of the loop. Re-anchoring collapses the accumulator
  // to the current real in-loop position so both clocks stay aligned across the edit.
  private reanchorClock() {
    if (!this._playing) return;
    this.startOffset = this.position();
    this.startedAt = this.ctx.currentTime;
  }
  // Push the sounding rate (tempo × bend) to the engine voice + key-lock/vinyl pitch.
  private pushRate() {
    this.stretchNode?.port.postMessage({ type: "speed", value: this.effRate() });
    this.updatePitch();
  }
  // Ease an active bend back to 0 over BEND_DECAY, re-anchoring the clock each frame so
  // the playhead stays continuous as the rate glides home.
  private startBendDecay() {
    if (this.bendRaf || typeof requestAnimationFrame === "undefined") return;
    let last = this.ctx.currentTime;
    const tick = () => {
      this.bendRaf = 0;
      const now = this.ctx.currentTime;
      const dt = Math.min(0.05, Math.max(0, now - last));
      last = now;
      const live = this._playing && !this.jog.jogging;
      if (live && dt > 0) {
        const next = stepBend({ bend: this._bend, ringVel: this._ringVel }, this._bendAcc, dt, {
          gain: RING_BEND.gain * this._bendScale,
          decay: RING_BEND.decay,
          max: this._bendMax,
        });
        this._bendAcc = 0;
        this._ringVel = next.ringVel;
        if (next.bend !== this._bend) {
          this.reanchorClock(); // freeze position() at the OLD rate before the rate changes
          this._bend = next.bend;
          this.pushRate();
        }
      }
      const moving = this._bend !== 0 || this._ringVel !== 0 || this._bendAcc !== 0;
      if (moving && this._playing && !this.jog.jogging) {
        this.bendRaf = requestAnimationFrame(tick);
      }
    };
    this.bendRaf = requestAnimationFrame(tick);
  }
  // Drop any active bend back to the set tempo at once — a transport action / scrub /
  // explicit tempo change takes over the clock, so the residual push must not linger.
  private clearBend() {
    if (this.bendRaf) {
      if (typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(this.bendRaf);
      this.bendRaf = 0;
    }
    this._bendAcc = 0;
    this._ringVel = 0;
    if (this._bend !== 0) {
      this.reanchorClock();
      this._bend = 0;
      this.pushRate();
    }
  }

  setTempo(tempoPercent: number) {
    this.clearBend(); // a deliberate tempo move supersedes any momentary bend
    // Clamped to what the engine can play (ENGINE_RATE_MIN): at the bottom of a ±100% fader this is
    // 0.25, not 0, so the BPM readout and every rate reader agree with what you hear. _tempo keeps
    // the fader's own position.
    const rate = clampEngineRate(1 + tempoPercent / 100);
    if (this._playing) {
      this.startOffset = this.position();
      this.startedAt = this.ctx.currentTime;
    }
    this._tempo = tempoPercent;
    this._rate = rate;
    // Glide the engine's speed so fader moves bend tempo smoothly instead of
    // stepping. Stems are one engine voice, so they stay sample-locked for free.
    // effRate() (not raw rate) so a SYNC slave's phase-lock trim survives a tempo follow.
    // Port message, not an AudioParam — the worklet de-zippers it (see stretchWorklet).
    this.stretchNode?.port.postMessage({ type: "speed", value: this.effRate() });
    this.updatePitch(); // vinyl mode (key-lock off) tracks the new tempo
    this.onTempoChange?.(); // AudioEngine sync hook: master→slave follow / release
    this.onRateChange?.(); // Sampler hook: re-rate any live region voices to the new deck tempo
  }

  get quantizing() {
    return this.quantizeOn;
  }
  setQuantize(on: boolean) {
    this.quantizeOn = on;
    if (!on) this.cancelQuantized();
  }

  // --- Quantize (quantize.ts) ---
  /** A quantized action is waiting for its moment. */
  get quantizePending() {
    return this.qTimer != null;
  }
  cancelQuantized() {
    if (this.qTimer != null) clearTimeout(this.qTimer);
    this.qTimer = null;
  }
  /** Run `run` so that landing at `target` is in step: with grid lock on, at the moment the
   *  reference (the other deck playing, else this one) reaches target's place in a cycle of the
   *  deck's grid size; `run` gets the exact position to land on (the target, or a little in when
   *  the moment is already a hair past). Grid lock off, or nothing playing: at once, at `target`.
   *  A new quantized action replaces a pending one. */
  /** How a quantized press fires: at once in phase ("jump", the default) or on the next boundary
   *  of the grid size ("wait"). This device's preference (Settings), set by App. */
  quantizeMode: QuantizeMode = "jump";
  /** Whether grid lock holds CUE and the hot cues (Settings; off by default — see settings.ts). */
  gridLockCues = false;
  quantized(target: number, run: (pos: number) => void, opts: { cue?: boolean } = {}): void {
    this.cancelQuantized();
    // A CUE / hot-cue jump with grid lock off for cues: the instant you press, on its mark.
    if (opts.cue && !this.gridLockCues) return run(target);
    const asked = performance.now();
    const go = (fired: boolean) => {
      const g = this.beatgrid;
      const other = this.quantizeOn && g ? (this.quantizeRef?.() ?? null) : null;
      const ref = other ?? (this.quantizeOn && g && this._playing ? { grid: g, pos: this.position(), rate: this.rate } : null);
      if (!g || !ref) return run(target);
      if (this.quantizeMode === "jump") {
        // ★ ONLY THE OTHER DECK SETS THE PHASE (operator, 2026-11-16: hot cues "a lag or a dead period
        // between presses"). Against THIS deck's own beat, "keep the beat" meant keep wherever the
        // playhead already was in its beat, which carries on from the last jump: measured, eight
        // presses 110 ms apart landed 0.01, 0.12, 0.24, 0.36 … s after the mark, a beat-jump that
        // never restarts from it. Grid lock exists to stay in time with the MIX; with nothing else
        // playing a hot cue lands exactly on its mark, as CUE does.
        if (!other) return run(target);
        const pos = Math.max(0, Math.min(this.duration, jumpInPhase(g, target, ref, this.rate)));
        event("quantize.fire", { target: +target.toFixed(3), pos: +pos.toFixed(3), waitedMs: 0, mode: "jump", ref: other ? "other" : "self" });
        return run(pos);
      }
      const r = quantizeStep(g, target, ref, this.skipBeats, fired);
      if (r.waitSec > 0.002) {
        this.qTimer = setTimeout(() => {
          this.qTimer = null;
          go(true);
        }, Math.max(0, r.waitSec * 1000 - 1));
        return;
      }
      const pos = Math.max(0, Math.min(this.duration, r.pos));
      // the reference's place in its own cycle at the moment of firing: should match the target's
      event("quantize.fire", { target: +target.toFixed(3), pos: +pos.toFixed(3), waitedMs: Math.round(performance.now() - asked), unit: this.skipBeats, ref: other ? "other" : "self" });
      run(pos);
    };
    go(false);
  }

  // --- Slip mode ---
  get slipping() {
    return this.slipEnabled;
  }
  setSlip(on: boolean) {
    this.slipEnabled = on;
    if (!on) this.slipAnchor = null; // dropping the mode forgets any in-flight shadow
  }
  toggleSlip() {
    this.setSlip(!this.slipEnabled);
  }
  /** Begin a slip overlay: anchor the shadow playhead at the live position + clock so it
   *  keeps advancing at the play rate while a scratch/hold overrides the audio. No-op
   *  unless SLIP is on AND the deck was playing (nothing advances under a paused deck).
   *  Called by JogEngine at the start of a grab (before the source stops). */
  slipArm() {
    const slip = this.slipOverride ?? this.slipEnabled;
    this.slipAnchor = slip && this._playing ? { pos: this.position(), t: this.ctx.currentTime } : null;
  }
  /** A remote grab's slip setting, held only for the duration of scrubBegin (see there). */
  private slipOverride: boolean | null = null;
  /** Force-anchor the shadow regardless of the SLIP toggle (CENSOR always slip-returns).
   *  Still playing-only — nothing advances under a paused deck. */
  slipArmForce() {
    this.slipAnchor = this._playing ? { pos: this.position(), t: this.ctx.currentTime } : null;
  }
  /** End a slip overlay: the shadow position (where the track would be now), consumed.
   *  Returns null when no anchor is set → the caller does its normal (coast) release.
   *  (The slip-toggle gate lives in slipArm; once an anchor exists, the shadow is real.) */
  slipReleasePos(): number | null {
    const a = this.slipAnchor;
    this.slipAnchor = null;
    return a ? this.shadowOf(a.pos, a.t) : null;
  }
  /** Where a playhead anchored at (pos, t) and running at the play rate would be now —
   *  loop-wrapped + clamped. The slip shadow, shared by slip release + cue-preview. */
  private shadowOf(pos: number, t: number): number {
    let p = pos + (this.ctx.currentTime - t) * this.effRate();
    if (this.loop?.active) {
      const len = this.loop.end - this.loop.start;
      if (len > 0 && p > this.loop.start) p = this.loop.start + ((p - this.loop.start) % len);
    }
    return Math.max(0, Math.min(this._duration, p));
  }

  // --- sustained reverse / censor (route through the scratch resampler) ---
  get reversing() {
    return this.jog.reversing;
  }
  /** Sustained REVERSE toggle — plays backward at the set tempo until turned off. */
  setReverse(on: boolean) {
    if (on) this.jog.reverseStart(false);
    else this.jog.reverseStop();
  }
  /** CENSOR (momentary reverse): plays backward while held, then slip-snaps forward to
   *  where the track would be on release (always slip-returns, regardless of the toggle). */
  censorBegin() {
    this.jog.reverseStart(true);
  }
  censorEnd() {
    this.jog.reverseStop();
  }

  // --- momentary preview (hot-cue-hold / cue-preview) ---
  private previewAnchor: { pos: number; t: number; wasPlaying: boolean } | null = null;
  get previewing() {
    return this.previewAnchor != null;
  }
  /** Momentary play-from-`pos` with return on release (hold a hot cue). Remembers where we
   *  are + the play state, jumps to `pos`, and ensures playback. */
  previewHold(pos: number) {
    if (!this._loaded) return;
    this.previewAnchor = { pos: this.position(), t: this.ctx.currentTime, wasPlaying: this._playing };
    this.seek(Math.max(0, Math.min(this._duration, pos)));
    // EXACTLY from the mark (operator, 2026-12-01: "when i spam it the sample jumps forward instead of
    // letting me play play play"): a plain play() snaps a synced deck into phase with the other one —
    // up to half a beat AWAY from the mark — so every tap of cue drumming started somewhere past it.
    // The finger is the timing here, as on a CDJ's cue-point sampler.
    if (!this._playing) this.play({ exact: true });
  }
  /** PLAY pressed during a preview hold: keep playing from here; the release no longer returns. */
  previewCommit() {
    this.previewAnchor = null;
  }
  /** Release a preview hold: SLIP on (and we were playing) → snap to the shadow and keep
   *  playing (the hold was a non-destructive roll); else return to the pre-press position
   *  and restore the prior play state (classic cue-preview). */
  previewRelease(slip?: boolean) {
    const a = this.previewAnchor;
    this.previewAnchor = null;
    if (!a) return;
    // `slip` = a session peer's setting (the hold crossed as a board `preview` gesture), so the far
    // side returns exactly where the presser did; omitted = this device's own toggle.
    if ((slip ?? this.slipEnabled) && a.wasPlaying) {
      this.seek(this.shadowOf(a.pos, a.t)); // slip: snap to where it would be, keep playing
    } else if (a.wasPlaying) {
      this.seek(a.pos); // was playing, slip off: return to the press point, keep rolling
    } else {
      // Was PAUSED (cue-preview): stop the preview voice FIRST so the return seek happens
      // while paused — a paused seek only moves startOffset (silent). Seeking before pausing
      // re-seated a fresh gapless source at a.pos whose declick fade rang out = the "ghost".
      this.pause();
      this.seek(a.pos);
    }
  }

  /** Jump by N beats from the current position, landing on the real grid beat. */
  beatJump(beats: number) {
    const g = this.beatgrid;
    const pos = this.position();
    if (!g) {
      this.seek(pos + beats * (60 / 120));
      return;
    }
    // Move `beats` RELATIVE to the current position (phase-preserving), not to an absolute
    // grid offset from the preceding beat. beatTimeOffset(...,n) lands on beat[floor]+n, so a
    // sub-beat skip (e.g. skip = 0.5) snaps to the half-beat point of the CURRENT beat — which
    // can equal where we already are, leaving the jump stuck (the deck-B "jog forward dead"
    // bug: its skip was 0.5). The local interval = the gap between this beat and the next,
    // valid on a dynamic grid too; scaling it by `beats` always advances by the skip amount.
    // ★ COUNTED ON THE REAL GRID (gridSnap): the fractional beat index moves by exactly `beats`, so
    // a jump keeps its place in the beat on a tracked grid that drifts. The local interval × beats
    // it replaced landed a 16-beat jump a fraction of a beat off wherever the tempo moved.
    this.seek(timeAtBeatIndex(g, beatIndexAt(g, pos) + beats));
  }

  /** Jump to the next (dir>0) / previous (dir<0) phrase boundary — an 8/16/32-bar
   *  section start. Past the detected range (or with no phrase data) it falls back
   *  to a phrase-length jump in bars so the control always does something useful. */
  phraseJump(dir: number) {
    const g = this.beatgrid;
    if (!g) return;
    const pos = this.position();
    const eps = 0.08; // don't re-land on the boundary we're sitting on
    const phrases = g.phrases;
    if (phrases && phrases.length) {
      if (dir > 0) {
        for (let i = 0; i < phrases.length; i++) {
          if (phrases[i] > pos + eps) return this.seek(phrases[i]);
        }
      } else {
        for (let i = phrases.length - 1; i >= 0; i--) {
          if (phrases[i] < pos - eps) return this.seek(phrases[i]);
        }
      }
    }
    const bars = g.phraseBars ?? 16;
    const bpb = g.beatsPerBar ?? 4;
    this.seek(beatTimeOffset(g, pos, dir * bars * bpb));
  }

  // --- cue / loop / hot-cue: state + logic live in this.loops (LoopEngine); delegated. ---
  setCue() { this.loops.setCue(); }
  /** Leave an active loop if `t` is outside it (LoopEngine.leaveLoopFor). */
  leaveLoopFor(t: number): boolean { return this.loops.leaveLoopFor(t); }
  jumpToCue() { this.loops.jumpToCue(); }
  hotCue(i: number) { this.loops.hotCue(i); }
  clearHotCue(i: number) { this.loops.clearHotCue(i); }
  slotIsSet(i: number): boolean { return this.loops.slotIsSet(i); }
  saveLoop(i: number): boolean { return this.loops.saveLoop(i); }
  recallLoop(i: number) { this.loops.recallLoop(i); }
  setBeatLoop(beats: number) { this.loops.setBeatLoop(beats); }
  loopIn() { this.loops.loopIn(); }
  loopOut() { this.loops.loopOut(); }
  /** IN / OUT as the performer presses them: set the edge, or while looping pick it up for the jog. */
  pressIn() { this.loops.pressIn(); }
  pressOut() { this.loops.pressOut(); }
  loopRegion() { return this.loops.loopRegion(); }
  applyLoopRegion(start: number, end: number, active: boolean) { this.loops.applyLoopRegion(start, end, active); }
  loopState() { return this.loops.loopState(); }
  applyLoopState(loop: { start: number; end: number; active: boolean; beats?: number } | null, inPoint?: number | null, seek?: number) { this.loops.applyLoopState(loop, inPoint, seek); }
  applyHotCue(i: number, cue: number | null, loop: { start: number; end: number; beats?: number } | null) { this.loops.applyHotCue(i, cue, loop); }
  moveLoop(beats: number) { this.loops.moveLoop(beats); }
  reloop() { this.loops.reloop(); }
  toggleLoop() { this.loops.toggleLoop(); }
  exitLoop() { this.loops.exitLoop(); }
  rollOut() { this.loops.rollOut(); }
  clearLoop() { this.loops.clearLoop(); }
  toggleAdjust(which: "in" | "out"): "in" | "out" | null { return this.loops.toggleAdjust(which); }
  endAdjust() { this.loops.endAdjust(); }
  adjustBy(deltaSec: number) { this.loops.adjustBy(deltaSec); }
  adjustStep(units: number) { this.loops.adjustStep(units); }

  // Re-anchor the playback clock to the CURRENT (wrapped) position. While a loop
  // is active, position() folds the ever-growing raw offset back into the loop
  // with a modulo; the moment the loop stops wrapping, that raw offset would snap
  // the playhead far ahead. Rebasing here keeps it continuous with the audio.
  private rebaseClock() {
    if (!this._playing) return;
    this.startOffset = this.position();
    this.startedAt = this.ctx.currentTime;
  }


  // --- EQ / trim ---
  get trim() {
    return this._trim;
  }
  setTrim(gain: number) {
    this._trim = gain;
    // Post-rack: trim at 0 silences the track AND the effects' tails (operator, 2026-11-18).
    this.trimNode.gain.value = gain;
    this.cueTrim.gain.value = gain;
  }
  get level() {
    return this._level;
  }
  /** CUT (the FX2 pad): silence the deck while held; the track plays on underneath, so release
   *  drops straight back in where it is. A few-ms ramp each way, so neither edge clicks. */
  setCut(on: boolean) {
    if (on === this._cut) return;
    this._cut = on;
    const now = this.ctx.currentTime;
    const g = this.cutNode.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(on ? 0 : 1, now + 0.004);
  }
  get cutting() {
    return this._cut;
  }
  /** CUT's committed (SHIFT) layer: a real PAUSE while held — silence with time stopped — then it
   *  picks up exactly where it left off. */
  private _cutPaused = false;
  cutPause(on: boolean) {
    if (on) {
      if (!this._playing) return;
      this.pause();
      this._cutPaused = true;
    } else if (this._cutPaused) {
      this._cutPaused = false;
      this.play();
    }
  }
  get cutPaused() {
    return this._cutPaused;
  }
  setLevel(gain: number) {
    this._level = gain;
    // ★ The channel fader is the rack's, after the EQ and before the ringing effects: at 0 it mutes
    // what feeds them and the tails ring out (operator, 2026-11-18: "if i 0 fade a or fade b it
    // would mute the input and leave the tail"). `output` stays at unity.
    this.rack.fader.gain.value = gain;
  }
  get cueLevel() {
    return this._cueLevel;
  }
  /** Headphone-cue (PFL) send level, 0..1. Local monitor only — never broadcast to a
   *  session. A short ramp avoids zipper noise while the cue fader is dragged. */
  setCueLevel(v: number) {
    const g = Math.max(0, Math.min(1, v));
    if (g > 0 && this._cueLevel === 0) this.onCueStart?.();
    this._cueLevel = g;
    const now = this.ctx.currentTime;
    this.cueSend.gain.cancelScheduledValues(now);
    this.cueSend.gain.setTargetAtTime(g, now, 0.01);
  }
  // The mixer's LOW/MID/HIGH knobs read straight off the device — the EQ is a rack member too, so
  // a preset apply / curve throw / room-sync write arriving over the FX param bus MUST move the
  // knobs with it. (A Deck-side mirror used to shadow these and silently diverged from the filter.)
  get eqLow() {
    return this.eq.lowDb;
  }
  get eqMid() {
    return this.eq.midDb;
  }
  get eqHigh() {
    return this.eq.highDb;
  }
  setEqLow(db: number) {
    this.eq.setLow(db);
  }
  setEqMid(db: number) {
    this.eq.setMid(db);
  }
  setEqHigh(db: number) {
    this.eq.setHigh(db);
  }
  setEqMix(m: number) {
    this.eq.setMix(m);
  }
  get eqMix() {
    return this.eq.mix;
  }
  setEqOut(db: number) {
    this.eq.setOut(db);
  }
  get eqOut() {
    return this.eq.out;
  }

  // --- EQ band frequencies (Pro-Q-style: drag a node sideways) ---
  get eqLowFreq() {
    return this.eq.lowFreq;
  }
  get eqMidFreq() {
    return this.eq.midFreq;
  }
  get eqHighFreq() {
    return this.eq.highFreq;
  }
  get eqMidQ() {
    return this.eq.midQ;
  }
  setEqLowFreq(hz: number) {
    this.eq.setLowFreq(hz);
  }
  setEqMidFreq(hz: number) {
    this.eq.setMidFreq(hz);
  }
  setEqHighFreq(hz: number) {
    this.eq.setHighFreq(hz);
  }
  setEqMidQ(q: number) {
    this.eq.setMidQ(q);
  }

  // --- per-band SHAPE (bell / lo-shelf / hi-shelf) + shelf Q (live in bell mode) ---
  get eqLowShape() {
    return this.eq.lowShape;
  }
  setEqLowShape(i: number) {
    this.eq.setLowShape(i);
  }
  get eqMidShape() {
    return this.eq.midShape;
  }
  setEqMidShape(i: number) {
    this.eq.setMidShape(i);
  }
  get eqHighShape() {
    return this.eq.highShape;
  }
  setEqHighShape(i: number) {
    this.eq.setHighShape(i);
  }
  get eqLowQ() {
    return this.eq.lowQ;
  }
  setEqLowQ(q: number) {
    this.eq.setLowQ(q);
  }
  get eqHighQ() {
    return this.eq.highQ;
  }
  setEqHighQ(q: number) {
    this.eq.setHighQ(q);
  }

  // --- HP / LP cut filters (cutoff + resonance) ---
  get eqHpFreq() {
    return this.eq.hpFreq;
  }
  get eqHpQ() {
    return this.eq.hpQ;
  }
  get eqLpFreq() {
    return this.eq.lpFreq;
  }
  get eqLpQ() {
    return this.eq.lpQ;
  }
  setEqHpFreq(hz: number) {
    this.eq.setHpFreq(hz);
  }
  setEqHpQ(q: number) {
    this.eq.setHpQ(q);
  }
  setEqLpFreq(hz: number) {
    this.eq.setLpFreq(hz);
  }
  setEqLpQ(q: number) {
    this.eq.setLpQ(q);
  }

  // --- EQ routing: bypass (A/B the EQ) + solo (audition one band) ---
  get eqBypassed() {
    return this.eq.bypassed;
  }
  setEqBypass(on: boolean) {
    // Bypass is the single source of truth (same rule as BaseFxDevice.setBypass): toggling it by
    // hand mid-throw CLEARS the throw, restoring your curve, so "off means off" and the pad can't
    // leave the preset stuck in the channel.
    this.clearEqThrow();
    this.eq.setBypass(on);
  }
  soloBand(hz: number, q = 4) {
    this.eq.solo(hz, q);
  }
  clearSolo() {
    this.eq.clearSolo();
  }

  /** Restore the EQ to flat: all band gains 0 dB, every node back to its default
   *  frequency / bell width, the cut filters parked off, bypass cleared. */
  resetEq() {
    this.clearEqThrow();
    this.eq.reset();
  }

  /** Reset the CURVE only — the wet/dry and the bypass are performance state the DJ is holding,
   *  not settings. This is what the panel's RESET does; `resetEq()` (blend + bypass too) stays
   *  for a full teardown, e.g. loading a fresh deck. */
  resetEqParams() {
    this.clearEqThrow();
    this.eq.resetParams();
  }

  // --- EQ CURVE THROW (the EQ's FX pad) ----------------------------------------------------
  // The EQ can't go dormant-and-throw like SAT/CRUSH — it IS the channel EQ, always in circuit.
  // So its pad throws a CURVE instead: press snapshots the whole curve and morphs to the ARMED
  // preset (the one last picked in the panel / cycled with FX-SELECT); release morphs back to
  // exactly what you were riding. Eq3.applyCurve ramps rather than steps, so a slam doesn't click.
  private eqSnapshot: Record<string, number> | null = null;
  private eqThrowWasBypassed = false;
  // Same guarantee every other pad throw makes (BaseFxDevice.throwMix / MixFloorGuard) — a
  // dialled-down wet/dry shouldn't leave a thrown curve silent or muffled with no clue why the pad
  // lit up but the sound barely moved. Eq3 isn't a BaseFxDevice (it's fully-wet in-series, not a
  // send), so this pad's own throw can't inherit the base class's version — but it reuses the exact
  // SAME shared primitive rather than re-deriving the snapshot/floor/restore shape by hand.
  private readonly eqMixGuard = new MixFloorGuard();
  // The mix moves on the same clock as the curve (Eq3.applyCurve's default morph), so a throw is
  // ONE gesture rather than a ramped curve with a stepped blend jumping underneath it.
  private static readonly EQ_THROW_RAMP_S = 0.012;
  private _armedEq: FxPreset | null = null;

  /** Arm the preset the EQ pad throws. Called on every EQ preset apply (mouse or hardware). */
  armEqPreset(p: FxPreset | null) {
    this._armedEq = p;
  }
  /** What the pad would throw right now — the armed preset, else a bass kill (the pad's own default:
   *  there are no built-in presets to borrow one from since 2026-12-16). */
  get armedEqPreset(): FxPreset | null {
    return this._armedEq ?? EQ_THROW_DEFAULT;
  }
  eqThrow(on: boolean): void {
    if (on) {
      const p = this.armedEqPreset;
      if (this.eqSnapshot || !p) return; // already thrown / nothing to throw
      this.eqSnapshot = this.eq.snapshotParams();
      this.eqThrowWasBypassed = this.eq.bypassed;
      if (this.eq.bypassed) this.eq.setBypass(false); // a thrown curve is audible even from bypass
      // the dialled mix stands; the floor only rescues one that is off (see BaseFxDevice.setThrow)
      this.eqMixGuard.engage(() => this.eq.mix, (v) => this.eq.setMix(v, Deck.EQ_THROW_RAMP_S), this.eq.mix < MIX_SILENT ? this.eq.paramDefault("mix") : null);
      this.eq.applyCurve(p.params);
    } else {
      if (!this.clearEqThrow()) return;
      // Re-read the LIVE bypass rather than trusting the capture: if you bypassed by hand during
      // the throw, setEqBypass already cleared it and this branch never runs.
      if (this.eqThrowWasBypassed && !this.eq.bypassed) this.eq.setBypass(true);
      this.eqMixGuard.release((v) => this.eq.setMix(v, Deck.EQ_THROW_RAMP_S));
    }
  }
  get eqThrowing(): boolean {
    return this.eqSnapshot != null;
  }
  /** Restore the pre-throw curve if one is in flight. True if a throw was actually cleared. */
  private clearEqThrow(): boolean {
    const s = this.eqSnapshot;
    if (!s) return false;
    this.eqSnapshot = null;
    this.eq.applyCurve(s);
    return true;
  }

  // --- FX rack: the channel-strip device chain. Every device — the EQ included — is a
  // first-class, addable/removable member. Slots index the FULL rack. The EQ is a SINGLE
  // persistent instance (`this.eq`): it can be pulled out of and pushed back into the chain
  // but is never destroyed, so the eq* proxies / color filter / automix / MIDI always have
  // a live target (no audio while the EQ is out). The EQ's PARAMS still ride the eq*
  // ControlParams; the `fx` snapshot syncs only its presence + position (empty params).
  // ★ Every kind the rack can hold, and it must STAY that way: applyFxSnapshot filters incoming
  // slots against this set, so a kind missing here is saved by fxSnapshot() and then silently
  // dropped on the way back in — its params reset on every reload, profile load and room sync.
  // "comp" was missing exactly that way despite being permanently resident (see RACK_ORDER).
  private static readonly FX_KINDS: ReadonlySet<string> = new Set<FxKind>(["eq", "delay", "reverb", "saturator", "crush", "mod", "gate", "noise", "comp"]);
  // Effects driven by a momentary pad-throw — added DORMANT (bypassed) so the pad is the trigger.
  private static readonly PAD_THROW_KINDS: ReadonlySet<string> = new Set<FxKind>(["saturator", "crush", "mod", "gate", "noise"]);
  // The permanent pad-FX bank: every FX pad's backing device is ALWAYS resident, in pad-layout
  // order (ECHO·VERB·SAT·CRUSH / —·GATE·NOISE; CENS is transport-reverse, no device). They sit
  // DORMANT (bypassed → wet pruned, zero CPU) until thrown, so every pad is one tap from firing
  // AND one right-click from its control surface. "Opening" an effect just reveals an always-live
  // device — nothing is loaded on demand (DSP is decoupled from display).
  private static readonly PAD_FX_ORDER: readonly FxKind[] = ["delay", "reverb", "saturator", "crush", "mod", "gate", "noise"];
  // The full permanent rack, in SIGNAL ORDER. The comp sits LAST on purpose: it is the thing that
  // catches whatever the EQ boosted and the saturator drove, so it has to see the finished channel.
  // It has no pad (the bank is full, and a compressor isn't a throw) — it lives in the strip.
  private static readonly RACK_ORDER: readonly FxKind[] = [...Deck.PAD_FX_ORDER, "comp"];
  // Devices that can never be removed/added at runtime (fixed-membership rack): the EQ channel
  // strip + the whole pad-FX bank. Reorder still applies (chain order is musical); presence doesn't.
  private static readonly PERMANENT_KINDS: ReadonlySet<string> = new Set<FxKind>(["eq", ...Deck.RACK_ORDER]);
  /** Build a device FOR A CHAIN. Uniqueness is per chain now (the rack refuses a duplicate kind),
   *  so this makes a fresh instance every time — except the master's EQ, which stays the deck's own
   *  `this.eq` because the eq* ControlParams, the session sync and the EQ throw all address that
   *  one object by name. A stem chain that wants an EQ gets its own. */
  /** Set by AudioEngine: a worklet-backed device was just built BEFORE addModule() landed, so it
   *  is a pass-through. Only the engine owns the worklet promise, so only it can schedule the
   *  repair — the deck's job is to say that one is needed.
   *
   *  ★ WHY A HOOK AND NOT A CALL SITE. The old repair ran ONCE, in the engine's constructor, after
   *  ensureWorklets resolved — which covers a rack restored at BOOT and nothing else. A rack that
   *  arrives LATER from the wire (a co-DJ's fxRack intent, applyFxSnapshot / applyFxChains) had no
   *  repair at all: the device wired input straight to output, looked entirely normal, and did
   *  nothing for the life of the deck. The operator hit precisely that: "i noticed when i loaded
   *  reverb it didnt appear for the other users in the session". Hanging the repair off the DEGRADE
   *  rather than off a location covers every path that can build one — boot, wire, and any later
   *  add — because the trigger is now the cause. */
  onDegradedFx?: () => void;

  /**
   * THE DECK'S SOUND, AS DATA (studio/source.ts FxPrint): the master chain's devices that are
   * actually shaping the sound right now — the EQ (if it is not flat), and every effect that is on
   * (not bypassed) — with their settings, in signal order. A grab carries this, and the bake prints
   * it into the audio. Undefined when nothing is shaping it (the raw track is what you hear).
   */
  fxPrint(chainName?: string): { chain: { kind: string; params: Record<string, number> }[] } | undefined {
    const chain: { kind: string; params: Record<string, number> }[] = [];
    // A track routed to one CHAIN runs that chain's devices first, then the channel's (as live).
    const via = chainName ? this.rack.chainList.find((c) => !c.master && c.name === chainName) : undefined;
    for (const d of [...(via?.devices ?? []), ...this.rack.master.devices]) {
      if (d.bypassed && !d.throwing) continue;
      const params = { ...d.snapshotParams() };
      if (d.kind === "eq" && Object.entries(params).every(([k, v]) => Math.abs(v - d.paramDefault(k)) < 1e-6)) continue; // a flat EQ shapes nothing
      const mix = d.getParam("mix");
      if (d.kind !== "eq" && Number.isFinite(mix)) params.mix = mix;
      chain.push({ kind: d.kind, params });
    }
    return chain.length ? { chain } : undefined;
  }

  private makeFx(kind: string, chainId = "master"): FxDevice | null {
    const d = this.makeFxRaw(kind, chainId);
    // Ask for a repair the moment a device admits it lost the worklet race. Idempotent and cheap
    // on the engine side (one coalesced pass per worklet load), so firing it per device is fine.
    if (d?.degraded) this.onDegradedFx?.();
    return d;
  }

  private makeFxRaw(kind: string, chainId = "master"): FxDevice | null {
    switch (kind) {
      case "eq":
        return chainId === "master" ? this.eq : new Eq3(this.ctx);
      case "delay":
        return new DelayFx(this.ctx);
      case "reverb":
        return new ReverbFx(this.ctx);
      case "saturator":
        return new SaturatorFx(this.ctx);
      case "crush":
        return new CrushFx(this.ctx);
      case "mod":
        return new ModFx(this.ctx);
      case "gate":
        return new GateFx(this.ctx);
      case "comp":
        return new CompFx(this.ctx);
      case "noise":
        return new NoiseFx(this.ctx);
      default:
        return null;
    }
  }
  /** ★ REPAIR THE PASS-THROUGHS. A worklet-backed device built before addModule() landed carries
   *  audio without processing it, forever (see FxDevice.degraded). The pad bank dodges that by
   *  waiting for ensureWorklets(); a rack RESTORED from a saved snapshot at boot does not get to
   *  choose when it arrives, so a COMP or a reverb in a saved rack could come back inert — looking
   *  entirely normal, which is what made it a "sometimes it just does nothing" bug rather than an
   *  obvious one. Called by AudioEngine once the modules are actually registered. */
  rebuildDegradedFx(): number {
    return this.rack.rebuildDegraded((kind, chainId) => this.makeFx(kind, chainId));
  }

  /** Devices still running as pass-throughs on this deck — see FxRack.degradedDevices. */
  degradedFx(): { chain: string; kind: string }[] {
    return this.rack.degradedDevices();
  }

  /** Every device this deck owns, in SIGNAL order — stem chains first, then the master. Slot
   *  indices walk THIS list. With only a master chain (the default, and everything that shipped
   *  before chains) it is exactly the old flat rack, so nothing that addresses a slot had to
   *  learn a new trick. */
  get fxDevices(): readonly FxDevice[] {
    return this.rack.allDevices;
  }
  fxDeviceAt(i: number): FxDevice | undefined {
    return this.rack.allDevices[i];
  }
  /** Which chain a slot belongs to — the bridge between the index space above and the address
   *  space the chains actually use. */
  fxAddrAt(i: number): FxAddr | undefined {
    const d = this.rack.allDevices[i];
    return d ? this.rack.addrOf(d) : undefined;
  }
  /** ★ THE PORTABLE ADDRESS of a slot — the chain's NAME plus the device kind, which is what goes
   *  on the wire. Not the id: chain ids are per-deck sequence numbers ("c3") that mean nothing on
   *  another machine, the same reason applyFxChainSnapshot rebuilds chains by name. Undefined when
   *  the slot names nothing. */
  fxWireAddrAt(i: number): { chain: string; fx: string } | undefined {
    const d = this.rack.allDevices[i];
    if (!d) return undefined;
    const c = this.rack.chainList.find((x) => x.devices.includes(d));
    return c ? { chain: c.name, fx: d.kind } : undefined;
  }
  /** Resolve a portable address back to a slot HERE. -1 when this deck has no such chain or no
   *  such device in it — the caller must then do NOTHING, because the alternative is moving a
   *  device the sender never named. */
  fxSlotOf(chain: string, fx: string): number {
    const c = this.rack.chainList.find((x) => x.name === chain);
    const d = c?.devices.find((x) => x.kind === fx);
    return d ? this.rack.allDevices.indexOf(d) : -1;
  }
  /** The stem chains as they go on the wire, and back. `applyFxChainSnapshot` already rebuilds
   *  them by name; this just names the pair so an intent can carry them. */
  fxChainsForWire(): FxChainSlot[] {
    return this.fxChainSnapshot();
  }
  applyFxChains(chains: ReadonlyArray<FxChainSlot> | undefined): void {
    this.applyFxChainSnapshot(chains);
  }

  /** This deck's signal BEFORE its own rack — what the other deck's compressor listens to when its
   *  sidechain is set to EXT. It has to be the pre-rack tap: patch a deck's OUTPUT into the other
   *  deck's comp and the two racks depend on each other, which is a genuine cycle in the audio graph
   *  (A.out → B.comp → B.out → A.comp → A.out) and Web Audio will mute it. Upstream of both racks,
   *  there is no cycle. The cost is that it hears the other deck even with its fader down — which is
   *  why EXT is opt-in per deck, not the default. */
  get sidechainTap(): AudioNode {
    return this.rack.input;
  }
  /** The channel's compressor (a permanent rack resident) — for the engine's sidechain patching. */
  get compDevice(): CompFx | undefined {
    return this.rack.deviceAt(this.rack.indexOf("comp")) as CompFx | undefined;
  }

  // ---- CHAINS ----------------------------------------------------------------------------------
  // The chain list lives HERE, in the engine, not in a component: the strip renders it, the pads
  // play it, and a session will one day sync it — three readers means it cannot belong to any one
  // of them.
  get fxChainList(): readonly FxChain[] {
    return this.rack.chainList;
  }
  fxChain(id: string): FxChain | undefined {
    return this.rack.chain(id);
  }
  fxDevice(addr: FxAddr): FxDevice | undefined {
    return this.rack.device(addr);
  }
  addFxChain(name: string, stems = 0): FxChain {
    const id = `c${this.chainSeq++}`;
    const c = this.rack.addChain(id, name, stems);
    this.syncStemTaps();
    return c;
  }
  removeFxChain(id: string): boolean {
    const ok = this.rack.removeChain(id);
    if (ok) this.syncStemTaps();
    return ok;
  }
  setFxChainStems(id: string, stems: number) {
    this.rack.setChainStems(id, stems);
    this.syncStemTaps();
  }
  setFxChainName(id: string, name: string) {
    this.rack.setChainName(id, name);
  }
  /** Drag a chain to a new place in the row. Arrangement only — chains are parallel, so nothing
   *  in the graph moves (see FxRack.moveChain). */
  moveFxChain(id: string, to: number): boolean {
    return this.rack.moveChain(id, to);
  }
  /** The chain on `other` that MEANS the same thing as `c` — matched by NAME, created with the
   *  same stems if it has none. Ids are per-deck sequence numbers and mean nothing across decks;
   *  the name is what a DJ recognises, and what both chips read. */
  private likeChainOn(other: Deck, c: FxChain): FxChain {
    if (c.master) return other.rack.master;
    const hit = other.rack.chainList.find((o) => !o.master && o.name === c.name);
    if (hit) return hit;
    const made = other.addFxChain(c.name);
    if (c.stems) other.setFxChainStems(made.id, c.stems); // enforces the partition on THAT deck
    return made;
  }
  /** Create a device and put it in a chain. Null if the chain already holds that kind, or the kind
   *  is unknown. Pad-throw kinds land DORMANT, exactly as they do in the master rack. */
  addFxTo(chainId: string, kind: FxKind, at?: number): FxDevice | null {
    const d = this.makeFx(kind, chainId);
    if (!d) return null;
    if (!this.rack.addDevice(chainId, d, at)) {
      if (d !== this.eq) d.dispose?.(); // refused (duplicate kind) — do not leak the instance
      return null;
    }
    if (Deck.PAD_THROW_KINDS.has(kind)) d.setBypass(true, true);
    return d;
  }
  removeFxFrom(addr: FxAddr): boolean {
    return this.rack.removeDevice(addr);
  }
  moveFxIn(chainId: string, from: number, to: number) {
    this.rack.moveDevice(chainId, from, to);
  }
  /** Turn the per-stem taps on iff some chain actually listens to stems, and (re)hand the rack the
   *  way to reach them. Idempotent — every chain edit ends here. */
  private syncStemTaps() {
    // ★ A STEM CHAIN NEEDS STEMS TO EXIST. Without them the worklet holds ONE pcm group, so tap 0
    // carries the WHOLE TRACK and taps 1-3 are silent — a "drums" chain would process everything
    // while bass/voice/inst chains got nothing, which is the worst possible failure: it looks
    // routed and sounds wrong. With no stems the rack falls back to feeding the sum the whole
    // signal (see FxRack.rebuild), so the deck plays normally and the stem chains simply wait.
    const needs = this.rack.needsStems && this.hasStems;
    this.setStemTaps(needs);
    this.rack.setStemSource(needs ? (i) => this.stemTap(i) : null);
  }
  private chainSeq = 1;

  // ★ THE PADS' AIM. A pad is a pointer, and what it points AT is the focused chain — so the same
  // GATE pad chops the master while you are on the master and chops the drums the moment you move
  // to a drum chain. The master is the fallback, never a silent one: if the focused chain has no
  // device of that kind the pad simply does not light.
  private focusedChain = "master";
  setFxFocus(id: string) {
    this.focusedChain = id;
  }
  get fxFocus(): string {
    return this.focusedChain;
  }
  /** The chain the PADS act on. FX follows focus; FX2 is pinned to the MASTER chain.
   *
   *  That mirrors the hardware this bank is named after: rekordbox's PAD FX 1 and PAD FX 2 are two
   *  INDEPENDENT banks of effect assignments with identical momentary behaviour — not two gestures
   *  over one set. (Pioneer's Pad Editor defines both with the same sentence, "While the pad is
   *  being pressed, the assigned FX is turned on".) htl has no free per-pad assignment, but a chain
   *  IS a set of devices, so "a second bank" translates to "a second chain".
   *
   *  It also fixes a real cost of pads-follow-focus: focusing a stem chain to tweak it used to take
   *  away the pads you were performing with. FX2 keeps the master chain reachable throughout.
   *
   *  ★ ONE SOURCE FOR RENDER AND PRESS. padsForDeck() draws this chain and padDev() throws into it,
   *  both through this getter, so the bank you see and the bank you hit cannot drift apart. The
   *  previous shape had no such answer, which is how three comments came to describe a split the
   *  code never implemented (thread 9ee26ff4).
   *
   *  When focus IS master — the default until you make a chain — both banks show the same devices,
   *  honestly: there is only one chain, so there is only one bank of effects to show. */
  get padChain(): string {
    // FX2 is the MOVES bank now (components/movePads.ts), not the master chain, so the pads' chain
    // is simply the focused one.
    return this.padChainOverride ?? this.focusedChain;
  }

  /** An EXPLICIT pad chain, winning over the padMode default. Set only while applying a pad
   *  gesture that already NAMES its chain — a co-DJ's press, or a replayed recording, which arrive
   *  over the wire carrying the chain they fired on (fxPadArg).
   *
   *  Why an override and not setFxFocus, which this path used to use: (1) padChain reads padMode,
   *  so a receiver sitting in FX2 would have resolved "master" and thrown away the chain the sender
   *  named — the remote press would fire the wrong effect, which is the exact bug the wire format
   *  was rewritten to kill; and (2) moving the local user's FOCUS because someone else pressed a
   *  pad is a visible side effect nobody asked for. An override does the routing without touching
   *  what the user is looking at. */
  padChainOverride: string | null = null;

  /** Resolve a kind for a PAD: the pad chain only. Deliberately NOT falling back to the
   *  master — a pad that silently fires somewhere else is worse than one that does nothing, and
   *  the strip shows you which chain you are on. */
  private padDev(kind: FxKind): FxDevice | undefined {
    return this.rack.chain(this.padChain)?.devices.find((d) => d.kind === kind);
  }

  hasFxKind(kind: FxKind): boolean {
    return this.rack.list.some((d) => d.kind === kind);
  }
  /** Add a device at rack index `at` (default: end). Null if unknown / the single EQ is
   *  already present. */
  addFx(kind: FxKind, at = this.rack.list.length): FxDevice | null {
    const d = this.makeFx(kind);
    if (!d) return null;
    this.rack.add(d, at);
    // Pad-throw effects are momentary TRIGGERS (FLX4/rekordbox-style): they start DORMANT
    // (bypassed) and the pad enables + applies them while held, then they go back off on
    // release (setThrow snapshots/restores the bypass). Un-bypass in the panel to run one
    // persistently. ECHO/VERB target delay/reverb (real sends you dial), so those stay active.
    if (Deck.PAD_THROW_KINDS.has(kind)) d.setBypass(true);
    return d;
  }
  removeFxAt(i: number) {
    // Fixed-membership rack: the EQ channel strip AND the whole pad-FX bank are permanent
    // residents (always present, one per kind, never removable) — A/B them with bypass, dial
    // them in the panel. Only reorder moves them. Nothing here ever leaves the chain.
    if (Deck.PERMANENT_KINDS.has(this.rack.deviceAt(i)?.kind ?? "")) return;
    this.rack.remove(i);
  }
  /** Provision the permanent pad-FX bank (delay…noise) as DORMANT residents so every FX pad is
   *  always armed and every effect is one right-click from its panel. Idempotent + re-runnable.
   *  MUST run AFTER the worklets load — ReverbFx/CrushFx/ModFx build AudioWorkletNodes in their
   *  constructors, and before addModule() those throw and the device degrades to its native
   *  fallback for good. AudioEngine calls this once ensureWorklets() resolves (see its ctor). */
  ensurePadFx() {
    // ★ The master boots holding the two devices that belong ON a master — the EQ you mix with and
    // the comp that glues it. The rest are not "missing": a chain now OWNS its devices, so the
    // pad-FX bank is built where it is asked for, one instance per chain, instead of nine
    // permanent residents of the only rack there used to be.
    for (const kind of Deck.MASTER_BOOT) {
      if (this.rack.indexOf(kind) >= 0) continue; // re-run guard
      const d = this.makeFx(kind, "master");
      if (d) this.rack.add(d);
    }
    this._rackReady = true;
    this.onRackReady?.();
  }
  private static readonly MASTER_BOOT: readonly FxKind[] = ["eq", "comp"];
  private _rackReady = false;
  /** ★ Is the rack a RACK yet? The EQ is built in the constructor, but the other eight can only be
   *  built once the worklets are attached (see ensurePadFx) — so for a beat at boot `fxDevices` is
   *  the EQ, ALONE. A surface that renders that list faithfully shows a one-tab rack with the EQ
   *  in it, which is exactly the legacy shape from when the EQ *was* the one special device. It
   *  isn't a stale render or a missing refresh: the rack really is half-built, and the answer is to
   *  not present it until it's whole. */
  get fxRackReady(): boolean {
    return this._rackReady;
  }
  /** Fired when the rack finishes provisioning — the UI has no other way to learn it (the fill-in
   *  happens in a promise callback, off React's world entirely). Idempotent: ensurePadFx may re-run. */
  onRackReady?: () => void;
  moveFx(from: number, to: number) {
    this.rack.move(from, to);
  }
  setFxParam(i: number, param: string, v: number) {
    this.fxDeviceAt(i)?.setParam(param, v);
  }
  setFxBypass(i: number, on: boolean, hard = false) {
    this.fxDeviceAt(i)?.setBypass(on, hard);
  }
  resetFxAt(i: number) {
    this.fxDeviceAt(i)?.reset();
  }
  /** Character only — keeps the wet/dry and the on/off (see FxDevice.resetParams). */
  resetFxParamsAt(i: number) {
    this.fxDeviceAt(i)?.resetParams();
  }
  // ECHO OUT / REVERB OUT — the two time-based pad throws. They used to run their own
  // snapshot-and-restore here (a `wasBypassed` capture + a 2.4 s re-bypass timer), which meant a
  // manual bypass mid-throw couldn't clear their latch and the capture could go stale under it.
  // They're now the SAME primitive every other pad FX uses (BaseFxDevice.setThrow): bypass is the
  // single source of truth, and the ring-out survives as a per-device release delay
  // (DelayFx/ReverbFx.throwReleaseMs = 2400 ms) rather than a bespoke timer on the deck.
  echoOut(on: boolean): void {
    (this.padDev("delay") as DelayFx | undefined)?.setThrow(on);
  }
  /** A delay device is present to throw an echo from (gates the ECHO control). */
  get canEchoOut(): boolean {
    return !!this.padDev("delay");
  }
  get echoingOut(): boolean {
    return (this.padDev("delay") as DelayFx | undefined)?.throwing ?? false;
  }
  reverbOut(on: boolean): void {
    (this.padDev("reverb") as ReverbFx | undefined)?.setThrow(on);
  }
  get canReverbOut(): boolean {
    return !!this.padDev("reverb");
  }
  get reverbingOut(): boolean {
    return (this.padDev("reverb") as ReverbFx | undefined)?.throwing ?? false;
  }
  // SATURATOR THROW — slam the rack's saturator drive while held (pad-FX). No-op without a
  // saturator in the chain (canSatThrow gates the pad).
  satThrow(on: boolean): void {
    (this.padDev("saturator") as SaturatorFx | undefined)?.setThrow(on);
  }
  get canSatThrow(): boolean {
    return !!this.padDev("saturator");
  }
  get satThrowing(): boolean {
    return (this.padDev("saturator") as SaturatorFx | undefined)?.throwing ?? false;
  }
  // CRUSH THROW — smash the rack's bitcrusher to a heavy setting while held (pad-FX). No-op
  // without a crusher in the chain (canCrushThrow gates the pad).
  crushThrow(on: boolean): void {
    (this.padDev("crush") as CrushFx | undefined)?.setThrow(on);
  }
  get canCrushThrow(): boolean {
    return !!this.padDev("crush");
  }
  get crushThrowing(): boolean {
    return (this.padDev("crush") as CrushFx | undefined)?.throwing ?? false;
  }
  // MOD THROW — deepen the rack modulator's swirl (depth + feedback) while held (pad-FX).
  modThrow(on: boolean): void {
    (this.padDev("mod") as ModFx | undefined)?.setThrow(on);
  }
  get canModThrow(): boolean {
    return !!this.padDev("mod");
  }
  get modThrowing(): boolean {
    return (this.padDev("mod") as ModFx | undefined)?.throwing ?? false;
  }
  // GATE THROW — slam the rack's trance-gate to a full-depth stutter while held (pad-FX). No-op
  // without a gate in the chain (canGateThrow gates the pad).
  gateThrow(on: boolean): void {
    (this.padDev("gate") as GateFx | undefined)?.setThrow(on);
  }
  get canGateThrow(): boolean {
    return !!this.padDev("gate");
  }
  get gateThrowing(): boolean {
    return (this.padDev("gate") as GateFx | undefined)?.throwing ?? false;
  }
  // NOISE THROW — engage the rack's noise riser while held (RISE mode auto-builds, else a manual
  // gate at the current sweep); release cuts it (the drop). No-op without a noise device.
  noiseThrow(on: boolean): void {
    (this.padDev("noise") as NoiseFx | undefined)?.setThrow(on);
  }
  get canNoiseThrow(): boolean {
    return !!this.padDev("noise");
  }
  get noiseThrowing(): boolean {
    return (this.padDev("noise") as NoiseFx | undefined)?.throwing ?? false;
  }
  /** Copy ONE device to the other deck. ★ A COPY CARRIES ITS ADDRESS. A device lives at
   *  (chain, kind), and a reverb built on your drums is a reverb ON DRUMS — landing it in the other
   *  deck's master would keep the effect and throw away the half of it that matters. So it lands in
   *  the chain of the same NAME, and if the other deck has no such chain the copy brings the chain
   *  with it. Returns the destination address, or null. */
  copyFxTo(other: Deck, addr: FxAddr): FxAddr | null {
    const from = this.rack.chain(addr.chain);
    const src = this.rack.device(addr);
    if (!from || !src) return null;
    const dstChain = this.likeChainOn(other, from);
    const dst = dstChain.devices.find((d) => d.kind === src.kind) ?? other.addFxTo(dstChain.id, src.kind);
    if (!dst) return null;
    const p = src.snapshotParams();
    for (const k in p) dst.setParam(k, p[k]);
    dst.setBypass(src.bypassed, true); // administrative copy, not a live toggle — land it instantly
    return { chain: dstChain.id, kind: src.kind };
  }
  /** Copy a WHOLE chain — its name, its stems, and every device it holds with its params and its
   *  ORDER, which inside a chain is signal order and so has to travel too. Devices the destination
   *  already holds are overwritten in place; devices it holds that this one does not are LEFT
   *  ALONE and settle after the copied run. A copy adds, it does not prune: silently deleting the
   *  other deck's work is not something a one-click gesture gets to do. Returns the destination
   *  chain id, or null. */
  copyFxChainTo(other: Deck, chainId: string): string | null {
    const c = this.rack.chain(chainId);
    if (!c) return null;
    const dst = this.likeChainOn(other, c);
    if (!c.master && dst.stems !== c.stems) other.setFxChainStems(dst.id, c.stems);
    for (const d of c.devices) this.copyFxTo(other, { chain: c.id, kind: d.kind });
    c.devices.forEach((d, i) => {
      const at = dst.devices.findIndex((x) => x.kind === d.kind);
      if (at >= 0 && at !== i) other.moveFxIn(dst.id, at, i);
    });
    return dst.id;
  }
  /** Serialize the WHOLE chain (order + presence) for the session snapshot + profiles. The
   *  EQ carries no params here — those ride the eq* ControlParams — just its slot/position. */
  fxSnapshot(): FxSlot[] {
    return this.rack.list.map((d) => ({
      kind: d.kind,
      bypassed: d.bypassed,
      params: d.kind === "eq" ? {} : d.snapshotParams(),
    }));
  }
  /** Reconcile the rack to `slots`: ADD what the snapshot has and we lack, REMOVE what we have and
   *  it lacks, then sync params + bypass by kind and match the order.
   *
   *  ★ IT USED TO DO NEITHER, and that was the "effects don't sync" bug. This said "Membership is
   *  now FIXED (EQ + the permanent pad-FX bank are always resident), so this never adds or removes"
   *  and enforced it with `if (idx < 0) continue; // shouldn't happen post-provision`. TRUE when
   *  written. Then a chain came to OWN its devices (ensurePadFx boots only eq + comp) and the ＋
   *  button made membership variable, and this line never learned — so a co-DJ's added reverb was
   *  dropped on the floor while eq and comp, resident on both sides, synced perfectly. Operator:
   *  "i add reverb to master, other user does not see reverb, but eq and comp the stock fx are
   *  there and synced, just not add/removes." Diagnosed by Deckard.
   *
   *  ★ ADDS ONLY WHAT IS MISSING — never a wholesale rebuild, even though a rebuild would also
   *  produce the right membership. Tearing the master down destroys LIVE AudioNodes: a reverb tail
   *  mid-decay, a delay's feedback, a gate mid-cycle. So a co-DJ turning one knob must not glitch
   *  everyone else's rack, which is exactly what copying roomSim's fake (a wholesale rebuild — the
   *  right outcome by the wrong method) would have done.
   *
   *  The EQ reuses `this.eq` and its params ride the eq* path (skipped here). `undefined` = an older
   *  snapshot with no FX info → leave the rack alone entirely. Unknown kinds are ignored and are
   *  never read as removals. eq and comp can never be removed (UNDELETABLE_MASTER_KINDS). */
  applyFxSnapshot(slots: ReadonlyArray<{ kind: string; bypassed: boolean; params: Record<string, number> }> | undefined) {
    if (!slots) return;
    // Guarantee the bank is resident before syncing — covers a restore/room-intent that lands
    // BEFORE the AudioEngine ctor's post-worklet provisioning (early boot). Idempotent: a no-op
    // once provisioned, so the common path just syncs. (On a very-early restore this provisions
    // exactly as the old rebuild did — same worklet-availability characteristics, never param loss.)
    this.ensurePadFx();
    const known = slots.filter((s) => Deck.FX_KINDS.has(s.kind));
    // MEMBERSHIP FIRST, params second — a device has to exist before its params can land on it.
    // The decision is a pure function (fxSnapshotReconcile) so the node suite can test it and so
    // roomSim's fake runs the SAME algorithm instead of claiming to mirror this one.
    const delta = rackDelta(
      this.rack.list.map((d) => d.kind),
      known.map((s) => s.kind),
    );
    for (const kind of delta.remove) {
      const at = this.rack.indexOf(kind as FxKind);
      if (at >= 0) this.rack.remove(at); // rack.remove, not removeFxAt: that one guards the OLD fixed-membership set
    }
    for (const kind of delta.add) {
      const d = this.makeFx(kind, "master");
      if (!d) continue;
      this.rack.add(d);
      // Pad-throw kinds land DORMANT exactly as a local add does, so a synced rack behaves like a
      // hand-built one; the snapshot's own bypass value is applied below and wins either way.
      if (Deck.PAD_THROW_KINDS.has(kind)) d.setBypass(true, true);
    }
    for (const s of known) {
      const idx = this.rack.indexOf(s.kind as FxKind);
      if (idx < 0) continue; // creation refused (unknown kind / duplicate) — nothing to sync onto
      const d = this.rack.deviceAt(idx);
      if (!d || d.kind === "eq") continue; // EQ params come from the eq* ControlParams
      for (const k in s.params) d.setParam(k, s.params[k]);
      d.setBypass(s.bypassed, true); // restoring a snapshot/room-intent, not a live toggle — instant
    }
    // Match the chain order to the snapshot (listed kinds first, in order; residents the snapshot
    // omits keep their relative tail position). No-op when the order already matches.
    this.rack.orderByKinds(known.map((s) => s.kind));
  }

  /** ★ THE STEM CHAINS, WHICH THE SNAPSHOT NEVER CARRIED. `fxSnapshot()` serialises `rack.list`,
   *  and `rack.list` IS the master chain — so a DJ who built three stem chains, named them, gave
   *  them stems and dialled the devices in them lost all of it on refresh, silently, because the
   *  master came back and looked like a successful restore. The master still rides `fx`; this is
   *  everything else. */
  fxChainSnapshot(): FxChainSlot[] {
    return this.rack.chainList
      .filter((c) => !c.master)
      .map((c) => ({
        name: c.name,
        stems: c.stems,
        devices: c.devices.map((d) => ({ kind: d.kind, bypassed: d.bypassed, params: d.kind === "eq" ? {} : d.snapshotParams() })),
      }));
  }
  /** Rebuild the stem chains from a snapshot. `undefined` = a snapshot written before chains were
   *  persisted → leave whatever is there (never destroy on an OLD snapshot); `[]` = explicitly no
   *  stem chains. Ids are NOT restored: they are per-deck sequence numbers that mean nothing across
   *  a reload, and everything that addresses a chain (the strip's selection, the pads) re-reads the
   *  live list. What a DJ recognises is the NAME, so that is what is preserved. */
  applyFxChainSnapshot(chains: ReadonlyArray<FxChainSlot> | undefined) {
    if (!chains) return;
    // ★ DON'T REBUILD WHAT ALREADY MATCHES. Tearing the chains down and re-adding them destroys
    // live AudioNodes — a reverb tail, a delay's feedback, a gate mid-cycle — so doing it on every
    // arriving rack message would make a co-DJ's preset pick audibly glitch someone else's stems.
    // When the STRUCTURE is identical (same chains, same stems, same devices in the same order),
    // the difference can only be params and bypass, so write those in place and keep the audio.
    if (this.fxChainStructureMatches(chains)) {
      const live = this.rack.chainList.filter((c) => !c.master);
      chains.forEach((c, i) => {
        live[i].devices.forEach((d, j) => {
          const s = c.devices[j];
          if (d.kind !== "eq") for (const k in s.params) d.setParam(k, s.params[k]);
          d.setBypass(s.bypassed, true);
        });
      });
      return;
    }
    // ★ RECONCILE PER CHAIN. This used to remove EVERY non-master chain and rebuild all of them the
    // moment the structure differed — which is exactly what adding one device does. So the single
    // gesture the operator reported ("chain 1 add reverb, apply to vocals") destroyed the live
    // AudioNodes of every OTHER chain on every peer: a reverb tail cut, a delay's feedback lost, a
    // gate restarted mid-cycle. The fast path above exists precisely to prevent that, and the
    // else-branch undid it on the only path that ever changes membership.
    // The unit is the CHAIN: one the snapshot still names keeps its audio and reconciles its own
    // devices; only a genuinely new chain is built and only a genuinely absent one dies.
    const plan = chainPlan(
      this.rack.chainList.filter((c) => !c.master).map((c) => ({ id: c.id, name: c.name, stems: c.stems ?? 0, devices: c.devices.map((d) => d.kind) })),
      chains,
      Deck.FX_KINDS,
    );
    for (const id of plan.remove) this.removeFxChain(id);
    for (const k of plan.keep) {
      // Stems first: setFxChainStems re-partitions ownership across chains, so a device added to a
      // chain whose claim is about to change should land after the claim settles. Only written when
      // it actually changed — re-writing an unchanged claim churns the partition for nothing.
      if (k.rename != null) this.setFxChainName(k.id, k.rename); // renamed in place: its audio stays (chainPlan)
      if (k.stemsChanged) this.setFxChainStems(k.id, k.snapshot.stems ?? 0);
      for (const kind of k.removeDevices) this.removeFxFrom({ chain: k.id, kind: kind as FxKind });
      for (const kind of k.addDevices) this.addFxTo(k.id, kind as FxKind);
      // Order, in place — moving a device keeps its node alive where re-creating it would not.
      const chain = this.rack.chain(k.id);
      if (chain) {
        k.order.forEach((kind, want) => {
          const at = chain.devices.findIndex((d) => d.kind === kind);
          if (at >= 0 && at !== want) this.moveFxIn(k.id, at, want);
        });
      }
      // Params and bypass for everything that survived OR was just added.
      const live = this.rack.chain(k.id);
      for (const s of k.snapshot.devices) {
        const d = live?.devices.find((x) => x.kind === s.kind);
        if (!d || d.kind === "eq") continue;
        for (const key in s.params) d.setParam(key, s.params[key]);
        d.setBypass(s.bypassed, true);
      }
    }
    for (const c of plan.add) {
      const made = this.addFxChain(c.name);
      // Stems go through setFxChainStems so the one-owner partition is enforced by the same code
      // path a live edit uses — a snapshot must not be able to write a state a gesture cannot.
      if (c.stems) this.setFxChainStems(made.id, c.stems);
      for (const s of c.devices) {
        if (!Deck.FX_KINDS.has(s.kind)) continue;
        const d = this.addFxTo(made.id, s.kind as FxKind);
        if (!d || d.kind === "eq") continue;
        for (const k in s.params) d.setParam(k, s.params[k]);
        d.setBypass(s.bypassed, true); // restoring, not a live toggle — instant
      }
    }
    // ★ THE ROW'S ORDER TOO. A new chain is added at the end and a dragged one was never moved here, so two
    // boards showed one set of chains in different orders, and a rebuilt chain never went back to its place
    // (two-board run, 2026-12-22). No audio moves: chain order is not signal order (FxRack.moveChain).
    this.rack.orderChains(chains.map((c) => c.name));
  }

  /** Is the incoming chain list the same SHAPE as what we hold — names, stems, device kinds and
   *  their order? Params and bypass deliberately do not count: those are what gets written when
   *  the shape matches. */
  private fxChainStructureMatches(chains: ReadonlyArray<FxChainSlot>): boolean {
    const live = this.rack.chainList.filter((c) => !c.master);
    if (live.length !== chains.length) return false;
    return live.every((c, i) => {
      const s = chains[i];
      return (
        c.name === s.name &&
        (c.stems ?? 0) === (s.stems ?? 0) &&
        c.devices.length === s.devices.length &&
        c.devices.every((d, j) => d.kind === s.devices[j].kind)
      );
    });
  }

  /** Combined EQ magnitude (dB) at each frequency in `freqHz`, into `outDb` — the
   *  real biquad response, for drawing the curve. */
  eqMagnitude(freqHz: Float32Array, outDb: Float32Array) {
    this.eq.magnitude(freqHz, outDb);
  }

  /** Spectrum (0…255 per bin): post-fader by default, or pre-EQ (the raw track,
   *  before this channel's EQ) when `source === "pre"`. */
  get spectrumBins() {
    return this.meterL.frequencyBinCount;
  }
  get sampleRate() {
    return this.ctx.sampleRate;
  }
  spectrum(out: Uint8Array, source: "pre" | "post" = "post") {
    const an = source === "pre" ? this.meterPre : this.meterL;
    an.getByteFrequencyData(out as Uint8Array<ArrayBuffer>);
  }

  // Bipolar representation for the one-knob UI / session sync: +hp, −lp, 0 = flat.
  // (When both sides are engaged independently it reports the HP side — the single
  // knob can't draw a band-pass, but the EQ curve shows both real cuts.)
  get filterValue() {
    return this._hp > 0 ? this._hp : -this._lp;
  }
  // One-knob DJ color filter: left = low-pass (cutoff sweeps down), right =
  // high-pass (cutoff sweeps up), centre = bypassed. Bipolar → drives one side, parks
  // the other (so the on-screen knob stays a single flat-centre control).
  setFilter(v: number) {
    const x = Math.max(-1, Math.min(1, v));
    if (x >= 0) {
      this._hp = x;
      this._lp = 0;
    } else {
      this._lp = -x;
      this._hp = 0;
    }
    this.applyFilter();
  }
  // Momentary one-knob filter THROW (FX pad): hold sweeps the colour filter to `target`
  // (−1 = full LP, +1 = full HP), release restores whatever it was before. applyFilter
  // ramps the cutoff, so the sweep in and back are declicked.
  private filterSnapshot: number | null = null;
  filterThrow(target: number, on: boolean): void {
    if (on) {
      if (this.filterSnapshot == null) this.filterSnapshot = this.filterValue;
      this.setFilter(target);
    } else if (this.filterSnapshot != null) {
      this.setFilter(this.filterSnapshot);
      this.filterSnapshot = null;
    }
  }
  get filteringThrow(): boolean {
    return this.filterSnapshot != null;
  }
  // Independent high-pass / low-pass amount (0 = off … 1 = full) — the Starrypad's two
  // dedicated knobs, which can engage both at once (band-pass) instead of one-or-other.
  get hpAmount() {
    return this._hp;
  }
  get lpAmount() {
    return this._lp;
  }
  setHpAmount(a: number) {
    this._hp = Math.max(0, Math.min(1, a));
    this.applyFilter();
  }
  setLpAmount(a: number) {
    this._lp = Math.max(0, Math.min(1, a));
    this.applyFilter();
  }

  // Drive the EQ's own HP/LP cut nodes (the curve's edge handles) from the two filter amounts:
  // HP sweeps its cutoff up (20 → 2200 Hz), LP sweeps its cutoff down (20000 → 320 Hz); 0 on a
  // side parks it open. Both can be engaged (band-pass). The colour filter is ALWAYS live now —
  // its old on/off master (fxOn) was a vestige of the SMART-CFX-turns-filter-on/off design and
  // is gone; the knob's centre IS the off (both amounts 0 = transparent).
  private applyFilter() {
    const hp = this._hp;
    const lp = this._lp;
    this.eq.setHpFreq(hp > 0 ? EQ_HP.min * Math.pow(EQ_HP.max / EQ_HP.min, hp) : EQ_HP.min);
    this.eq.setLpFreq(lp > 0 ? EQ_LP.max * Math.pow(EQ_LP.min / EQ_LP.max, lp) : EQ_LP.max);
  }

  // Integrated RMS loudness (linear) of the loaded track, computed once and
  // cached. Sub-sampled — loudness is a slow average, so a stride is plenty and
  // keeps a multi-minute track from blocking. Used by the "dB" gain-match button.
  get loudness(): number {
    if (this._loudness != null) return this._loudness;
    const b = this.buffer;
    if (!b) return 0;
    let sumSq = 0;
    let n = 0;
    const stride = 64;
    for (let c = 0; c < b.numberOfChannels; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < d.length; i += stride) {
        sumSq += d[i] * d[i];
        n++;
      }
    }
    this._loudness = n ? Math.sqrt(sumSq / n) : 0;
    return this._loudness;
  }

  // ~5 ms fade in/out around every source start/stop kills the clicks you'd
  // otherwise hear on cue, seek, loop and play/pause — this is most of what makes
  // playback feel "tight" like hardware.
  private static readonly FADE = 0.005;

  // Start (or re-seat) the stretch engine at `offset`. The engine owns the
  // playhead, looping, stem mixing and declick — so this just (re)asserts the
  // loop + stem gains and tells it to start. position() stays analytical because
  // the engine advances the playhead at exactly the tempo rate.
  // `gapless` = a re-seat while already playing (cue/loop/hot-cue jump): post the
  // declicked 'seek' (fade-out → reset-at-silence → fade-in) instead of 'start' (which
  // hard-resets the FIFO at full gain → a click). Fresh play from stopped uses 'start'
  // (gain is already 0, so no click) and no stopSource is needed for the gapless path.
  private spawnSource(offset: number, gapless = false) {
    if (!this._loaded || !this.stretchNode) return;
    const t = this.ctx.currentTime;
    // With a loop active, fold the start point into [start, end) so playback
    // begins inside the loop (the engine wraps from there). The clock anchor
    // (startOffset) stays = offset since position() folds it the same way.
    let startAt = offset;
    if (this.loop?.active) {
      const { start, end } = this.loop;
      const len = end - start;
      // Fold ONLY a start that's PAST the loop end back into [start, end) — that's
      // exactly what position() does (it wraps only once pos > loop.start). A point
      // BEFORE the loop must stay put so playback runs UP TO the loop and starts
      // wrapping when it arrives; folding it into the loop made the audio jump into
      // the loop while the drawn playhead (position()) sat before it — they desynced.
      if (len > 0 && startAt >= end) {
        startAt = start + ((startAt - start) % len);
      }
    }
    this.loops.applyLoop();
    for (const name of STEM_NAMES) this.rampStem(name);
    this.stretchNode.port.postMessage({ type: gapless ? "seek" : "start", offset: startAt });
    this.running = true;
    this.startOffset = offset;
    this.startedAt = t;
  }

  // Stop the engine voice (it fades out over its own ~5 ms declick and goes idle).
  private stopSource() {
    if (!this.running) return;
    this.running = false;
    this.stretchNode?.port.postMessage({ type: "stop", fade: Deck.FADE });
  }
}

/** The rate the clock may run at = the rate the stretch engine will actually play (its clamp).
 *  Exported for the test. See ENGINE_RATE_MIN. */
export function clampEngineRate(r: number): number {
  if (!Number.isFinite(r)) return 1;
  return Math.max(ENGINE_RATE_MIN, Math.min(ENGINE_RATE_MAX, r));
}
