import { jacksOf, planCue, type CuePlan, type CueRoute, type CueWorld, type OutputInfo } from "./cueJack";
import { barAnchor, barPhase, beatPhase, beatTimeOffset, commonPhaseError, localTempoDev, nearestBeat, piTrim, slaveFoldTarget, smartKeyShift } from "../analysis/analyze";
import { crossfadeGains } from "./crossfadeCurve";
import { barAlignedStart, phaseAlignedStart } from "./syncAlign";
import { SYNC_INTEGRAL_K, SYNC_PHASE_K, SYNC_TICK_MS, loopKeepsPhase } from "./syncLoop";
import { trace, event } from "../debug/trace";
import { Deck, type SyncRole, type StretchEngineConfig } from "./Deck";
import { cachedBytes, isPhone } from "./trackCache";
import { PRESSER_TAKE, Sampler, voiceOf } from "./Sampler";
import { PadPerformer } from "../studio/padPerformer";
import { TakeLooper } from "../studio/takeLooper";
import { edgeFades, FADE_SEC, Studio } from "../studio/studio";
import { Baker } from "../studio/bake";
import { idbBakeKv } from "../studio/bakeStore";
import { SourceAcquirer, type StemPcm } from "../studio/acquire";
import { renderSong } from "../studio/render";
import { SamplePeek, type PeekBaker } from "../studio/samplePeek";
import { detectOnsets, onsetIndex, stitchPieces, WARP_CAL_AT_SEC, WARP_PAD_SEC, WARP_GUARD_SEC, WARP_XFADE, warpBakePlan, warpKey, type WarpMarkers, warpSpeed, warpStoreKey, warpTrim } from "../studio/warp";
import { hash32 } from "../studio/groove";
import { type ShelfItem } from "../studio/shelf";
import type { ClipSpec } from "../studio/studio";
import { decode as decodeBake, encode as encodeBake } from "../studio/bake";
import { ENGINE_RATE_MAX, ENGINE_RATE_MIN } from "./stretchWorklet";
import { isClip, type FxPrint, type SourceRef } from "../studio/source";
import { Eq3 } from "./Eq3";
import type { FxDevice } from "./Fx";
import { DelayFx } from "./DelayFx";
import { ReverbFx } from "./ReverbFx";
import { SaturatorFx } from "./SaturatorFx";
import { CrushFx } from "./CrushFx";
import { ModFx } from "./ModFx";
import { GateFx } from "./GateFx";
import { NoiseFx } from "./NoiseFx";
import { getCachedTrack } from "./trackCache";
import { decodeAudio } from "./decode";
import { type KitPad, kitRoute, type LaneOut, laneLevels, type Op, padLayers } from "../studio/arrangement";
import { audibleCtxTime } from "../clock/scheduler";
import type { StemName } from "../stems";
import type { TakeOp } from "../studio/takeWire";
import { clockMoved } from "../clock/deckClock";
import { msAtTick, type SongClockState, ticksPerBar } from "../clock/songClock";
import { MicInput, type MicRoute } from "./MicInput";
import { Recorder, type RecordSource, type Take } from "./Recorder";
import { SCRATCH_WORKLET_SRC } from "./scratchWorklet";
import { STRETCH_WORKLET_SRC } from "./stretchWorklet";
import { REVERB_WORKLET_SRC } from "./reverbWorklet";
import { CRUSH_WORKLET_SRC } from "./crushWorklet";
import { MOD_DELAY_WORKLET_SRC } from "./modDelayWorklet";
import { COMP_WORKLET_SRC } from "./compWorklet";
import { TAPE_WORKLET_SRC } from "./tapeWorklet";
import { CompFx, makeMasterLimiter, makeDeckLimiter } from "./CompFx";
import { headroomGain } from "./masterHeadroom";
import { RING_REC_WORKLET_SRC, RING_SECONDS } from "./ringRecorderWorklet";
import { bufferToWav } from "./encodeWav";
import { nextReserve, primedFloor, reserveCfg, ZERO_RESERVE, POLL_MS, type ReserveState } from "./wirelessGuard";
import { watchProcessor } from "./workletWatch";
import { ModuleLoader } from "./workletLoad";
import { isRoleEcho, SYNC_ECHO_TEMPO_EPS, type AutoRoleCause } from "../room/syncRoles";

type DeckId = "A" | "B";

/** Where a deck's compressor takes its DETECTOR signal from.
 *  "off"  — its own audio: an ordinary compressor. The default, and what every shipped preset
 *           already was (scExt: 0), so naming it costs no existing user a change in sound.
 *  "deck" — the other deck: classic cross-deck ducking.
 *  "mic"  — the live mic: the music compresses when you talk. Distinct from MicInput's talkover
 *           duck, which is a flat gain pull on the whole music bus; this runs through the
 *           compressor's own detector, so the sidechain HP/LP, ratio, attack and release shape it. */
export type SidechainSource = "off" | "deck" | "mic" | "sampler";

/** `scSrc`'s numeric param value -> the source it names. Index IS the param value, so this array
 *  is the single definition of that mapping — the panel and the engine read the same one rather
 *  than each hard-coding 0/1/2 and drifting apart. */
export const SC_SOURCES: readonly SidechainSource[] = ["off", "deck", "mic", "sampler"];

/** `scSrc` -> source, total over any number. A param arrives from presets, saved profiles, room
 *  sync and MIDI, so it is not guaranteed to be one of 0/1/2 — an old profile predating this
 *  control has no scSrc at all, and MIDI hands over whatever the controller sent. Everything
 *  unrecognised resolves to "off", which is both the safe answer and the pre-existing behaviour. */
export function sidechainSourceFor(paramValue: number): SidechainSource {
  return SC_SOURCES[Math.round(paramValue)] ?? "off";
}
const other = (id: DeckId): DeckId => (id === "A" ? "B" : "A");

/** Live SYNC phase-lock telemetry for the Debug panel. */
export interface SyncDiag {
  active: boolean; // sync engaged + actively correcting (both decks playing, not jogging/looping)
  slave: DeckId | null;
  masterBpm: number | null;
  slaveBpm: number | null;
  fold: number | null; // grid-beat-frequency ratio slave/master — ~1 locked, ~2/~0.5 = density chase
  errBeats: number | null; // live phase error in [−0.5, 0.5) beats
  trim: number | null; // applied (clamped) rate trim, fraction
  feedFwd: number | null; // rubato feed-forward: master local-tempo dev − slave's, fraction (0 = steady)
  saturated: boolean; // the request exceeded the clamp — the loop can't follow (extreme rubato)
}

// Master audio graph:
//
//   Deck A.output --> xfadeA --\
//                                >--> master --> destination
//   Deck B.output --> xfadeB --/
//
// The crossfader uses an equal-power curve so the perceived loudness stays
// roughly constant across the sweep (no dip in the middle).

/**
 * PRINT a sound's effects into its audio (studio/source.ts FxPrint): an OFFLINE render of the same
 * device classes the deck runs, set to the printed settings, with a tail long enough for an echo or
 * a reverb to ring out. The worklet-backed devices get their modules registered on the offline
 * context first (a device built without its worklet would pass the audio through untouched).
 */
const PRINT_WORKLETS: [string, string][] = [
  ["reverb", REVERB_WORKLET_SRC],
  ["crush", CRUSH_WORKLET_SRC],
  ["moddelay", MOD_DELAY_WORKLET_SRC],
  ["comp", COMP_WORKLET_SRC],
  ["tape", TAPE_WORKLET_SRC],
];
const RINGS = new Set(["delay", "reverb", "mod"]);
export async function printFx(channels: Float32Array[], sampleRate: number, fx: FxPrint): Promise<{ channels: Float32Array[]; sampleRate: number }> {
  const n = channels[0]?.length ?? 0;
  if (!n || !fx.chain.length) return { channels, sampleRate };
  const tail = fx.chain.some((d) => RINGS.has(d.kind)) ? 2.5 : 0.02;
  const oc = new OfflineAudioContext(2, n + Math.round(tail * sampleRate), sampleRate);
  await registerPrintWorklets(oc);
  const buf = oc.createBuffer(2, n, sampleRate);
  buf.copyToChannel(channels[0] as Float32Array<ArrayBuffer>, 0);
  buf.copyToChannel((channels[1] ?? channels[0]) as Float32Array<ArrayBuffer>, 1);
  const src = oc.createBufferSource();
  src.buffer = buf;
  const chain = buildPrintChain(oc, fx);
  src.connect(chain.input);
  chain.output.connect(oc.destination);
  src.start(0);
  const out = await oc.startRendering();
  return { channels: [out.getChannelData(0).slice(), out.getChannelData(1).slice()], sampleRate };
}
/** Register the effects' worklet modules on an offline context (a device built without its module
 *  runs degraded — a pass-through). */
export async function registerPrintWorklets(oc: BaseAudioContext): Promise<void> {
  for (const [, src] of PRINT_WORKLETS) {
    const url = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
    try {
      await oc.audioWorklet.addModule(url);
    } catch {
      /* that device will run degraded (a pass-through) */
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
/** The printed devices, wired in order, on `oc`: in → … → out. */
export function buildPrintChain(oc: BaseAudioContext, fx: FxPrint): { input: AudioNode; output: AudioNode } {
  const ctx = oc as unknown as AudioContext;
  const input = oc.createGain();
  let node: AudioNode = input;
  for (const d of fx.chain) {
    const dev = makePrintDevice(d.kind, ctx);
    if (!dev) continue;
    dev.setBypass(false, true);
    for (const [k, v] of Object.entries(d.params)) dev.setParam(k, v);
    node.connect(dev.input);
    node = dev.output;
  }
  return { input, output: node };
}
function makePrintDevice(kind: string, ctx: AudioContext): FxDevice | null {
  switch (kind) {
    case "eq":
      return new Eq3(ctx);
    case "delay":
      return new DelayFx(ctx);
    case "reverb":
      return new ReverbFx(ctx);
    case "saturator":
      return new SaturatorFx(ctx);
    case "crush":
      return new CrushFx(ctx);
    case "mod":
      return new ModFx(ctx);
    case "gate":
      return new GateFx(ctx);
    case "comp":
      return new CompFx(ctx);
    case "noise":
      return new NoiseFx(ctx);
    default:
      return null;
  }
}

/** Kit pads sound on sampler voices from here up (4 per pad, one per layer) — clear of the 24 pads. */
const KIT_VOICE0 = 1000;

const CUE_OVERLAP_MS = 400; // both headphone streams open, so the new one is really new (freshenCue)
const CUE_REST_MS = 7000; // least time between two of them: longer than Chrome keeps a stopped stream

export class AudioEngine {
  readonly ctx: AudioContext;
  readonly deckA: Deck;
  readonly deckB: Deck;
  // Sampler strip: pads route by position — A-region pads into deck A's channel input
  // (EQ/filter/fader/crossfader apply), global pads to master (cut through), B-region
  // pads into deck B's channel. Built after the decks so their channel inputs exist.
  readonly sampler: Sampler;
  /**
   * Held-pad NOTE REPEAT, timed on each pad's OWN deck grid (ruling 3efa87e3). Engine-owned so the
   * clocks it runs on are pushed from the engine's sync tick, never pulled from a mounted component
   * (§3.0, the cd162078 lesson). Time base = audio-context ms (see Deck.padClock). It knows pads only
   * by number: `padVoice` — set by the sampler hook, which owns buffers and regions — makes the sound.
   */
  readonly pads: PadPerformer;
  /**
   * "Loop the performance": per-deck take loopers (studio/takeLooper.ts). REC lays an N-bar loop on
   * the deck's next bar line; pad hits (hand-played via strike(), and note-repeat hits automatically)
   * are recorded with Timing Correct and play back on that deck's grid. Local to this device for now.
   */
  readonly takes: Record<"A" | "B", TakeLooper>;
  /** Fired when a looper's visible state changes (phase, wrap, clear) — the UI re-renders on it. */
  onTakeChange: (() => void) | null = null;
  /** A local take action produced a wire op (studio/takeWire.ts). App sends it to the room. */
  onTakeOp: ((deck: "A" | "B", op: TakeOp) => void) | null = null;

  // ── STUDIO: the song (studio/studio.ts) ──────────────────────────────────────────────────────────
  /** The song: lanes of blocks on a shared timeline + its transport, one CRDT, played from bakes. */
  readonly studio: Studio;
  /** Bakes a block's region into a persistent store, from wherever this board can get the track. */
  readonly baker: Baker;
  private readonly acquirer: SourceAcquirer;
  /** ★ CLIPS IN MEMORY (studio/source.ts CLIP_PREFIX): a recording or an imported file, decoded, by its
   *  `clip:` id. The acquirer reads them like a cached track, so a pad plays its clip at once and a
   *  `clip:local-…` (not uploaded) still plays on the device that made it. */
  readonly clipBuffers = new Map<string, AudioBuffer>();
  /** Where a track's bytes come from when no deck holds it: this device's saved copy, else the
   *  network. App injects it (the engine stays free of storage and network code). */
  trackSource: { stored: (vid: string) => Promise<ArrayBuffer | null>; download: (vid: string) => Promise<ArrayBuffer | null>; stem?: (vid: string, name: StemName) => Promise<StemPcm | null> } | null = null;
  /** Room clock: server ms − performance.now() ms, or null solo / before the clock has synced.
   *  App sets it from the room client. Solo, the song's time base is performance.now(). */
  serverOffset: (() => number | null) | null = null;
  /** Which deck holds `videoId` right now (App knows the loaded tracks) — what a bake extracts from. */
  deckForVideo: ((videoId: string) => "A" | "B" | null) | null = null;
  /** What a pad sounds like right now (useSampler knows the pads) — captured into recorded pad clips. */
  padSource: ((pad: number) => KitPad | null) | null = null;
  /** The SOUNDS SHELF (studio/shelf.ts): what the song can be made from right now — each loaded deck's
   *  loop / bars at its playhead, and every cut region pad. Set by the sampler (it knows the loads). */
  shelf: (() => ShelfItem[]) | null = null;
  /** The title of the track on a deck (the app's deck metadata) — how the shelf and new tracks name it. */
  deckTitle: ((id: "A" | "B") => string | null) | null = null;
  /** CHOP a deck (studio/shelf.ts chopPlan): its loop / the bar it is in, with the stems that are on,
   *  cut at its hits into a pad clip — or null (nothing loaded, no audio here, silence). Set by the
   *  sampler (it knows the loads). */
  chop: ((id: "A" | "B") => Promise<(ClipSpec & { srcBpm: number; title: string }) | null>) | null = null;
  /** Toggle (or with `solo`, solo) a deck's stem AS THE DECK'S OWN BUTTON DOES — the intent reaches the
   *  room. Set by the app (it owns the room's emit); the song panel's shelf uses it. */
  stemToggle: ((id: "A" | "B", stem: "drums" | "bass" | "vocals" | "other", solo: boolean) => void) | null = null;
  /** Local song edits → the room (App emits them as a board intent). */
  onStudioOps: ((ops: Op[]) => void) | null = null;
  /** The song changed (local or remote) — the UI re-renders. */
  onStudioChange: (() => void) | null = null;
  /** More listeners to the song changing (the sampler hook follows the KIT through this). */
  readonly studioListeners = new Set<() => void>();
  /** The song's output bus (into the master) — public as a TAP point, like sampler.taps. */
  readonly studioBus: GainNode;
  private readonly bakeKeys = new Map<string, string | Promise<string>>();
  /** Warped bakes (studio/warp.ts), by `${bakeKey}|${speed}`: a buffer, or a job's state. LRU, capped. */
  private readonly warps = new Map<string, AudioBuffer | "pending" | "failed">();
  private readonly warpJobs = new Map<string, Promise<AudioBuffer | null>>();
  private readonly warpLags = new Map<string, Promise<number>>();
  private warpQueue: Promise<unknown> = Promise.resolve();
  private warpUrl: string | null = null;
  /** How far ahead each track's automation is planned on its strip (ctx time). */
  private readonly autoUntil = new Map<string, number>();
  /** How many warps were RENDERED (not loaded from the store) — for the acceptance harness. */
  private warpRenders = 0;
  /** Each song track's mixer strip: level → pan → studioBus. */
  private readonly laneStrips = new Map<string, { gain: GainNode; pan: StereoPannerNode; out: LaneOut }>();
  /** Sound `pad` at ctx time `when` (0 = now). Null until the sampler hook binds it. */
  padVoice: ((pad: number, when: number, who: number) => (() => void) | void) | null = null;
  private padClockA: SongClockState | null = null;
  private padClockB: SongClockState | null = null;

  private readonly xfadeA: GainNode;
  private readonly xfadeB: GainNode;
  private readonly musicBus: GainNode; // decks + region samples sum here → master; the mic auto-duck modulates its gain
  private readonly master: GainNode;
  private readonly headroom: GainNode;
  private readonly masterOut: GainNode; // post-limiter: what leaves the app, and what a capture records
  // ★ THE MASTER'S OWN METER TAP. Post master-volume, PRE-limiter: what you asked for, before the
  // ceiling takes any of it back — `masterGr` says how much it took, and the two together are the
  // whole story of the output. Its own analyser, so a master meter never has to reach into a deck's
  // (theirs are per-deck, post-fader, and pre-crossfade).
  private readonly masterMeter: AnalyserNode;
  private readonly masterMeterBuf: Float32Array<ArrayBuffer>;
  // Live mic (talkover + sampling source) and the capture recorder (any node → AudioBuffer).
  readonly mic: MicInput;
  readonly recorder: Recorder;
  // Master ring buffer (the retroactive "grab what just happened" capture). Built lazily in
  // ensureWorklets; a silent keep-alive output holds it in the pull graph so it always buffers.
  private ringNode: AudioWorkletNode | null = null;
  private ringKeep: GainNode | null = null;
  private ringPending: ((take: Take | null) => void) | null = null;
  private readonly limiter: DynamicsCompressorNode;
  // Headphone-cue (PFL) bus: both decks' pre-fader cueSend taps mix into cueMaster,
  // which — when a separate cue device is chosen — bridges through a MediaStream into a
  // hidden <audio> element pinned to that device via setSinkId (the only way to drive a
  // SECOND physical output from one AudioContext). Built lazily; dangling = silent.
  private readonly cueMaster: GainNode; // the PFL program (cue sends + mic monitor)
  // Headphone blend: cueMaster (PFL) and a tap of the master mix crossfade into cueOut by
  // the CUE↔MST knob (constant-power); cueOut.gain is the headphone master LEVEL. cueOut is
  // what bridges to the second device, so the blend + level are heard only on the cue device.
  private readonly cuePflGain: GainNode; // PFL side of the cue/master blend (1 at full CUE)
  private readonly cueMasterSend: GainNode; // master side of the blend (1 at full MST, 0 default)
  private readonly cueOut: GainNode; // headphone master level → the cue-device bridge
  private cueStreamDest: MediaStreamAudioDestinationNode | null = null;
  private cueEl: HTMLAudioElement | null = null;
  private cueJack: { pair: GainNode; merge: ChannelMergerNode } | null = null; // channels 3-4 (cueJack.ts)
  private cuePlan: CuePlan = { kind: "none" }; // where the headphones go now
  private cueMix = 0; // CUE↔MST as set, 0 = all cue
  private cueLevel = 1; // headphone level as set
  private cueFreshAt = -Infinity; // when the headphone stream was last opened anew (freshenCue)
  private cueFreshTimer: ReturnType<typeof setTimeout> | null = null;
  private cueTurn = 0; // the newest routeCue call wins
  private mainSinkId = ""; // the main output in force ("" = system default)
  private sinkSettled: Promise<unknown> = Promise.resolve();
  // Desired WSOLA engine config; re-applied whenever the stretch nodes (re)attach.
  private stretchCfg: StretchEngineConfig = { frame: 1024, search: 200, stride: 2 };
  // TEMP iPhone diagnostics: surface worklet-module load failures (console is
  // invisible on an iPhone) so the on-screen overlay can show WHY playback is dead.
  workletError = "";

  // iOS BACKGROUND-AUDIO bridge. iOS suspends a raw AudioContext the moment Safari is
  // backgrounded / the phone locks / audio is handed to BT/CarPlay — there's no API to
  // keep a Web Audio graph alive. The ONLY way through: route the mix into a
  // MediaStream feeding a PLAYING <audio> element; iOS keeps a media element alive in
  // the background (like a music app), which keeps the context rendering. Fail-safe:
  // any failure reverts to the plain destination so audio is never lost.
  private streamDest: MediaStreamAudioDestinationNode | null = null;
  private keepAlive: HTMLAudioElement | null = null;
  private bgAudioOn = false;

  constructor() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    // CarPlay/BT skip diagnostic: log every state transition into the flight-recorder ring (see
    // debug/trace.ts) — cheap, always-on, and it's exactly what a one-click bug report dumps. Lets a
    // periodic-skip report be read back as a timeline instead of a single live glance, since nobody
    // can safely stare at a phone screen while it's happening in a car.
    let lastCtxState = this.ctx.state;
    this.ctx.addEventListener("statechange", () => {
      event("ctx-state", { from: lastCtxState, to: this.ctx.state });
      lastCtxState = this.ctx.state;
    });

    // master -> brick-wall-ish limiter -> destination. Two decks at full level
    // plus EQ boost can exceed 0 dBFS; the limiter catches the peaks so the mix
    // never hard-clips into crackle.
    this.master = this.ctx.createGain();
    this.limiter = this.ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.25;
    // ★ HEADROOM SITS BETWEEN THE MASTER AND THE CEILING, at unity until someone asks otherwise.
    // Measured (fxlab --master-duck, 489901b3): a mix summing over the limiter's ceiling lets one
    // deck's kick pull the OTHER deck down 1.88 dB for 130 ms — the "punches from the other deck"
    // report — and 3 dB of trim here removes it. Everything downstream (both limiters) takes its
    // input from this node, so there is exactly one place the drive is decided.
    this.headroom = this.ctx.createGain();
    // ★ ONE STABLE NODE AFTER THE CEILING — `masterOut` — and everything that CAPTURES the mix taps
    // it. The limiter itself is swapped at runtime (the native one here, replaced by the worklet
    // brickwall once the modules land), so it cannot be a tap point; this node survives the swap.
    // Capture used to tap `master`, i.e. BEFORE the limiter: a two-deck mix peaking over 0 dBFS
    // (measured at 1.348 with no limiter in the path — fxlab --master-duck) was written into a take
    // by an encoder that CLAMPS to ±1 (encodeWav.ts:38), so what the DJ heard was a controlled
    // ceiling and what they got back was hard clipping. The ring recorder's own comment already
    // called its tap "the as-heard mix" while sitting pre-limiter; as-heard is HERE.
    this.masterOut = this.ctx.createGain();
    this.master.connect(this.headroom);
    this.headroom.connect(this.limiter);
    this.limiter.connect(this.masterOut);
    this.masterOut.connect(this.ctx.destination);
    this.masterMeter = this.ctx.createAnalyser();
    this.masterMeter.fftSize = 1024;
    this.masterMeter.smoothingTimeConstant = 0; // the UI owns its ballistics, as every other meter here does
    this.masterMeterBuf = new Float32Array(this.masterMeter.fftSize);
    this.master.connect(this.masterMeter);

    this.xfadeA = this.ctx.createGain();
    this.xfadeB = this.ctx.createGain();
    // Decks + region samples sum into the music bus → master. The bus gain rests at 1; the mic's
    // sidechain dips it for talkover ducking. Global pads connect to master directly (un-ducked).
    this.musicBus = this.ctx.createGain();
    this.musicBus.connect(this.master);
    this.xfadeA.connect(this.musicBus);
    this.xfadeB.connect(this.musicBus);

    this.deckA = new Deck(this.ctx);
    this.deckB = new Deck(this.ctx);
    this.deckA.output.connect(this.xfadeA);
    this.deckB.output.connect(this.xfadeB);
    // Sampler routes: region pads inject at each deck's channel INJECT node (→ the master chain →
    // fader → crossfader); global pads at master (pre-limiter, post-crossfade).
    this.sampler = new Sampler(this.ctx, { A: this.deckA.rack.inject, master: this.master, B: this.deckB.rack.inject }, (d, chain) =>
      this.deck(d).rack.chainInput(chain),
    );
    this.pads = new PadPerformer({
      nowServerMs: () => this.ctx.currentTime * 1000,
      toCtxTime: (ms) => ms / 1000,
      playPad: (pad, when, deck, record, who) => {
        // A note-repeat hit is part of the performance: a recording take on that deck keeps it, at
        // the moment it SOUNDS (`when`), so its own occurrence is not replayed on top of it. It is
        // recorded when PLANNED, so if the voice is withdrawn (pad released before it sounds) the
        // recording is withdrawn with it: a take keeps only hits that were heard.
        const take = this.takes[deck];
        const id = record ? take.strike(pad, 100, when > 0 ? when * 1000 : this.ctx.currentTime * 1000) : null;
        const stop = this.padVoice?.(pad, when, who);
        if (!id) return stop;
        return () => {
          stop?.();
          take.retract(id);
        };
      },
    });
    // One take looper per deck, on that deck's own grid (same time base and same push as `pads`).
    const author = Math.random().toString(36).slice(2, 10); // this engine's id prefix for recorded events
    const looper = (deck: "A" | "B") =>
      new TakeLooper({
        nowMs: () => this.ctx.currentTime * 1000,
        toCtxTime: (ms) => ms / 1000,
        playPad: (pad, when) => this.padVoice?.(pad, when, PRESSER_TAKE),
        author,
        onChange: () => this.onTakeChange?.(),
        onOp: (op) => this.onTakeOp?.(deck, op), // a LOCAL action → the room (App emits it as a board intent)
      });
    this.takes = { A: looper("A"), B: looper("B") };

    // The song plays into its own bus on the master, alongside the decks.
    this.studioBus = this.ctx.createGain();
    this.studioBus.connect(this.master);
    // A block's source comes from a deck holding its track, else the decoded-track cache, else this
    // device's stored copy, else a download (studio/acquire.ts) — so a block keeps sounding after its
    // deck moves on, and a late joiner who never had the track still hears it.
    this.acquirer = new SourceAcquirer({
      deckFor: (vid) => this.deckForVideo?.(vid) ?? null,
      deckRegion: (id, start, end, stems) => this.deck(id).regionPcm(start, end, stems as StemName[] | undefined),
      cached: (vid) => this.clipBuffers.get(vid) ?? getCachedTrack(vid)?.buffer ?? null,
      stored: (vid) => this.keepClip(vid, this.trackSource?.stored(vid) ?? Promise.resolve(null)),
      download: (vid) => this.keepClip(vid, this.trackSource?.download(vid) ?? Promise.resolve(null)),
      stem: (vid, name) => this.trackSource?.stem?.(vid, name as StemName) ?? Promise.resolve(null),
      toBuffer: (channels, sampleRate) => {
        const b = this.ctx.createBuffer(channels.length, Math.max(1, channels[0]?.length ?? 1), sampleRate);
        channels.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
        return b;
      },
      stemHold: isPhone() ? 1 : 4,
      decode: (bytes) => decodeAudio(this.ctx, bytes),
    });
    this.baker = new Baker(idbBakeKv, {
      acquire: (vid, mix) => this.acquirer.acquire(vid, mix),
      regionPcm: (vid, start, end, stems) => this.acquirer.regionPcm(vid, start, end, stems),
      release: (vid) => this.acquirer.release(vid),
      toBuffer: (channels, sampleRate) => {
        const b = this.ctx.createBuffer(channels.length, channels[0]?.length ?? 1, sampleRate);
        channels.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
        return b;
      },
      print: (channels, sampleRate, fx) => printFx(channels, sampleRate, fx),
      // A pad out of memory is a pad that is silent, so a desk holds a whole kit; a phone keeps the old cap.
    }, { memoryBudgetBytes: (isPhone() ? 64 : 256) * 1024 * 1024 });
    const serverNow = () => performance.now() + (this.serverOffset?.() ?? 0);
    this.studio = new Studio({
      nowServerMs: serverNow,
      // Stamps must survive a reload: server time in a room, the wall clock solo.
      stampMs: () => (this.serverOffset?.() != null ? serverNow() : Date.now()),
      toCtxTime: audibleCtxTime(this.ctx, (ms) => ms - (this.serverOffset?.() ?? 0)),
      // The server time that maps to the context's PRESENT (+10 ms): the earliest a voice can still
      // start on time. Through the output timestamp, so it accounts for the output latency.
      earliestServerMs: () => {
        const ts = this.ctx.getOutputTimestamp();
        const off = this.serverOffset?.() ?? 0;
        if (!ts.contextTime || !ts.performanceTime) return performance.now() + off;
        return ts.performanceTime + (this.ctx.currentTime + 0.01 - ts.contextTime) * 1000 + off;
      },
      playBuffer: (buf, at, offsetSec, durSec, rate, gain, lane, shape) => {
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = rate;
        // Warp markers, unbaked: the rate steps at each marker, on the audio clock.
        if (shape?.steps) for (const [s, r] of shape.steps) src.playbackRate.setValueAtTime(r, Math.max(at, this.ctx.currentTime) + s);
        const g = this.ctx.createGain(); // level + the edge fades of the slice
        const cut = this.ctx.createGain(); // a CUT's fade: its own node, so nothing has to be cancelled
        src.connect(g).connect(cut).connect(this.laneStrip(lane));
        const t0 = Math.max(at, this.ctx.currentTime);
        const len = shape?.lenSec ?? durSec / rate;
        const F = Math.min(FADE_SEC, len / 2);
        // Fade only where the waveform is CUT (studio.ts edgeFades): never soften a real transient.
        const f = edgeFades(offsetSec, durSec, buf.duration);
        if (f.in) {
          g.gain.setValueAtTime(0, t0);
          g.gain.linearRampToValueAtTime(gain, t0 + F);
        } else g.gain.setValueAtTime(gain, t0);
        if (f.out) {
          g.gain.setValueAtTime(gain, t0 + len - F);
          g.gain.linearRampToValueAtTime(0, t0 + len);
        }
        src.start(t0, offsetSec, durSec);
        src.onended = () => (src.disconnect(), cut.disconnect());
        // Stop now, or AT a ctx time (a launch line, a clip placed over it cuts a sounding voice exactly
        // where its clip now ends) — either way through a 4 ms fade, so a cut never clicks. A later call
        // may only move the cut EARLIER.
        let cutEnd = Infinity;
        return (atCtx?: number) => {
          const now = this.ctx.currentTime;
          const end = Math.max(atCtx ?? now + FADE_SEC, now + 0.001);
          if (end >= cutEnd) return;
          if (end <= t0 + 0.0005) {
            // Not started yet: withdraw it outright.
            try {
              src.stop();
            } catch {
              /* already ended */
            }
            src.disconnect();
            cut.disconnect();
            return;
          }
          cutEnd = end;
          const from = Math.max(now, end - FADE_SEC);
          cut.gain.cancelScheduledValues(0);
          cut.gain.setValueAtTime(1, from);
          cut.gain.linearRampToValueAtTime(0, end);
          try {
            src.stop(end);
          } catch {
            /* already ended */
          }
        };
      },
      voiceOf: (source) => {
        const k = this.bakeKeys.get(JSON.stringify(source));
        return typeof k === "string" ? this.baker.voice(k) : null;
      },
      warpedOf: (source, srcBpm, bpm, markers) => this.warpedOf(source, srcBpm, bpm, markers),
      author,
      onOps: (ops) => this.onStudioOps?.(ops),
      padSource: (pad) => this.padSource?.(pad) ?? null,
      onChange: () => {
        this.warmStudio();
        this.mixLanes();
        this.onStudioChange?.();
        for (const f of this.studioListeners) f();
      },
    });
    // Cue bus: both decks' pre-fader sends mix into cueMaster (unity). Its downstream
    // (a second device, or the controller's jack) is built on demand in routeCue — until then this is
    // a dangling sub-mix with no output, so it costs nothing and makes no sound.
    this.cueMaster = this.ctx.createGain();
    this.deckA.cueSend.connect(this.cueMaster);
    this.deckB.cueSend.connect(this.cueMaster);
    this.deckA.onCueStart = () => this.cueStarting(this.deckB.cueLevel > 0 || this.mic.monitoring);
    this.deckB.onCueStart = () => this.cueStarting(this.deckA.cueLevel > 0 || this.mic.monitoring);
    // Live mic: talkover into master with a sidechain that ducks the music bus; its tap doubles
    // as a record source. Recorder captures any node into an AudioBuffer for the sampler.
    // Mic routes to the PA (master, with auto-duck) or INTO a deck's channel input (the deck's FX
    // rack/EQ/fader then process the voice — no separate mic rack needed).
    // micIn, NOT inject: inject is shared with the scratch voice and the sampler, so a MIC chain fed
    // from it would process those too. See FxRack.micIn.
    this.mic = new MicInput(this.ctx, { master: this.master, A: this.deckA.rack.micIn, B: this.deckB.rack.micIn }, this.musicBus.gain);
    this.mic.monitorOut.connect(this.cueMaster); // PFL — hear the mic in the headphone/cue device
    // Cue/master headphone blend. cueMaster (PFL) → cuePflGain, master → cueMasterSend, both
    // sum into cueOut (the headphone master level). cueOut is what routeCue sends to the
    // headphones. Defaults: full CUE (pfl=1, master=0), level unity. The master tap is
    // permanent but silent until the MIX knob opens it — no master leaks to the cue at full CUE.
    this.cuePflGain = this.ctx.createGain();
    this.cueMasterSend = this.ctx.createGain();
    this.cueMasterSend.gain.value = 0;
    this.cueOut = this.ctx.createGain();
    this.cueMaster.connect(this.cuePflGain).connect(this.cueOut);
    this.master.connect(this.cueMasterSend).connect(this.cueOut);
    this.recorder = new Recorder(this.ctx);
    // Sync follow/release: any tempo change routes through the state machine.
    this.deckA.onTempoChange = () => this.onDeckTempo("A");
    this.deckB.onTempoChange = () => this.onDeckTempo("B");
    this.deckA.startAlign = (pos) => this.syncedStart("A", pos);
    this.deckB.startAlign = (pos) => this.syncedStart("B", pos);
    // Quantize lines a deck up with the OTHER deck while that one is playing (quantize.ts).
    for (const id of ["A", "B"] as const) {
      this.deck(id).quantizeRef = () => {
        const o = this.deck(other(id));
        return o.playing && o.beatgrid && !o.jogging ? { grid: o.beatgrid, pos: o.position(), rate: o.rate } : null;
      };
    }
    // Key-lock follow/release: any pitch change routes through the KEY machine.
    this.deckA.onPitchChange = () => this.onDeckPitch("A");
    this.deckB.onPitchChange = () => this.onDeckPitch("B");
    // Continuous beat-sync phase-lock: tempo-match keeps the average tempo equal but the
    // beat phase still slides (rounded best-fit BPM + wavering dynamic grids), so poll the
    // slave→master phase error and ride a tiny rate trim to hold it. No-ops whenever
    // nothing is synced, so it's effectively free when unused.
    if (typeof setInterval !== "undefined") {
      this.syncCorrectTimer = setInterval(() => {
        this.phaseCorrect();
        // ★ cd162078: push tempo/bar grid to each deck's synced FX from the ENGINE's tick, so Gate,
        // Noise and Mod follow a tempo change, seek or new bar with their panels closed. Pushes only
        // on change. The viz components are readers now.
        this.deckA.pushTempoGrid();
        this.deckB.pushTempoGrid();
        this.pushPadClocks();
        this.rideAutomation(); // the song's tracks follow their volume automation (pushed, §3.0)
      }, AudioEngine.SYNC_TICK_MS);
    }

    this.setCrossfade(0);
    // Provision each deck's permanent pad-FX bank only AFTER the worklets are attached — the
    // reverb/crush/mod devices build AudioWorkletNodes in their constructors, so provisioning
    // before addModule() would degrade them to the native fallback for good. ensurePadFx is
    // idempotent, so a later re-run of ensureWorklets (iOS re-attach) needs no re-provision.
    // ★ A DEGRADE ANYWHERE SCHEDULES A REPAIR, not just one at boot. Either deck says so the moment
    // it builds a device that lost the worklet race, and we wait for the (now truthful) worklet
    // promise before rebuilding. Coalesced: one pass per pending flag, so a rack arriving from the
    // wire with six degraded devices costs one repair, not six.
    this.deckA.onDegradedFx = () => this.scheduleFxRepair();
    this.deckB.onDegradedFx = () => this.scheduleFxRepair();
    void this.ensureWorklets().then(() => {
      this.deckA.ensurePadFx();
      this.deckB.ensurePadFx();
      // …and repair anything built BEFORE the modules landed — a rack restored from a snapshot at
      // boot races this, and a device that lost that race is a silent pass-through for good.
      //
      // ★ AND SAY SO IN THE RING. The degrade warns loudly ("comp worklet unavailable, degrading
      // to a pass-through") and the REPAIR said nothing at all, so the flight recorder showed a
      // scary line and no resolution — you could not tell a compressor that came back from one
      // that is still passing audio through untouched. Surfaced the moment the Debug tab started
      // showing the ring: the first thing it printed was two of those warnings and no answer.
      this.repairDegradedFx("boot");
      this.installMasterLimiter();
      this.watchRacks();
      this.patchSidechains();
    });
  }

  private fxRepairPending = false;
  /** Rebuild any pass-through devices once the worklets are genuinely ready, and SAY what happened.
   *  Safe to call from any path that can build a device early — boot, a room intent, a later add. */
  private scheduleFxRepair(): void {
    if (this.fxRepairPending) return; // coalesce: one pass covers every degrade queued behind it
    this.fxRepairPending = true;
    void this.ensureWorklets()
      .then(() => this.repairDegradedFx("late"))
      // A worklet load that FAILS must not become an unhandled rejection — the devices stay
      // degraded (already reported by repairDegradedFx's remaining-warning on the next attempt)
      // and the pending flag clears, so a later degrade can try again.
      .catch((e) => console.warn("[htl] late fx repair could not run (worklets unavailable):", e))
      .finally(() => {
        this.fxRepairPending = false;
      });
  }

  /** The repair + its report, one place, so boot and the wire cannot describe the same event
   *  differently. `when` only labels the log line. */
  private repairDegradedFx(when: "boot" | "late"): void {
    const repaired = this.deckA.rebuildDegradedFx() + this.deckB.rebuildDegradedFx();
    if (repaired) event("fx-repaired", { n: repaired, when });
    const stillDegraded = [...this.deckA.degradedFx(), ...this.deckB.degradedFx()];
    if (repaired) console.info(`[htl] fx repaired after the worklet race (${when}): ${repaired} device(s) rebuilt`);
    if (stillDegraded.length) {
      console.warn(
        `[htl] fx STILL degraded after the ${when} repair (these carry audio untouched — a pass-through, not an error):`,
        stillDegraded.map((d) => `${d.chain}/${d.kind}`).join(", "),
      );
      event("fx-degraded-remaining", { n: stillDegraded.length, when });
    }
  }

  // ★ THE REAL MASTER BRICKWALL. What was here before was a DynamicsCompressorNode at ratio 20 with
  // a 3 ms attack and NO lookahead — which is not a limiter. A peak shorter than its attack sails
  // straight through, and 20:1 is a slope, not a wall (20 dB over threshold still leaves you 1 dB
  // over). With the EQ now reaching +12 and the saturator driving +20, that gap is where the crackle
  // lives. The comp worklet in LIMIT mode DELAYS the audio and looks ahead, so the gain is already
  // down before the peak lands, and it hard-clamps anything that still slips past. The ceiling is a
  // guarantee now — which is precisely what lets every other device be aggressive.
  private masterLimiter: CompFx | null = null;
  private installMasterLimiter() {
    if (this.masterLimiter) return;
    try {
      const lim = makeMasterLimiter(this.ctx);
      this.headroom.disconnect(this.limiter); // retire the old soft "brick-wall-ish" compressor
      try {
        this.limiter.disconnect();
      } catch {
        /* wasn't connected */
      }
      this.headroom.connect(lim.input);
      lim.output.connect(this.masterOut); // …still through the one post-ceiling node, so taps survive the swap
      this.masterLimiter = lim;
    } catch (e) {
      console.warn("[htl] master limiter unavailable, keeping the native compressor:", e);
    }
  }
  /** Instantaneous master peak in dBFS (−100 = silence … 0 = full scale). Unsmoothed, so several
   *  readers a frame are free; the meter applies its own attack/decay. */
  masterLevelDb(): number {
    this.masterMeter.getFloatTimeDomainData(this.masterMeterBuf);
    let peak = 0;
    for (let i = 0; i < this.masterMeterBuf.length; i++) {
      const a = Math.abs(this.masterMeterBuf[i]);
      if (a > peak) peak = a;
    }
    return peak > 1e-5 ? 20 * Math.log10(peak) : -100;
  }
  // ★ PER-DECK LIMITING, the structural half of the operator's ruling on the cross-deck punch.
  // deck.output → xfade is one edge per deck, so a limiter drops in without touching the cue tap,
  // the record source or the sampler inject — all of which hang off nodes on either side of it.
  // Built lazily on first enable, so a user who never turns it on pays for no extra worklets.
  private deckLimiters: { A: CompFx | null; B: CompFx | null } = { A: null, B: null };
  private perDeckLimiterOn = false;
  /** OFF BY DEFAULT and it stays that way until the operator's ears rule. A measurement can show
   *  the punch is gone (fxlab --master-duck's hot row must fall from 1.88 dB to ~0) and cannot show
   *  that two independent limiters sound as good as one bus limiter. Idempotent: re-applying the
   *  same state rewires nothing, because a redundant disconnect/connect would click. */
  setPerDeckLimiter(on: boolean): void {
    if (on === this.perDeckLimiterOn) return;
    for (const id of ["A", "B"] as const) {
      const deck = id === "A" ? this.deckA : this.deckB;
      const xfade = id === "A" ? this.xfadeA : this.xfadeB;
      if (on) {
        let lim = this.deckLimiters[id];
        if (!lim) {
          try {
            lim = makeDeckLimiter(this.ctx);
          } catch (e) {
            console.warn("[htl] per-deck limiter unavailable, leaving the deck direct:", e);
            continue; // one deck failing must not leave the OTHER half-rewired
          }
          this.deckLimiters[id] = lim;
        }
        deck.output.disconnect(xfade);
        deck.output.connect(lim.input);
        lim.output.connect(xfade);
      } else {
        const lim = this.deckLimiters[id];
        if (!lim) continue;
        try {
          deck.output.disconnect(lim.input);
          lim.output.disconnect(xfade);
        } catch {
          /* already apart */
        }
        deck.output.connect(xfade);
      }
    }
    this.perDeckLimiterOn = on;
    event("per-deck-limiter", { on });
  }
  /** Live gain reduction on each deck's own limiter (dB ≥ 0), 0 when it is off. Same reading the
   *  master meter takes, per deck — so "which deck is being limited" is answerable, not inferred. */
  deckGr(id: "A" | "B"): number {
    return (this.perDeckLimiterOn && this.deckLimiters[id]?.gainReduction) || 0;
  }

  /** Live gain reduction on the master, in dB (≥ 0) — for the master meter's GR needle. */
  get masterGr(): number {
    return this.masterLimiter?.gainReduction ?? 0;
  }

  // CROSS-DECK SIDECHAIN. Each deck's compressor gets the OTHER deck patched into its sidechain
  // input, so flipping that comp to EXT makes the incoming track duck the outgoing one — it carves
  // its own hole in the mix instead of two tracks fighting for the same space. The detector reads a
  // PRE-rack tap of the other deck (see Deck.sidechainTap), because patching deck OUTPUTS into each
  // other's comps makes the two racks mutually dependent — a genuine cycle in the audio graph, which
  // Web Audio mutes.
  // Per-deck sidechain SOURCE. Was a permanent A<->B cross-patch with no way to reach it: the
  // audio was always connected and the worklet's `scExt` gate defaulted to 0 on every preset, so
  // the capability existed, was correct, and nothing in the UI ever pointed at it. That is a
  // discoverability failure, not a missing feature — hence a NAMED source rather than another
  // opaque boolean. It also finally makes true the line CompFx has claimed since it was written
  // ("input 1: the OTHER deck, or the mic"): the mic half had never been built.
  // ★ RE-PATCH WHENEVER A RACK CHANGES, not only at boot. patchSidechains used to run exactly
  // twice: once from the constructor, and from the callback it installs on the comp device itself.
  // A rack rebuild can REPLACE that device — the late worklet repair (rebuildDegradedFx) rebuilds a
  // comp that lost the attach race, and a reconcile from a preset or the wire can too — and the
  // fresh instance carries the params across but not the wiring: nothing patched the other deck
  // into its sidechain input, and it had no callback with which to ask. Its sidechain control was
  // then dead for the life of that device, whatever the panel showed. The rack now says when it
  // re-wires, so the patch follows the devices that actually exist.
  private watchRacks() {
    this.deckA.rack.onRebuilt = () => this.patchSidechains();
    this.deckB.rack.onRebuilt = () => this.patchSidechains();
  }

  private patchSidechains() {
    try {
      for (const id of ["A", "B"] as const) {
        const self = id === "A" ? this.deckA : this.deckB;
        const peer = id === "A" ? this.deckB : this.deckA;
        const comp = self.compDevice;
        if (!comp) continue;
        // The DEVICE owns the choice (it is a param, so it rides presets/profiles/room-sync/MIDI
        // for free); the ENGINE owns the wiring, because only it can see the other deck and the
        // mic. Re-running on every change keeps the two in step.
        comp.onSidechainSourceChange = () => this.patchSidechains();
        const src = sidechainSourceFor(comp.getParam("scSrc"));
        // Tear the old routing down FIRST and unconditionally. Switching source without this
        // leaves the previous feed connected, so "mic" would quietly mean "mic AND the other
        // deck" — a detector summing two sources nobody asked to sum.
        try {
          peer.sidechainTap.disconnect(comp.sidechain);
        } catch {
          /* wasn't connected */
        }
        try {
          this.mic.tap.disconnect(comp.sidechain);
        } catch {
          /* wasn't connected */
        }
        const peerPads = this.sampler.taps[id === "A" ? "B" : "A"];
        for (const t of [peerPads, this.sampler.tapAll]) {
          try {
            t.disconnect(comp.sidechain);
          } catch {
            /* wasn't connected */
          }
        }
        // "deck" is everything the other deck plays, its pads included; "sampler" is every pad.
        if (src === "deck") {
          peer.sidechainTap.connect(comp.sidechain);
          peerPads.connect(comp.sidechain);
        } else if (src === "mic") this.mic.tap.connect(comp.sidechain);
        else if (src === "sampler") this.sampler.tapAll.connect(comp.sidechain);
      }
    } catch (e) {
      console.warn("[htl] sidechain patch failed:", e);
    }
  }

  // Modules registered so far — so a re-run never double-registers, but still re-creates any NODE
  // that failed to attach. ★ A module that misses its deadline no longer hangs ensureWorklets() (see
  // workletLoad.ts: one addModule() that never settles used to wedge the shared promise, and with it
  // the unlock gesture's retry). If it lands later, the nodes it gates are attached then.
  private modules = new ModuleLoader(
    async (_name, src) => {
      const url = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
      try {
        await this.ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    event,
    () => {
      void this.ensureWorklets()
        .then(() => {
          this.deckA.ensurePadFx();
          this.deckB.ensurePadFx();
          this.repairDegradedFx("late");
        })
        .catch(() => {});
    },
  );

  /** Fired after every ensureWorklets() pass settles — the unlock gate re-evaluates on it. */
  onWorkletsChanged?: () => void;

  /** The FX devices' worklets (reverb, crush, mod delay, comp, tape) are all registered, so a rack
   *  built now gets real devices, not pass-throughs. Callers that RESTORE a rack (a stored room
   *  snapshot at boot) check this and wait for ensureWorklets() when it is false, instead of
   *  building every device degraded and leaning on the repair (operator console, 2026-11-04: two
   *  "worklet unavailable" warnings per boot, then "fx repaired… 4 device(s) rebuilt"). */
  get fxWorkletsReady(): boolean {
    return this.modules.hasAll(["reverb", "crush", "moddelay", "comp", "tape"]);
  }

  /** Both decks can make sound: each has its playback (stretch) and scratch node attached. False is
   *  the "waveform scrolls, nothing comes out" state — the unlock gate keeps listening for a gesture
   *  until this is true, instead of stopping at the first running context. */
  get playbackReady(): boolean {
    return this.deckA.stretchAttached && this.deckB.stretchAttached && this.deckA.scratchAttached && this.deckB.scratchAttached;
  }

  /** addModule() a worklet source exactly once. Records the failure (surfaced in Settings ▸
   *  Debug) and returns false so the caller skips node creation this round. */
  private addModuleOnce(name: string, src: string): Promise<boolean> {
    return this.modules.load(name, src);
  }

  /** Load + attach the per-deck worklets (scratch resampler, time-stretch playback engine,
   *  FDN reverb tank). IDEMPOTENT + RE-RUNNABLE: iOS Safari intermittently drops a worklet on
   *  the first try at construction (the context is suspended) — the "scrub works, Play silent"
   *  race, because the SCRATCH node attached but the STRETCH (playback) node didn't. So we run
   *  this again from the unlock gesture (context running = the reliable moment): each module is
   *  added once, and only the MISSING nodes are re-created (attachStretchNode reloads the
   *  current track's PCM, so a late attach still plays). `workletError` is recomputed from the
   *  live attach state so the debug overlay reflects reality, not a stale first-run failure. */
  async ensureWorklets(): Promise<void> {
    // ★ SHARE THE IN-FLIGHT PROMISE. This used to be `if (this.ensuring) return;` — a promise that
    // RESOLVED IMMEDIATELY for a concurrent caller while the modules were still loading. A lying
    // promise: awaiting it returned a yes that was false, and the consequence of believing it is
    // exactly a device built before addModule() lands, i.e. a permanent pass-through. Latent while
    // every caller was fire-and-forget; the repair path below now genuinely awaits this, so it had
    // to stop lying first. Cleared in finally, so the iOS re-attach path stays re-runnable.
    if (this.workletsReady) return this.workletsReady;
    this.workletsReady = this.loadWorklets().finally(() => {
      this.workletsReady = null;
      this.onWorkletsChanged?.();
    });
    return this.workletsReady;
  }
  private workletsReady: Promise<void> | null = null;

  private async loadWorklets(): Promise<void> {
    // ★ ALL MODULES START AT ONCE. Each one's wait is capped (workletLoad.ts), and awaited one after
    // another eight caps would add up to forty seconds of "the engine is still loading" on a device
    // where addModule() stalls; started together, a stall costs one deadline for the whole pass.
    const mod = {
      scratch: this.addModuleOnce("scratch", SCRATCH_WORKLET_SRC),
      stretch: this.addModuleOnce("stretch", STRETCH_WORKLET_SRC),
      reverb: this.addModuleOnce("reverb", REVERB_WORKLET_SRC),
      crush: this.addModuleOnce("crush", CRUSH_WORKLET_SRC),
      moddelay: this.addModuleOnce("moddelay", MOD_DELAY_WORKLET_SRC),
      comp: this.addModuleOnce("comp", COMP_WORKLET_SRC),
      tape: this.addModuleOnce("tape", TAPE_WORKLET_SRC),
      ringrec: this.addModuleOnce("ringrec", RING_REC_WORKLET_SRC),
    };
    if (await mod.scratch) {
      try {
        // deckId (shared with the stretch node below) keys the PCM registry both
        // worklets read/write in their common AudioWorkletGlobalScope — see
        // scratchWorklet.ts's header comment.
        if (!this.deckA.scratchAttached) {
          const n = new AudioWorkletNode(this.ctx, "scratch", { outputChannelCount: [2], processorOptions: { deckId: "A" } });
          watchProcessor(n, "scratch", "deck A");
          this.deckA.attachScratchNode(n);
        }
        if (!this.deckB.scratchAttached) {
          const n = new AudioWorkletNode(this.ctx, "scratch", { outputChannelCount: [2], processorOptions: { deckId: "B" } });
          watchProcessor(n, "scratch", "deck B");
          this.deckB.attachScratchNode(n);
        }
      } catch (e) {
        console.warn("[htl] scratch node attach failed (will retry):", e);
      }
    }
    if (await mod.stretch) {
      try {
        if (!this.deckA.stretchAttached) {
          // FIVE outputs: [0] the mix (what has always been here) and [1..4] the per-stem taps
          // for stem-routed FX chains. The taps stay SILENT and cost nothing until a chain asks
          // for them (Deck.setStemTaps → the worklet's taps flag); declaring them at
          // construction is the only way to have them at all, since a node's output count is
          // fixed for its lifetime and the PCM lives inside this node.
          {
            const n = new AudioWorkletNode(this.ctx, "stretch", { numberOfOutputs: 5, outputChannelCount: [2, 2, 2, 2, 2], processorOptions: { deckId: "A" } });
            watchProcessor(n, "stretch", "deck A — this processor holds the deck's PCM");
            this.deckA.attachStretchNode(n);
          }
          this.deckA.configureStretch(this.stretchCfg);
        }
        if (!this.deckB.stretchAttached) {
          {
            const n = new AudioWorkletNode(this.ctx, "stretch", { numberOfOutputs: 5, outputChannelCount: [2, 2, 2, 2, 2], processorOptions: { deckId: "B" } });
            watchProcessor(n, "stretch", "deck B — this processor holds the deck's PCM");
            this.deckB.attachStretchNode(n);
          }
          this.deckB.configureStretch(this.stretchCfg);
        }
      } catch (e) {
        console.warn("[htl] stretch node attach failed (will retry on next gesture):", e);
      }
    }
    await mod.reverb; // ReverbFx creates nodes on demand
    await mod.crush; // CrushFx creates nodes on demand
    await mod.moddelay; // ModFx chorus/flanger
    await mod.comp; // CompFx (deck dynamics + the master brickwall)
    await mod.tape; // SaturatorFx's TAPE style (hysteresis); other styles stay native
    if (!this.ringNode && (await mod.ringrec)) {
      try {
        const size = Math.floor(RING_SECONDS * this.ctx.sampleRate);
        const node = new AudioWorkletNode(this.ctx, "ringrec", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 2, channelCountMode: "explicit", processorOptions: { size } });
        watchProcessor(node, "ringrec");
        this.masterOut.connect(node); // the as-heard mix: post-crossfade AND post-ceiling
        this.ringKeep = this.ctx.createGain();
        this.ringKeep.gain.value = 0; // silent — only keeps the node in the pull graph
        node.connect(this.ringKeep).connect(this.ctx.destination);
        node.port.onmessage = (e: MessageEvent) => this.onRingMessage(e);
        this.ringNode = node;
      } catch (e) {
        console.warn("[htl] ring recorder attach failed:", e);
      }
    }
    // Recompute the diagnostic from the live state (a later re-attach clears a stale failure).
    const miss: string[] = [];
    if (!this.deckA.stretchAttached || !this.deckB.stretchAttached) miss.push("stretch");
    if (!this.deckA.scratchAttached || !this.deckB.scratchAttached) miss.push("scratch");
    this.workletError = miss.length ? `not attached: ${miss.join(", ")} (retries on next tap)` : "";
  }

  /** Browsers start the context suspended until a user gesture. */
  resume() {
    if (this.outputHeld) return;
    if (this.ctx.state === "suspended") void this.ctx.resume();
  }

  // ★ A DELIBERATE FREEZE. A set replay waiting for a track to load suspends the context so both
  // decks, effect tails and pads stop on the same sample and resume from it (replay/useSetReplay
  // HOLD). The app's output watchdog resumes ANY context that leaves "running" while a deck plays
  // (the iOS call / Siri / route-change self-heal), which undid the freeze within milliseconds and
  // let the old track play on through it (seen 2026-12-20: 300 ctx-state flips in the ring). While
  // held, resume() and resumeOutput() stand down; a gesture's own resume (jog, pad) still works.
  private outputHeld = false;
  get held(): boolean {
    return this.outputHeld;
  }
  holdOutput(on: boolean): void {
    if (this.outputHeld === on) {
      if (on && this.ctx.state === "running") void this.ctx.suspend(); // something woke it: freeze again
      return;
    }
    this.outputHeld = on;
    if (on) {
      if (this.ctx.state === "running") void this.ctx.suspend();
    } else this.resumeOutput();
  }

  /** True once the output is actually flowing. iOS `resume()` is async and can ignore
   *  the first gesture, so the unlock loop polls this to know when to STOP retrying
   *  (rather than firing once and giving up — the cause of the "silent until refresh"
   *  flakiness on mobile, solo + listen alike). */
  get running(): boolean {
    return this.ctx.state === "running";
  }

  // iOS Safari only UNLOCKS audio output when an actual node is started inside a user
  // gesture. In a session a LISTENER's first sound starts later, from a network tick
  // (deck.play()), never from the tap — so a bare resume() leaves the route muted and
  // the listener is silent. Call this FROM A GESTURE (the Listen tap): it resumes AND
  // starts a 1-sample silent buffer, fully priming the output so later tick-driven
  // playback is audible. Runs the primer once (idempotent after the first unlock).
  private unlocked = false;
  unlock() {
    // Any state but running or closed: iOS parks the context in a non-standard "interrupted" state (a
    // call, Siri, another app), and a tap is the moment resume() is most likely to be honoured.
    if (this.ctx.state !== "running" && this.ctx.state !== "closed") void this.ctx.resume().catch(() => {});
    if (this.unlocked) return;
    this.unlocked = true;
    try {
      const buf = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch {
      /* primer is best-effort */
    }
  }

  /** Set the time-stretch engine quality on both decks (from the Audio Engine
   *  settings tab). Stored so it survives node re-attach. Preserves the live
   *  separation reserve (a quality change mustn't drop pre-roll headroom). */
  setStretchConfig(cfg: StretchEngineConfig) {
    this.stretchCfg = { ...cfg, reserve: this.stretchCfg.reserve };
    this.deckA.configureStretch(this.stretchCfg);
    this.deckB.configureStretch(this.stretchCfg);
  }

  // The worklet's pre-roll FIFO headroom has TWO independent drivers — on-device stem
  // SEPARATION (CPU FFT bursts crowd the audio thread) and a high-latency WIRELESS output
  // sink (Bluetooth/CarPlay's jittery clock starves the render thread, #14). They're combined
  // as the MAX so neither clobbers the other. Either rising lets a pressured/late render
  // quantum output pre-built grains instead of running the WSOLA/PV search and overrunning
  // its budget (the stutter); both at 0 = zero tempo/jog latency the rest of the time.
  // Resends the FULL config so the worklet's geometry early-return fires (no rebuild / click).
  // A THIRD driver, `adaptiveReserve`, closes the loop on ACTUAL dropouts: iOS reports
  // outputLatency as 0 on Bluetooth/CarPlay so the wireless driver below is blind there, but
  // the worklet counts every FIFO-dry quantum (a real skip). The auto-guard ramps this up on
  // new dropouts and decays it back when playback is clean — so wireless gets buffered without
  // a manual toggle, and wired output keeps its low latency. All three combine as the MAX.
  private separationReserve = 0;
  private wirelessReserve = 0;
  private adaptiveReserve = 0;
  private applyReserve() {
    const reserve = Math.max(this.separationReserve, this.wirelessReserve, this.adaptiveReserve);
    if (this.stretchCfg.reserve === reserve) return;
    this.stretchCfg = { ...this.stretchCfg, reserve };
    this.deckA.configureStretch(this.stretchCfg);
    this.deckB.configureStretch(this.stretchCfg);
  }

  // ---- #14 automatic wireless-skip guard (sharpened for wireless CarPlay) -------
  // The math lives in wirelessGuard.ts (pure + tested): ramp UP fast on the first confirmed skip,
  // cap DEEP for CarPlay's Wi-Fi jitter, hold a STICKY FLOOR once a struggling route is confirmed
  // so intermittent stutter can't decay the cushion into the next skip. See that file for the why.
  private lastUnderruns = 0;
  private guardState: ReserveState = ZERO_RESERVE;
  private autoGuard: ReturnType<typeof setInterval> | null = null;
  private totalUnderruns(): number {
    return (this.deckA.lastDiag?.underruns ?? 0) + (this.deckB.lastDiag?.underruns ?? 0);
  }

  /** On-device audio-thread health for Settings ▸ Debug — the ONLY window into a CarPlay/Bluetooth
   *  chop (iOS gives no outputLatency there). `underruns` climbing while it mutes = the worklet FIFO
   *  is running dry (CPU/pre-roll problem, ours to fix); flat while it mutes = the app's audio is
   *  clean and the drop is downstream (the route). `reserveMs` is the current pre-roll cushion and
   *  which of the three drivers set it. */
  audioHealth(): {
    underruns: number;
    reserveMs: number;
    sepMs: number;
    wirelessMs: number;
    adaptiveMs: number;
    sampleRate: number;
    outputLatencyMs: number;
    state: string;
    playing: boolean;
  } {
    return this.audioHealthNow();
  }
  /** ★ WHAT YOU HEAR TRAILS THE PLAYHEAD BY THIS (seconds): the context's processing + output
   *  latency (Bluetooth and USB interfaces report most of theirs here) and the stretch worklet's
   *  pre-roll cushion (stretchCfg.reserve, the wireless/separation guards). A session follower and
   *  its host each subtract their own, so they line up what they PLAY OUT, not what they compute. */
  audibleLatency(): number {
    const c = this.ctx as unknown as { baseLatency?: number; outputLatency?: number };
    const reserve = (this.stretchCfg.reserve ?? 0) / this.ctx.sampleRate;
    return (c.baseLatency ?? 0) + (c.outputLatency ?? 0) + reserve + this.outputOffsetS;
  }
  /** ★ The output delay this device does NOT report, entered by hand per output (Settings ▸ Audio ▸
   *  Output offset; outputOffset.ts). Bluetooth often reports outputLatency = 0 while sounding
   *  150-250 ms late, which a session cannot otherwise see (operator, 2026-11-18). Added to
   *  audibleLatency, so the anchor's tick and a guest's follow both count it. */
  private outputOffsetS = 0;
  setOutputOffsetMs(ms: number) {
    this.outputOffsetS = Number.isFinite(ms) ? Math.max(0, ms) / 1000 : 0;
  }
  get outputOffsetMs(): number {
    return Math.round(this.outputOffsetS * 1000);
  }
  private audioHealthNow(): {
    underruns: number;
    reserveMs: number;
    sepMs: number;
    wirelessMs: number;
    adaptiveMs: number;
    sampleRate: number;
    outputLatencyMs: number;
    state: string;
    playing: boolean;
  } {
    const toMs = (samples: number) => Math.round((samples / this.ctx.sampleRate) * 1000);
    const ol = (this.ctx as unknown as { outputLatency?: number }).outputLatency ?? 0;
    return {
      underruns: this.totalUnderruns(),
      reserveMs: toMs(this.stretchCfg.reserve ?? 0),
      sepMs: toMs(this.separationReserve),
      wirelessMs: toMs(this.wirelessReserve),
      adaptiveMs: toMs(this.adaptiveReserve),
      sampleRate: this.ctx.sampleRate,
      outputLatencyMs: Math.round(ol * 1000),
      state: this.ctx.state,
      playing: this.deckA.playing || this.deckB.playing,
    };
  }
  /** Start/stop the dropout-driven pre-roll auto-ramp (mobile-only; the host enables it).
   *  Polls the worklet's REAL underrun counter ~4×/s (the only signal iOS gives us — outputLatency
   *  reads 0 on Bluetooth/CarPlay) and feeds the per-tick delta to nextReserve(). Reactive but fast;
   *  wired/clean output never trips it → zero added latency. */
  setWirelessAuto(on: boolean) {
    if (on === !!this.autoGuard) return;
    if (!on) {
      if (this.autoGuard) clearInterval(this.autoGuard);
      this.autoGuard = null;
      this.guardState = ZERO_RESERVE;
      this.adaptiveReserve = 0;
      this.applyReserve();
      return;
    }
    const cfg = reserveCfg(this.ctx.sampleRate);
    this.lastUnderruns = this.totalUnderruns();
    this.guardState = ZERO_RESERVE;
    this.autoGuard = setInterval(() => {
      const u = this.totalUnderruns();
      // Keep the baseline current even while paused so resuming never sees a stale delta spike.
      if (!(this.deckA.playing || this.deckB.playing)) {
        this.lastUnderruns = u;
        return;
      }
      const delta = u - this.lastUnderruns; // node re-attach resets the counter → negative → clean
      this.lastUnderruns = u;
      if (delta > 0) event("wireless-underrun", { delta, total: u, reserveMs: Math.round((this.adaptiveReserve / this.ctx.sampleRate) * 1000) });
      this.guardState = nextReserve(this.guardState, delta, cfg);
      if (this.guardState.reserve !== this.adaptiveReserve) {
        const fromMs = Math.round((this.adaptiveReserve / this.ctx.sampleRate) * 1000);
        const toMs = Math.round((this.guardState.reserve / this.ctx.sampleRate) * 1000);
        this.adaptiveReserve = this.guardState.reserve;
        this.applyReserve();
        event("wireless-reserve", { fromMs, toMs, cappedAtCeiling: toMs >= Math.round((cfg.cap / this.ctx.sampleRate) * 1000) });
      }
    }, POLL_MS);
  }

  /** Proactively pre-buffer the instant a wireless route CONNECTS (a devicechange) — before the
   *  first skip. A CarPlay connect keeps the page visible + ctx "running", so the resume hooks
   *  never fire; this is the only proactive lever on iOS (no outputLatency to predict the route).
   *  No-op unless the auto-guard is running (mobile). */
  primeWirelessFloor() {
    if (!this.autoGuard) return;
    this.guardState = primedFloor(this.guardState, reserveCfg(this.ctx.sampleRate));
    if (this.guardState.reserve !== this.adaptiveReserve) {
      this.adaptiveReserve = this.guardState.reserve;
      this.applyReserve();
    }
  }

  /** Pre-roll headroom for an in-flight on-device stem separation (the mid-split stutter). */
  setStretchReserve(samples: number) {
    this.separationReserve = Math.max(0, Math.round(samples));
    this.applyReserve();
  }

  /** Pre-roll headroom for a high-latency WIRELESS output (Bluetooth/CarPlay), whose jittery
   *  clock starves the render thread → skips/stutter (#14). Driven by ctx.outputLatency. */
  setWirelessReserve(samples: number) {
    this.wirelessReserve = Math.max(0, Math.round(samples));
    this.applyReserve();
  }

  /** True when this browser can route the context to a chosen output device
   *  (AudioContext.setSinkId — Chromium/Edge; Firefox/Safari currently can't). */
  get canSetSink(): boolean {
    return typeof (this.ctx as unknown as { setSinkId?: unknown }).setSinkId === "function";
  }

  /** Route the whole mix to a specific audio output device (Settings → Audio).
   *  `deviceId` "" = system default. No-op returning false when unsupported, so
   *  the UI can explain instead of throwing. Safe on a suspended context. */
  setSinkId(deviceId: string): Promise<boolean> {
    const done = this.sinkSettled.then(() => this.moveSink(deviceId));
    this.sinkSettled = done;
    return done;
  }
  private async moveSink(deviceId: string): Promise<boolean> {
    const ctx = this.ctx as unknown as { setSinkId?: (id: string) => Promise<void> };
    if (typeof ctx.setSinkId !== "function") return false;
    // The jack belongs to the output being left: back to stereo first, routeCue opens it again.
    if (this.cuePlan.kind === "jack" && this.cuePlan.via === "native" && deviceId !== this.mainSinkId) this.teardownCueBus();
    try {
      await ctx.setSinkId(deviceId || ""); // "" → default device
      this.mainSinkId = deviceId || "";
      return true;
    } catch (e) {
      // ★ A DEVICE THAT IS GONE IS NOT AN ERROR TO REPEAT FOREVER. The chosen output id is
      // persisted, so an interface that was unplugged (or a browser that reissued its ids, which
      // Chrome does on a permissions/profile change) makes this throw NotFoundError on EVERY load
      // — and the mix then sits on whatever device it had, with a scary console line and no
      // recovery. Fall back to the DEFAULT device explicitly and report the fallback, so the
      // outcome is "you are on the default output" rather than an unanswered warning.
      const missing = e instanceof Error && e.name === "NotFoundError";
      if (missing && deviceId) {
        console.warn(`[htl] output device ${deviceId} is gone — falling back to the system default`);
        this.onSinkLost?.(deviceId);
        try {
          await ctx.setSinkId("");
          this.mainSinkId = "";
          return true;
        } catch {
          /* even the default refused — nothing left to try */
        }
      }
      console.warn("[htl] setSinkId failed:", e);
      return false;
    }
  }

  /** Fired when a persisted output device has vanished and we fell back to the default. The UI
   *  owns the setting, so it — not the engine — clears the dead id; otherwise the engine would be
   *  reaching into settings and the next load would retry the same missing device. */
  onSinkLost?: (deviceId: string) => void;

  // ── Live mic (talkover + sampling) ──────────────────────────────────────────────────────
  /** Acquire the mic (user gesture + secure context). `deviceId` picks an input ("" = default). */
  async enableMic(deviceId = ""): Promise<boolean> {
    return this.mic.enable(deviceId);
  }
  disableMic() {
    this.mic.disable();
  }
  /** Choose the mic input device (re-acquires if already live). */
  async setMicDevice(deviceId: string): Promise<boolean> {
    return this.mic.setDevice(deviceId);
  }
  /** Talkover on/off — mic into the master with the music auto-ducking under it. */
  setMicOn(on: boolean) {
    this.mic.setOn(on);
  }
  setMicLevel(v: number) {
    this.mic.setLevel(v);
  }
  setMicDuck(v: number) {
    this.mic.setDuck(v);
  }
  /** Route the mic: "master" (PA talkover, auto-duck) or "A"/"B" (into that deck's FX rack). */
  setMicRoute(dest: MicRoute) {
    this.mic.setRoute(dest);
  }
  get micRoute(): MicRoute {
    return this.mic.route;
  }
  /** PFL — route the mic to the headphone/cue device so you can hear yourself. */
  setMicMonitor(on: boolean) {
    if (on && !this.mic.monitoring) this.cueStarting(this.deckA.cueLevel > 0 || this.deckB.cueLevel > 0);
    this.mic.setMonitor(on);
  }
  get micMonitoring(): boolean {
    return this.mic.monitoring;
  }
  /** Live mic input level (RMS 0..1) for a meter. */
  get micLevel(): number {
    return this.mic.inputLevel;
  }
  get micReady(): boolean {
    return this.mic.hasStream;
  }
  get micOn(): boolean {
    return this.mic.on;
  }
  /** True when this browser exposes getUserMedia (gates the mic UI). */
  get canMic(): boolean {
    return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
  }

  /** A live stream of the as-heard mix (post-limiter, the same node every capture taps), for a
   *  long recording that must not sit in memory as PCM: a set's owner exporting its replay to a
   *  file (replay/setExport.ts). `release` disconnects the tap. */
  streamMaster(): { stream: MediaStream; release: () => void } {
    const dest = this.ctx.createMediaStreamDestination();
    this.masterOut.connect(dest);
    return {
      stream: dest.stream,
      release: () => {
        try {
          this.masterOut.disconnect(dest);
        } catch {
          /* already gone */
        }
      },
    };
  }

  // ── Capture (any node → AudioBuffer for a sampler pad) ───────────────────────────────────
  /** Arm + start recording a source: "deckA" | "deckB" | "mic" | "master". Auto-stops at maxSec. */
  startCapture(source: "deckA" | "deckB" | "mic" | "master", maxSec = 30): boolean {
    // "master" records what the room heard — post-limiter. Tapping `master` instead handed the WAV
    // encoder samples above ±1, which it clamps: hard clipping in the take, from a mix that never
    // clipped on the way out.
    const node: RecordSource = source === "deckA" ? this.deckA.output : source === "deckB" ? this.deckB.output : source === "mic" ? this.mic.tap : this.masterOut;
    this.recorder.setSource(node);
    return this.recorder.start(maxSec);
  }
  /** Stop the take → { buffer, blob } (null if nothing captured). The blob is the upload payload. */
  async stopCapture(): Promise<Take | null> {
    return this.recorder.stop();
  }
  get capturing(): boolean {
    return this.recorder.recording;
  }

  // ── Master ring — retroactive "grab the last N seconds/bars" ─────────────────────────────
  get canRingCapture(): boolean {
    return this.ringNode != null;
  }
  private onRingMessage(e: MessageEvent) {
    const d = e.data as { type?: string; frames?: number; ch0?: ArrayBuffer; ch1?: ArrayBuffer };
    if (d?.type !== "grab") return;
    const resolve = this.ringPending;
    this.ringPending = null;
    if (!resolve) return;
    const frames = d.frames ?? 0;
    if (!frames || !d.ch0 || !d.ch1) return resolve(null);
    const buffer = this.ctx.createBuffer(2, frames, this.ctx.sampleRate);
    buffer.getChannelData(0).set(new Float32Array(d.ch0));
    buffer.getChannelData(1).set(new Float32Array(d.ch1));
    resolve({ buffer, blob: bufferToWav(buffer) });
  }
  /** Grab the last `seconds` of the master into a Take (capped to the ring size). One at a time. */
  grabRing(seconds: number): Promise<Take | null> {
    const node = this.ringNode;
    if (!node || this.ringPending) return Promise.resolve(null);
    const frames = Math.floor(Math.max(0.1, Math.min(seconds, RING_SECONDS)) * this.ctx.sampleRate);
    return new Promise<Take | null>((resolve) => {
      this.ringPending = resolve;
      node.port.postMessage({ type: "grab", frames });
      setTimeout(() => {
        if (this.ringPending === resolve) {
          this.ringPending = null;
          resolve(null);
        }
      }, 1500);
    });
  }
  /** Grab the last `bars` bars of the master, timed to a playing deck's tempo (fallback ~2 s/bar). */
  grabBars(bars: number): Promise<Take | null> {
    const bpm = this.deckA.effectiveBpm ?? this.deckB.effectiveBpm ?? null;
    const secPerBar = bpm ? (60 / bpm) * 4 : 2;
    return this.grabRing(bars * secPerBar);
  }

  /** True when this browser can pin a media element to a chosen output device
   *  (HTMLMediaElement.setSinkId — Chromium/Edge). Gates the cue-device UI; the cue
   *  bus needs a SECOND sink, which only the element variant provides. */
  get canCueDevice(): boolean {
    return typeof document !== "undefined" && typeof HTMLMediaElement !== "undefined" && typeof HTMLMediaElement.prototype.setSinkId === "function";
  }

  /** Send the headphones where the setting says, on the devices present now (cueJack.ts): a second
   *  device, the controller's own jack (channels 3-4), or nowhere. Call again when the main output or
   *  the devices change. Resolves to where they went; a newer call wins over one still waiting. */
  async routeCue(setting: string): Promise<CueRoute> {
    const turn = ++this.cueTurn;
    let outs: OutputInfo[] = [];
    try {
      outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
    } catch {
      /* locked-down context: a plainly chosen device still works */
    }
    await this.sinkSettled; // the main output decides how many channels there are
    const world: CueWorld = {
      outs,
      mainId: this.mainSinkId,
      mainChannels: this.ctx.destination.maxChannelCount,
      linux: /linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent),
    };
    const jacks = this.canCueDevice || world.mainChannels >= 4 ? jacksOf(world) : [];
    let plan = planCue(setting, world);
    if (turn !== this.cueTurn) return { plan: this.cuePlan, jacks };
    if (JSON.stringify(plan) !== JSON.stringify(this.cuePlan)) {
      this.teardownCueBus();
      this.cuePlan = plan;
      this.applyCueMixer();
      const ok = plan.kind === "none" || (plan.kind === "jack" && plan.via === "native" ? this.openJack() : await this.openCueStream(plan.deviceId, plan.kind === "jack"));
      if (turn !== this.cueTurn) return { plan: this.cuePlan, jacks };
      if (!ok) {
        this.teardownCueBus();
        plan = this.cuePlan;
      }
    }
    return { plan, jacks };
  }

  /** cueOut's two sides on outputs 3 and 4 of a new merger; 1 and 2 stay empty. */
  private jackMerger(): ChannelMergerNode {
    const pair = this.ctx.createGain(); // a mono cue still reaches both ears
    pair.channelCount = 2;
    pair.channelCountMode = "explicit";
    const split = this.ctx.createChannelSplitter(2);
    const merge = this.ctx.createChannelMerger(4);
    this.cueOut.connect(pair).connect(split);
    split.connect(merge, 0, 2);
    split.connect(merge, 1, 3);
    this.cueJack = { pair, merge };
    return merge;
  }

  /** The jack through this context's own output: no added delay. */
  private openJack(): boolean {
    try {
      const out = this.ctx.destination;
      out.channelCount = 4;
      out.channelInterpretation = "discrete"; // the mix stays on 1-2, never spread over the headphones
      this.jackMerger().connect(out);
      return true;
    } catch (e) {
      console.warn("[htl] headphone jack failed:", e);
      return false;
    }
  }

  /** The headphones through a MediaStream in a hidden <audio> pinned to `deviceId`: the only way to a
   *  second device, and on Linux the only way to channels 3-4 (`jack`). */
  private async openCueStream(deviceId: string, jack: boolean): Promise<boolean> {
    if (!this.canCueDevice) return false;
    try {
      const dest = (this.cueStreamDest = this.ctx.createMediaStreamDestination());
      if (jack) {
        dest.channelCount = 4;
        dest.channelCountMode = "explicit";
        dest.channelInterpretation = "discrete";
        this.jackMerger().connect(dest);
      } else this.cueOut.connect(dest); // post blend + headphone-level
      const el = (this.cueEl = this.cueElement(dest));
      await el.setSinkId(deviceId); // before it can play: never a moment of cue in the speakers
      if (this.cueEl !== el) return true; // a newer route replaced this one
      document.body.appendChild(el);
      void el.play().catch(() => {}); // best-effort; starts once the context is running
      // NOTE: a Bluetooth cue device (e.g. AirPods) is inherently delayed (A2DP transport) and
      // can shift pitch (BT clock/profile); the bridge can't fix that. The UI warns (#13).
      return true;
    } catch (e) {
      console.warn("[htl] cue setSinkId failed:", e);
      return false;
    }
  }

  private cueElement(dest: MediaStreamAudioDestinationNode): HTMLAudioElement {
    const el = document.createElement("audio");
    el.setAttribute("playsinline", "");
    el.autoplay = true;
    el.srcObject = dest.stream;
    el.style.display = "none";
    return el;
  }

  /** The first cue of a round. The old stream is silenced at once: it may be in the speakers. */
  private cueStarting(alreadyCueing: boolean) {
    if (!alreadyCueing) void this.freshenCue(true);
  }

  /** Back at the window, where the system's output may have been changed meanwhile. */
  recheckCue() {
    if (this.deckA.cueLevel > 0 || this.deckB.cueLevel > 0 || this.mic.monitoring) void this.freshenCue(false);
  }

  /** Open the headphone stream anew on its device (operator, 2026-12-25: "the main output does not get the
   *  cue signal"). On Linux the sound server can MOVE a playing stream: once the system default has been
   *  the controller and then something else, the cue follows the default, and channels 3-4 fold into the
   *  speakers. The page is told nothing (no devicechange, and sinkId reads the same), and setSinkId to the
   *  same id does nothing, so only a new output stream puts it back.
   *  ★ A new element is not yet a new stream: Chrome keeps a stopped one for about 5 s (measured) and gives
   *  it, moved as it is, to the next element. So the old plays on until the new has its own (CUE_OVERLAP),
   *  and swaps keep CUE_REST apart; one asked for sooner runs when the rest is over. */
  private async freshenCue(silenceOld: boolean): Promise<void> {
    const old = this.cueEl;
    const dest = this.cueStreamDest;
    if (!old || !dest || this.cuePlan.kind === "none") return;
    const rest = this.cueFreshAt + CUE_REST_MS - performance.now();
    if (rest > 0) {
      this.cueFreshTimer ??= setTimeout(() => {
        this.cueFreshTimer = null;
        this.recheckCue();
      }, rest);
      return;
    }
    this.cueFreshAt = performance.now();
    const el = (this.cueEl = this.cueElement(dest));
    // One of the two sounds during the overlap: the new one at a cue's start, else the old one.
    old.muted = silenceOld;
    el.muted = !silenceOld;
    try {
      await el.setSinkId(this.cuePlan.deviceId);
      if (this.cueEl === el) {
        document.body.appendChild(el);
        await el.play();
        await new Promise((r) => setTimeout(r, CUE_OVERLAP_MS));
      }
    } catch (e) {
      console.warn("[htl] cue stream not reopened:", e);
    }
    el.muted = false;
    // Also when this one was replaced or refused: an old stream left playing is the leak.
    this.dropCueElement(old);
    if (this.cueEl !== el) this.dropCueElement(el);
  }

  private dropCueElement(el: HTMLAudioElement) {
    try {
      el.pause();
      el.srcObject = null;
      el.remove();
    } catch {
      /* ignore */
    }
  }

  /** Disconnect + remove the cue bridge, reverting to single-output. Safe to call when
   *  nothing is built. cueMaster stays (dangling/silent) for the next time around. */
  /** Stop the engine's background timers (the sync phase-lock poll). For teardown /
   *  hot-reload so the interval doesn't leak. */
  dispose(): void {
    this.pads.dispose();
    this.takes.A.dispose();
    this.takes.B.dispose();
    this.studio.dispose();
    if (this.cueFreshTimer != null) clearTimeout(this.cueFreshTimer);
    if (this.syncCorrectTimer != null) {
      clearInterval(this.syncCorrectTimer);
      this.syncCorrectTimer = null;
    }
  }

  /**
   * Hand each deck's pad clock to the performer — only when it MOVED (clockMoved: a seek, loop wrap,
   * tempo move, play/stop, a new beat length). Every push re-plans that deck's queued repeats, so
   * pushing an unchanged clock each tick would cancel and re-voice hits for nothing. Called from the
   * sync tick; public so a deck event (seek, play) can push at once instead of within 80 ms.
   */
  /**
   * Bake whatever the song needs that this board has not baked yet — from the decks' OWN copies of
   * the source tracks. Called on every song change, and by App when a deck loads a track (a source
   * that was "unavailable" may be extractable now). Readiness never gates the song clock: an unbaked
   * block is silent until this lands.
   */
  /**
   * EXPORT the song as a WAV file (operator ruling 18bde40f). Bakes everything first, from wherever this
   * board can get each track (studio/acquire.ts), then renders OFFLINE with the same per-hit math as
   * live playback (studio/render.ts). Refuses — naming the sources — rather than drop a block it could
   * not bake. A local action: each person exports their own file of the shared song.
   */
  async exportSong(): Promise<{ ok: true; wav: Blob; seconds: number } | { ok: false; missing: SourceRef[] }> {
    const sources = this.studio.sources;
    await Promise.all(sources.map(async (src) => this.bakeKeys.set(JSON.stringify(src), await this.baker.keyOf(src))));
    await this.baker.warm(sources); // also re-admits from the store anything evicted from memory
    const voiceOf = (src: SourceRef) => {
      const k = this.bakeKeys.get(JSON.stringify(src));
      return typeof k === "string" ? this.baker.voice(k) : null;
    };
    // The ARRANGEMENT's time axis: its tempo points (or the one tempo in force), never the loop brace.
    const clock = this.studio.exportClock;
    const tpb = ticksPerBar(clock.timeSig);
    const secAt = (tick: number) => msAtTick(clock, tick) / 1000;
    // The file is what you hear — WARPED: wait for every audio clip's warp at every tempo it plays at.
    const warps = new Map<string, AudioBuffer | null>();
    for (const b of this.studio.blocks) {
      if (!b.srcBpm) continue;
      const tempos = new Set(clock.tempoMap.filter((p, i) => p.bar * tpb < b.startTick + b.lengthTicks && (i + 1 >= clock.tempoMap.length || clock.tempoMap[i + 1].bar * tpb > b.startTick)).map((p) => p.bpm));
      for (const bpm of tempos) {
        const job = this.warpJob(b.source, b.srcBpm, bpm, b.warp);
        if (job) warps.set(`${JSON.stringify(b.source)}|${b.srcBpm}|${bpm}|${warpKey(b.warp)}`, await this.warpFor(job.key, job.k, job.render).catch(() => null));
      }
    }
    const r = await renderSong({
      blocks: this.studio.blocks,
      patterns: this.studio.patterns,
      clock,
      mix: laneLevels(this.studio.lanes),
      // Volume automation, as [seconds, level] breakpoints (the export renders them exactly).
      auto: new Map(
        this.studio.lanes
          .filter((l) => l.autoGain && !l.autoOff)
          .map((l) => [l.id, l.autoGain!.map(([tick, v]) => [secAt(tick), v] as [number, number])]),
      ),
      autoPan: new Map(
        this.studio.lanes
          .filter((l) => l.autoPan && !l.autoPanOff)
          .map((l) => [l.id, l.autoPan!.map(([tick, v]) => [secAt(tick), v] as [number, number])]),
      ),
      voiceOf,
      warpedOf: (src, srcBpm, bpm, markers) => warps.get(`${JSON.stringify(src)}|${srcBpm}|${bpm}|${warpKey(markers)}`) ?? null,
      sampleRate: this.ctx.sampleRate,
      tailSec: 1,
      makeContext: (ch, len, sr) => new OfflineAudioContext(ch, len, sr),
      // Tracks routed LIVE through a deck's rack (LaneOut) render through its effects as they are now.
      prepare: (ctx) => (this.studio.lanes.some((l) => l.out !== "master") ? registerPrintWorklets(ctx as unknown as BaseAudioContext) : Promise.resolve()),
      laneChain: (lane, ctx) => {
        const out = this.studio.lanes.find((l) => l.id === lane)?.out ?? "master";
        if (out === "master") return null;
        const [deck, chain] = out.split(":") as ["A" | "B", string | undefined];
        const fx = this.deck(deck).fxPrint(chain);
        return fx ? buildPrintChain(ctx as unknown as BaseAudioContext, fx) : null;
      },
    });
    return r.ok ? { ok: true, wav: bufferToWav(r.buffer), seconds: r.seconds } : r;
  }

  // ── WARP (studio/warp.ts): audio clips at the song's tempo, at their own pitch ─────────────────

  /** A clip's WARPED bake for the song's tempo — or null while it is being made (it plays varispeed
   *  meanwhile: readiness never gates time). Asking starts the bake. */
  warpedOf(source: SourceRef, srcBpm: number, bpm: number, markers?: WarpMarkers): AudioBuffer | null {
    const job = this.warpJob(source, srcBpm, bpm, markers);
    if (!job) return null;
    const w = this.warps.get(job.key);
    if (w instanceof AudioBuffer) {
      this.warps.delete(job.key); // LRU: most recently used last
      this.warps.set(job.key, w);
      return w;
    }
    if (w === undefined) void this.warpFor(job.key, job.k, job.render);
    return null;
  }

  /** Which warp a clip needs at `bpm` — a straight one (one ratio) or a MARKER map (a ratio per piece):
   *  its key (memory and the bake store) and how to render it from the raw bake. Null = none needed. */
  private warpJob(source: SourceRef, srcBpm: number, bpm: number, markers?: WarpMarkers): { key: string; k: string; render: (raw: AudioBuffer) => Promise<AudioBuffer> } | null {
    const k = this.bakeKeys.get(JSON.stringify(source));
    if (typeof k !== "string") return null;
    if (markers?.length) {
      const mk = warpKey(markers);
      return { key: `${k}|m:${bpm}:${srcBpm}:${hash32(mk).toString(36)}:${markers.length}`, k, render: (raw) => this.warpMarkedRender(raw, srcBpm, markers, bpm) };
    }
    const speed = warpSpeed(bpm, srcBpm, ENGINE_RATE_MIN, ENGINE_RATE_MAX);
    return speed === null ? null : { key: `${k}|${speed}`, k, render: (raw) => this.warpRender(raw, speed) };
  }

  /** Bake (once) and return warp `key` of bake `k`; renders are queued one at a time. */
  private warpFor(key: string, k: string, render: (raw: AudioBuffer) => Promise<AudioBuffer>): Promise<AudioBuffer | null> {
    const had = this.warpJobs.get(key);
    if (had) return had;
    this.warps.set(key, "pending");
    const job: Promise<AudioBuffer | null> = this.warpQueue.then(async () => {
      const raw = this.baker.voice(k);
      if (!raw) {
        this.warps.delete(key); // not baked yet: ask again later
        return null;
      }
      try {
        // A warp made before (this session or an earlier one) is in the bake store: no re-render.
        const sk = warpStoreKey(k, key.slice(k.length + 1));
        const stored = await idbBakeKv.get(sk).catch(() => null);
        const d = stored ? decodeBake(stored) : null;
        let out: AudioBuffer;
        if (d && d.channels.length) {
          out = this.ctx.createBuffer(d.channels.length, d.channels[0].length, d.sampleRate);
          d.channels.forEach((c, i) => out.copyToChannel(c as Float32Array<ArrayBuffer>, i));
        } else {
          out = await render(raw);
          this.warpRenders++;
          void idbBakeKv.put(sk, encodeBake(Array.from({ length: out.numberOfChannels }, (_, c) => out.getChannelData(c)), out.sampleRate)).catch(() => {}); // re-derivable
        }
        this.warps.set(key, out);
        while (this.warps.size > 48) this.warps.delete(this.warps.keys().next().value as string);
        return out;
      } catch (e) {
        console.warn("[htl] warp failed (the clip stays varispeed):", e);
        this.warps.set(key, "failed");
        return null;
      } finally {
        this.warpJobs.delete(key);
      }
    });
    this.warpQueue = job;
    this.warpJobs.set(key, job);
    return job;
  }

  /** Render `channels` through the stretch engine at `speed`, key-locked, offline. */
  private async renderStretch(channels: Float32Array[], speed: number, sr: number, outLen: number): Promise<AudioBuffer> {
    const ctx = new OfflineAudioContext(2, outLen, sr);
    this.warpUrl ??= URL.createObjectURL(new Blob([STRETCH_WORKLET_SRC], { type: "application/javascript" }));
    await ctx.audioWorklet.addModule(this.warpUrl);
    const node = new AudioWorkletNode(ctx, "stretch", { numberOfOutputs: 5, outputChannelCount: [2, 2, 2, 2, 2], processorOptions: { deckId: "warp" } });
    watchProcessor(node, "stretch", "an offline WARP bake — the clip stays varispeed");
    node.connect(ctx.destination);
    const L = channels[0];
    const R = channels[1] ?? channels[0];
    // Messages reach an offline worklet only between render quanta: suspend at the first one, post,
    // let them land, resume (measured: posted before rendering, they arrive after it has finished).
    void ctx.suspend(128 / sr).then(async () => {
      node.port.postMessage({ type: "loadPcm", gL: [L], gR: [R], length: L.length, int16: false }, [L.buffer, R.buffer].filter((b, i, a) => a.indexOf(b) === i));
      node.port.postMessage({ type: "speed", value: speed });
      node.port.postMessage({ type: "pitch", value: 1 });
      node.port.postMessage({ type: "start", offset: 0 });
      await new Promise((r) => setTimeout(r, 60));
      await ctx.resume();
    });
    return ctx.startRendering();
  }

  /** The output sample where a (padded) source's start lands at `speed` — calibrated once per ratio. */
  private warpLag(speed: number, sr: number): Promise<number> {
    const k = `${speed}@${sr}`;
    let p = this.warpLags.get(k);
    if (!p) {
      const pad = Math.round(WARP_PAD_SEC * sr);
      const at = pad + Math.round(WARP_CAL_AT_SEC * sr);
      const x = new Float32Array(at + Math.round(0.3 * sr));
      for (let i = 0; i < 32; i++) x[at + i] = 0.8;
      p = this.renderStretch([x, x.slice()], speed, sr, Math.ceil(x.length / speed) + sr).then((b) => {
        const on = onsetIndex(b.getChannelData(0));
        if (on < 0) throw new Error("warp calibration: no impulse");
        return warpTrim(on, speed, sr); // where the source's post-pad start lands in the output
      });
      this.warpLags.set(k, p);
    }
    return p;
  }

  /** A raw bake, warped to `speed`: padded, stretched, the measured lag trimmed off. */
  private async warpRender(raw: AudioBuffer, speed: number): Promise<AudioBuffer> {
    const sr = raw.sampleRate;
    const pad = Math.round(WARP_PAD_SEC * sr);
    const start = await this.warpLag(speed, sr);
    const chans = Array.from({ length: Math.min(2, raw.numberOfChannels) }, (_, c) => {
      const x = new Float32Array(pad + raw.length);
      x.set(raw.getChannelData(c), pad);
      return x;
    });
    const n = Math.round(raw.length / speed);
    const out = await this.renderStretch(chans, speed, sr, start + n + Math.round(0.05 * sr));
    const res = this.ctx.createBuffer(chans.length, n, sr);
    for (let c = 0; c < chans.length; c++) res.copyToChannel(out.getChannelData(c).slice(start, start + n), c);
    return res;
  }

  /**
   * A raw bake warped by a MARKER map at `bpm` (warp.ts warpBakePlan): every straight piece stretched
   * at its own ratio — each fed the real audio before it (so the engine's fade-in and lag fall there),
   * its calibrated lag trimmed — then laid end to end on the song grid with short cross-fades.
   */
  private async warpMarkedRender(raw: AudioBuffer, srcBpm: number, markers: WarpMarkers, bpm: number): Promise<AudioBuffer> {
    const sr = raw.sampleRate;
    const plan = warpBakePlan(srcBpm, markers, bpm, raw.duration, sr, ENGINE_RATE_MIN, ENGINE_RATE_MAX);
    if (!plan) throw new Error("a warp piece is beyond the engine's range");
    const pad = Math.round(WARP_PAD_SEC * sr);
    const xf = WARP_XFADE;
    const guard = Math.round(WARP_GUARD_SEC * sr);
    const nch = Math.min(2, raw.numberOfChannels);
    const src = Array.from({ length: nch }, (_, c) => raw.getChannelData(c));
    const pieces: { outFrom: number; outTo: number; data: Float32Array[] }[] = [];
    for (const p of plan) {
      const lag = await this.warpLag(p.speed, sr);
      const tail = Math.ceil((xf + 0.02 * sr) * p.speed);
      const chans = src.map((x) => {
        const seg = new Float32Array(pad + (p.srcTo - p.srcFrom) + tail);
        const a = p.srcFrom - pad;
        for (let i = 0; i < seg.length; i++) {
          const j = a + i;
          seg[i] = j >= 0 && j < x.length ? x[j] : 0;
        }
        return seg;
      });
      const len = p.outTo - p.outFrom;
      const out = await this.renderStretch(chans, p.speed, sr, lag + len + Math.round(0.05 * sr));
      pieces.push({ outFrom: p.outFrom, outTo: p.outTo, data: chans.map((_, c) => out.getChannelData(c).slice(lag - guard - xf, lag + len)) });
    }
    const n = plan[plan.length - 1].outTo;
    const res = this.ctx.createBuffer(nch, n, sr);
    for (let c = 0; c < nch; c++) res.copyToChannel(stitchPieces(pieces.map((p) => ({ outFrom: p.outFrom, outTo: p.outTo, data: p.data[c] })), n, xf, guard) as Float32Array<ArrayBuffer>, c);
    return res;
  }

  /** A clip source's TRANSIENTS (s into it), from this board's bake — what auto-warp pins. Null until baked. */
  clipOnsets(source: SourceRef): number[] | null {
    const k = this.bakeKeys.get(JSON.stringify(source));
    const buf = typeof k === "string" ? this.baker.voice(k) : null;
    return buf ? detectOnsets(buf.getChannelData(0), buf.sampleRate) : null;
  }

  /** A clip source's waveform peaks, from THIS board's bake — null until it is baked here (drawing only). */
  /**
   * The waveform of ANY slice of a track (the sample editor's window, wider than the sample so its
   * edges can be dragged OUT as well as in): baked on demand — the song re-renders when it lands.
   */
  private readonly peek = new SamplePeek(this.bakerFor(), () => this.bakesReady());
  samplePeaks(source: SourceRef): Float32Array | null {
    return this.peek.peaks(source);
  }
  /** The baker, late-bound (the peek is a field made before the constructor sets the baker). */
  private bakerFor(): PeekBaker {
    return {
      keyOf: (s) => this.baker.keyOf(s),
      voice: (k) => this.baker.voice(k),
      readiness: (k) => this.baker.readiness(k),
      warm: (s) => this.baker.warm(s),
    };
  }


  /** Track `lane`'s mixer strip (level → pan → the song bus), made on first use. */
  private laneStrip(lane: string): AudioNode {
    let s = this.laneStrips.get(lane);
    if (!s) {
      const gain = this.ctx.createGain();
      const pan = this.ctx.createStereoPanner();
      gain.connect(pan);
      const out = this.studio.lanes.find((l) => l.id === lane)?.out ?? "master";
      pan.connect(this.laneDest(out));
      const m = laneLevels(this.studio.lanes).get(lane);
      gain.gain.value = this.studio.laneLevelAt(lane, this.serverAtCtx(this.ctx.currentTime)) ?? m?.gain ?? 1;
      pan.pan.value = m?.pan ?? 0;
      this.laneStrips.set(lane, (s = { gain, pan, out }));
    }
    return s.gain;
  }

  /** Where a track's strip plays: the song bus, or INTO a deck's channel rack (FxRack.inject — the
   *  door the sampler and the scratch use, so it runs through that deck's EQ, its effects and its
   *  fader, and then the crossfader: a song track mixed like the deck's own audio). */
  private laneDest(out: LaneOut): AudioNode {
    if (out === "master") return this.studioBus;
    const [deck, chain] = out.split(":") as ["A" | "B", string | undefined];
    // A CHAIN of the deck's rack (its own door, re-landed on every rack rebuild), or its whole channel.
    return chain ? this.deck(deck).rack.chainInput(chain) : this.deck(deck).rack.inject;
  }

  /** The song's mix changed (or a track went): move every strip to its level — smoothly, so a fader
   *  or a mute never clicks — and let go of strips whose track is gone. Sounding voices follow. */
  /** The server time heard at ctx time `t` (the inverse of the song's toCtxTime, via the output timestamp). */
  private serverAtCtx(t: number): number {
    const off = this.serverOffset?.() ?? 0;
    const ts = this.ctx.getOutputTimestamp();
    if (!ts.contextTime || !ts.performanceTime) return performance.now() + off + (t - this.ctx.currentTime) * 1000;
    return ts.performanceTime + (t - ts.contextTime) * 1000 + off;
  }

  /**
   * AUTOMATION (studio/automation.ts): every tick, ramp each automated track's strip to where its
   * envelope will be a little ahead — the envelope's straight lines, followed within one tick. The
   * export renders the breakpoints exactly (render.ts).
   */
  private rideAutomation(): void {
    if (!this.studio.clock.playing) return;
    // APPEND the next stretch of the envelope after what is already planned — never cancel a ramp in
    // progress (Web Audio reverts a cancelled ramp to the event BEFORE it: measured as dips at the
    // corners). Each window ramps through its breakpoints at their exact times and ends at the level at
    // t1. A song edit (mixLanes) clears the plan, and the next tick starts afresh.
    const t1 = this.ctx.currentTime + 0.25;
    const ms1 = this.serverAtCtx(t1);
    for (const l of this.studio.lanes) {
      const s = this.laneStrips.get(l.id);
      if (!s) continue;
      for (const param of ["gain", "pan"] as const) {
        if (param === "gain" ? !l.autoGain || l.autoOff : !l.autoPan || l.autoPanOff) continue;
        const g = param === "gain" ? s.gain.gain : s.pan.pan;
        const at = (ms: number) => (param === "gain" ? this.studio.laneLevelAt(l.id, ms) : this.studio.lanePanAt(l.id, ms));
        const key = `${l.id}:${param}`;
        let t0 = this.autoUntil.get(key) ?? 0;
        if (t0 < this.ctx.currentTime + 0.01) {
          // Nothing planned ahead: start the plan from here, at the envelope's value.
          t0 = this.ctx.currentTime + 0.02;
          const v0 = at(this.serverAtCtx(t0));
          if (v0 === null) continue;
          g.cancelScheduledValues(t0);
          g.setValueAtTime(v0, t0);
        }
        if (t0 >= t1) continue;
        const ms0 = this.serverAtCtx(t0);
        const v1 = at(ms1);
        if (v1 === null) continue;
        for (const [ms, v] of this.studio.laneAutoEvents(l.id, ms0, ms1, param)) if (ms > ms0) g.linearRampToValueAtTime(v, t0 + (ms - ms0) / 1000);
        g.linearRampToValueAtTime(v1, t1);
        this.autoUntil.set(key, t1);
      }
    }
  }

  private mixLanes(): void {
    this.autoUntil.clear(); // the song changed: the automation plan starts afresh on the next tick
    const t = this.ctx.currentTime;
    const ms = this.serverAtCtx(t);
    const levels = new Map(this.studio.lanes.map((l) => [l.id, { gain: this.studio.laneLevelAt(l.id, ms) ?? 0, pan: this.studio.lanePanAt(l.id, ms) ?? l.pan }]));
    for (const [id, s] of this.laneStrips) {
      const m = levels.get(id);
      if (!m) {
        s.gain.disconnect();
        s.pan.disconnect();
        this.laneStrips.delete(id);
        continue;
      }
      s.gain.gain.setTargetAtTime(m.gain, t, 0.012);
      s.pan.pan.setTargetAtTime(m.pan, t, 0.012);
      // Re-routed: move the strip's output (sounding voices go with it — they feed the strip).
      const out = this.studio.lanes.find((l) => l.id === id)?.out ?? "master";
      if (out !== s.out) {
        s.pan.disconnect();
        s.pan.connect(this.laneDest(out));
        s.out = out;
      }
    }
  }

  /** A CLIP's bytes, as they arrive: also decoded into `clipBuffers` (a clip is ≤ 30 s), so its whole length
   *  is known to the sample editor and its pads play from memory from now on. Tracks pass straight through. */
  private keepClip(vid: string, got: Promise<ArrayBuffer | null>): Promise<ArrayBuffer | null> {
    if (!isClip(vid)) return got;
    return got.then(async (bytes) => {
      if (bytes && !this.clipBuffers.has(vid)) {
        const buf = await decodeAudio(this.ctx, bytes.slice(0)).catch(() => null);
        if (buf) this.clipBuffers.set(vid, buf);
      }
      return bytes;
    });
  }

  warmStudio(): void {
    const sources = this.studio.sources;
    for (const src of sources) {
      const id = JSON.stringify(src);
      if (this.bakeKeys.has(id)) continue;
      const p = this.baker.keyOf(src).then((k) => {
        this.bakeKeys.set(id, k);
        return k;
      });
      this.bakeKeys.set(id, p);
    }
    void this.baker.warm(sources).then(() => this.bakesReady());
  }

  /** A bake finished: everyone who draws or plays the song's sounds looks again. ★ The sampler too
   *  (operator, 2026-12-11: "the waveform on the editor did not appear until i played the sample"): the
   *  editor asks for its waveform, the bake starts, and this used to tell only `onStudioChange`, which the
   *  deck pads never hear, so the editor sat on "…" until something else re-rendered it. */
  private bakesReady(): void {
    this.onStudioChange?.();
    for (const f of this.studioListeners) f();
  }

  /**
   * This board played `pad` (on `deck`'s grid) at ctx time `when` (0 = now): tell the song, which keeps
   * it for an armed recording and for CAPTURE. Carries where the hit sat on the deck's own bars, so a
   * capture made with the song stopped still lands on the beat it was played on. Returns the song's
   * handle (for unrecordHit), or null if the pad cannot be recorded.
   */
  /**
   * Sound KIT pad `i` (arrangement.ts): every layer, from this board's baked copy of its sound — else
   * cut from a deck holding its track — at the song's tempo over the sound's (as a pad clip plays it),
   * repitched by the pad's pitch. Returns a stop (a gate pad's release). Silent if nothing has it yet.
   */
  playKitPad(i: number, when = 0, o: { voice?: number; route?: "A" | "B" | "master"; bpm?: number; who?: number } = {}): () => void {
    const p = this.studio.kit[i];
    if (!p) return () => {};
    this.resume();
    const layers = padLayers(p);
    const sounds = layers.map((l) => {
      const k = this.bakeKeys.get(JSON.stringify(l.source));
      return typeof k === "string" ? this.baker.voice(k) : null;
    });
    // ★ ALL OF IT, OR NOTHING (operator, 2026-12-21: "2 full load should be required i think"). The pad
    // sounds once every layer is finished here (its track, stems and printed effects). Before that a press
    // is silent on this board, never a stand-in: the raw cut that used to play had no effects and no shape,
    // and came late. Pressing asks for whatever is missing again (a bake dropped from memory, a failed fetch).
    if (sounds.some((b) => !b)) {
      void this.baker.warm(layers.map((l) => l.source)).then(() => this.bakesReady());
      return () => {};
    }
    const who = o.who ?? 0;
    const stops = layers.map((l, layer) => {
      // Its own voice per layer: a retrigger chokes the pad, never its other layers. A DECK's pad
      // sounds layer 1 on the deck pad's own voice (`o.voice`).
      const voice = voiceOf(layer === 0 && o.voice !== undefined ? o.voice : KIT_VOICE0 + i * 4 + layer, who);
      // At the tempo it is played against: the deck's (a deck pad), else the song's.
      // TEMPO: stretched to the deck's / song's tempo, or FREE at its own speed; PITCH on top (varispeed).
      const semis = l.pitch ?? 0;
      const rate = (l.srcBpm && !l.free ? (o.bpm ?? this.studio.bpm) / l.srcBpm : 1) * 2 ** (semis / 12);
      // WHERE: the pad's own route if it has one (BoardPad.route), else the caller's (the pressing deck's);
      // a printed sound always on the master.
      const route = kitRoute(p, l, o.route);
      const buffer = sounds[layer] as AudioBuffer;
      return this.sampler.play(voice, {
        buffer,
        offset: 0,
        duration: buffer.duration,
        route,
        mode: p.mode ?? "oneshot",
        gain: l.gain ?? 1,
        rate,
        when: when > 0 ? when : undefined,
        kit: i,
        ...(l.srcBpm && !l.free && (o.route === "A" || o.route === "B") ? { follow: { deck: o.route, srcBpm: l.srcBpm, semis } } : {}),
      });
    });
    return () => {
      for (const s of stops) s();
    };
  }

  /** Is every layer of kit pad `i` finished on this board? (Until then a press is silent here.) */
  kitPadReady(i: number): boolean {
    const p = this.studio.kit[i];
    return !!p && padLayers(p).every((l) => {
      const k = this.bakeKeys.get(JSON.stringify(l.source));
      return typeof k === "string" && this.baker.readiness(k) === "ready";
    });
  }

  pushPadClocks(): void {
    const now = this.ctx.currentTime * 1000;
    const a = this.deckA.padClock();
    if (clockMoved(this.padClockA, a, now)) {
      this.padClockA = a;
      this.pads.setDeckClock("A", a);
      this.takes.A.setClock(a);
    }
    const b = this.deckB.padClock();
    if (clockMoved(this.padClockB, b, now)) {
      this.padClockB = b;
      this.pads.setDeckClock("B", b);
      this.takes.B.setClock(b);
    }
  }

  /** Headphone CUE↔MST blend, 0 = full PFL cue … 1 = full master mix (constant-power). */
  setCueMix(v: number) {
    this.cueMix = Math.max(0, Math.min(1, v));
    this.applyCueMixer();
  }
  /** Headphone master (cue-device) output level, 0..1. */
  setCueLevel(v: number) {
    this.cueLevel = Math.max(0, Math.min(1, v));
    this.applyCueMixer();
  }
  /** The blend and level as set, or, on a jack whose board has its own mixer, the plain cue at full
   *  level: the board's knobs do the rest (cueJack.ts). The set values are kept for the next route. */
  private applyCueMixer() {
    const own = this.cuePlan.kind === "jack" && this.cuePlan.ownMixer;
    const x = own ? 0 : (this.cueMix * Math.PI) / 2;
    this.cuePflGain.gain.value = Math.cos(x);
    this.cueMasterSend.gain.value = Math.sin(x);
    this.cueOut.gain.value = own ? 1 : this.cueLevel;
  }

  private teardownCueBus(): void {
    this.cuePlan = { kind: "none" };
    this.applyCueMixer();
    if (this.cueJack) {
      this.cueOut.disconnect(this.cueJack.pair);
      this.cueJack.merge.disconnect();
      this.cueJack = null;
      try {
        this.ctx.destination.channelCount = 2;
        this.ctx.destination.channelInterpretation = "speakers";
      } catch {
        /* a mono output has no second channel to give back */
      }
    }
    if (this.cueStreamDest) {
      try {
        this.cueOut.disconnect(this.cueStreamDest);
      } catch {
        /* wasn't connected — ignore */
      }
      this.cueStreamDest = null;
    }
    if (this.cueEl) {
      this.dropCueElement(this.cueEl);
      this.cueEl = null;
    }
  }

  get backgroundAudioActive(): boolean {
    return this.bgAudioOn;
  }

  /** Bridge the mix through a MediaStream into a hidden, playing <audio> element so
   *  iOS keeps it alive in the background (lock / app-switch / Bluetooth / CarPlay).
   *  MUST be called from a user gesture (the element's play()). Idempotent. Any error
   *  — or a rejected play — reverts to ctx.destination so playback is never lost. */
  enableBackgroundAudio(): void {
    if (this.bgAudioOn || typeof document === "undefined") return;
    try {
      const dest = this.ctx.createMediaStreamDestination();
      const el = document.createElement("audio");
      el.setAttribute("playsinline", "");
      el.autoplay = true;
      el.loop = true; // a live stream never ends; loop is just belt-and-braces
      el.srcObject = dest.stream;
      el.style.display = "none";
      document.body.appendChild(el);
      // Re-route the terminal: limiter → media element (via the stream), not → device.
      try {
        this.limiter.disconnect(this.ctx.destination);
      } catch {
        /* wasn't connected (already bridged) — ignore */
      }
      this.limiter.connect(dest);
      this.streamDest = dest;
      this.keepAlive = el;
      this.bgAudioOn = true;
      void el.play().catch(() => this.disableBackgroundAudio()); // fail-safe revert
    } catch {
      this.disableBackgroundAudio();
    }
  }

  /** Tear the bridge down and go back to plain ctx.destination output (the fail-safe,
   *  and the desktop path). */
  disableBackgroundAudio(): void {
    if (this.streamDest) {
      try {
        this.limiter.disconnect(this.streamDest);
      } catch {
        /* ignore */
      }
    }
    try {
      this.limiter.connect(this.ctx.destination);
    } catch {
      /* already connected — ignore */
    }
    if (this.keepAlive) {
      try {
        this.keepAlive.pause();
        this.keepAlive.srcObject = null;
        this.keepAlive.remove();
      } catch {
        /* ignore */
      }
    }
    this.keepAlive = null;
    this.streamDest = null;
    this.bgAudioOn = false;
  }

  /** Wake the output after a backgrounding / lock / route change: resume the context
   *  AND re-play the keep-alive element (iOS pauses it on an interruption). Call on
   *  return-to-foreground and on audio-route changes so the sound doesn't stay dead. */
  resumeOutput(): void {
    if (this.outputHeld) return; // a replay is holding for a track (holdOutput)
    // Any non-running state, not just "suspended": iOS Safari parks the context in a
    // non-standard "interrupted" state on a phone call / Siri / another app grabbing the
    // audio session, and resume() is the documented recovery from it.
    if (this.ctx.state !== "running") void this.ctx.resume();
    const el = this.keepAlive;
    if (el && el.paused) void el.play().catch(() => {});
  }

  deck(id: "A" | "B"): Deck {
    return id === "A" ? this.deckA : this.deckB;
  }

  // ---- beat-sync state machine -------------------------------------------------
  // SYNC is a persistent TOGGLE, not a one-shot. The relationship is DIRECTIONAL:
  // one SLAVE follows one MASTER (the other deck). `slaveId` is the single source of
  // truth — master = the other deck, null = no sync — so the configuration is always
  // valid by construction (the "gate": at most one master + one slave, or neither).
  // While engaged the slave's tempo tracks the master's continuously; nudging the
  // slave's own tempo releases the lock.
  private slaveId: DeckId | null = null;
  private propagating = false; // guards the master→slave tempo echo from recursing
  private syncCorrectTimer: ReturnType<typeof setInterval> | null = null;
  private static readonly SYNC_TICK_MS = SYNC_TICK_MS; // phase-lock poll period (syncLoop.ts: shared with Settings ▸ Sync pull)
  /** Default P-gain: rate trim per beat of phase error (gentle, ~8 s time constant). Overridable —
   *  see settings.syncPhaseGain and setSyncPhaseGain; the measurement is recorded beside the setting. */
  private static readonly SYNC_PHASE_K = SYNC_PHASE_K;
  private syncPhaseK = AudioEngine.SYNC_PHASE_K;
  /** How hard SYNC pulls a deck back onto the beat. Clamped to a range that is measured, not
   *  guessed: below the shipped value the loop is slower than the eleven seconds already reported as
   *  too slow, and above 0.30 the rate trim it commands is a plainly audible pitch move. */
  setSyncPhaseGain(k: number) {
    this.syncPhaseK = Number.isFinite(k) ? Math.max(0.02, Math.min(0.3, k)) : AudioEngine.SYNC_PHASE_K;
  }
  private static readonly SYNC_INTEGRAL_K = SYNC_INTEGRAL_K; // I-gain: nulls the residual steady-state offset a P-only loop leaves; slow + well-damped (ζ≈0.7) so it tightens inaudibly, no breathing
  private static readonly SYNC_FF_SMOOTH = 0.25; // one-pole smoothing on the rubato feed-forward (~0.28 s @ 80 ms tick) so the rate never STEPS as the beat window advances
  private syncIntegral = 0; // PI accumulator (reset on engage / track change / pause)
  private syncFF = 0; // smoothed rubato feed-forward (master local-tempo dev − slave's); reset with the integral
  private commandedRamp = false; // a Smart Fader throw / AutoMixer transition is actively driving a deck's tempo OFF its grid → suppress the grid-rubato feed-forward (which assumes the master follows its own grid; a commanded ramp doesn't, so the two fought and the pair couldn't settle)
  private syncFoldFactor: number | null = null; // octave factor (target/masterEff, a power of 2) LOCKED for the WHOLE sync session (any driver — a commanded ramp OR a plain manual tempo-fader drag) so a masterEff sweep across slaveBpm/√2 can't flip the slave an octave mid-move (the 87→174 jump); captured on the session's first matchSlaveTempo, reset at every engage/re-align/ramp boundary
  // Live phase-lock telemetry (Settings ▸ Debug). `fold` is the grid-beat-frequency ratio
  // slave/master: ~1 = locked; ~2 or ~0.5 = the half/double DENSITY chase (err can never settle).
  // `saturated` = the requested trim exceeded the ±clamp (rubato the loop can't follow).
  private syncDiagState: SyncDiag = { active: false, slave: null, masterBpm: null, slaveBpm: null, fold: null, errBeats: null, trim: null, feedFwd: null, saturated: false };
  /** ★ THE RESIDENT AUDIO BILL, REPORTED RATHER THAN COMPUTED IN AN ARGUMENT. The operator reports
   *  iOS crashing on large tracks; nothing could say what was actually resident when it happened,
   *  so the number was being derived from arithmetic in messages. This writes it into the flight
   *  recorder on every load, next to the decode-crash guard's own record, and the two together
   *  reconstruct the ceiling from two independent observations.
   *
   *  `cached` is deliberately NOT added into the total: a cached entry is the same AudioBuffer a
   *  deck plays from, so for a loaded track it is not additional memory and evicting it frees
   *  nothing. It is reported beside the total so the difference is visible instead of assumed. */
  audioResident(): { mixA: number; mixB: number; stemsA: number; stemsB: number; cached: number; total: number } {
    const mixA = this.deckA.mixBytes;
    const mixB = this.deckB.mixBytes;
    const stemsA = this.deckA.stemBytes;
    const stemsB = this.deckB.stemBytes;
    return { mixA, mixB, stemsA, stemsB, cached: cachedBytes(), total: mixA + mixB + stemsA + stemsB };
  }
  /** Write the bill to the ring. Called at each load, so a crash has a number before it. */
  reportAudioResident(where: string): void {
    event("audio-resident", { where, ...this.audioResident() });
  }

  get syncDiag(): SyncDiag {
    return this.syncDiagState;
  }
  private idleSyncDiag(slave: DeckId | null): SyncDiag {
    return { active: false, slave, masterBpm: null, slaveBpm: null, fold: null, errBeats: null, trim: null, feedFwd: null, saturated: false };
  }

  private get masterId(): DeckId | null {
    return this.slaveId == null ? null : other(this.slaveId);
  }

  /** "off" | "master" | "slave" for a deck — what the UI lights the SYNC button on. */
  syncRole(id: DeckId): SyncRole {
    if (this.slaveId == null) return "off";
    return id === this.slaveId ? "slave" : "master";
  }
  get synced(): boolean {
    return this.slaveId != null;
  }

  /** ★ A NUDGE ON THE FOLLOWER HOLDS (operator, 2026-11-15: lining decks up "and finesse them into
   *  place using the outer jog wheels"; chose the CDJ rule). Turning the follower's ring used to
   *  pause the phase lock and then, the moment the hand left, pull the deck straight back onto the
   *  grid: a hand nudge could not stick while SYNC was on. Now the first bend of the follower drops
   *  the pair to TEMPO-only sync, as a CDJ does ("Beat Sync turns off and only the BPM
   *  synchronizes"): tempos stay matched, the phase you nudged into stays put. SYNC on the follower
   *  then re-locks the beat (relockPhase) instead of releasing. */
  private phaseFree = false;
  get syncPhaseFree(): boolean {
    return this.phaseFree && this.slaveId != null;
  }
  /** Re-lock the beat after a nudge: align the follower to the nearest beat again and resume the
   *  phase lock. A no-op unless the pair is synced. */
  relockPhase() {
    if (this.slaveId == null) return;
    this.alignSeek = null;
    this.phaseFree = false;
    this.alignSlave();
    this.writeRoles();
    event("sync.relock", { deck: this.slaveId });
  }
  private writeRoles() {
    if (this.slaveId == null) this.phaseFree = false;
    this.deckA.syncRole = this.syncRole("A");
    this.deckB.syncRole = this.syncRole("B");
    this.deckA.syncPhaseFree = this.phaseFree && this.slaveId === "A";
    this.deckB.syncPhaseFree = this.phaseFree && this.slaveId === "B";
    // Releasing sync (or losing a grid) must drop any residual phase-lock trim so the
    // freed deck returns to its exact set tempo.
    if (this.slaveId == null) {
      this.deckA.setSyncTrim(0);
      this.deckB.setSyncTrim(0);
      this.syncIntegral = 0; // sync released → forget the accumulated phase correction
      this.syncFF = 0; // …and the rubato feed-forward
    }
  }

  // Continuous phase-lock for the SYNC pair. matchSlaveTempo keeps the AVERAGE tempos
  // equal, but the best-fit BPM is rounded (0.01) and dynamic beatgrids waver, so the
  // beat phase slides over minutes — the decks drift apart. Each tick we measure the
  // slave→master beat-phase error and ride a tiny rate trim (a first-order loop) that
  // eases it to zero, so they stay locked indefinitely. Skipped whenever the user owns
  // the slave's motion (jog / ear-bend) or a loop is deliberately offsetting the phase.
  private phaseCorrect() {
    const sid = this.slaveId;
    if (sid == null) {
      this.syncDiagState = this.idleSyncDiag(null);
      return;
    }
    const slave = this.deck(sid);
    const master = this.deck(other(sid));
    const sg = slave.beatgrid;
    const mg = master.beatgrid;
    if (!sg || !mg) {
      // ★ No grid to lock to (a deck mid-load, a track not analysed yet): the follower plays at the
      // matched tempo. Returning with the last trim still applied walked it off by that trim for as
      // long as the analysis took (operator, 2026-11-18: "lock and sync fails on edge cases").
      slave.setSyncTrim(0);
      this.syncIntegral = 0;
      this.syncFF = 0;
      this.syncDiagState = this.idleSyncDiag(sid);
      return;
    }
    // ★ A FOLLOWING DECK IS GOVERNED BY THE ANCHOR'S TICK, NOT BY THIS LOOP (operator, 2026-11-11:
    // session sync audit). A received `sync` now gives a guest's engine the REAL role, so this loop
    // would otherwise run on a deck whose rate and position the anchor's tick already set. Its trim
    // is inert there (Deck.effRate ignores _syncTrim while a follow rate is set), but the hand-off
    // below is not: a guest would re-assign roles and re-tune the new leader on its own clock. The
    // anchor runs the loop and its hand-off crosses as intents (onRolesAuto), so a follower skips.
    if (slave.tickFollowing || master.tickFollowing) {
      slave.setSyncTrim(0);
      this.syncDiagState = this.idleSyncDiag(sid);
      return;
    }
    // ★ MASTER FOLLOWS THE MUSIC. The follower playing on its own while the master has stopped is
    // the normal shape of a mix: the outgoing track ended or was paused, and the deck now playing
    // out is the follower. Leaving the master role on the stopped deck meant its next tempo move
    // or its next track (reassertSync) re-tuned and re-seeked the LIVE deck. So the role passes to
    // the deck that is playing, and the stopped one becomes the follower (its tempo matches the live
    // deck; play() starts it in phase). A scratch or motor ramp on the master is not a stop.
    if (slave.playing && !master.playing && !master.jogging && !this.commandedRamp) {
      this.handMasterTo(sid);
      return;
    }
    if (!slave.playing || !master.playing) {
      slave.setSyncTrim(0); // nothing to lock to while stopped
      this.syncIntegral = 0; // start the integral fresh on resume (don't carry a stale offset)
      this.syncFF = 0; // and the feed-forward — re-tracks from the resume position
      this.syncDiagState = this.idleSyncDiag(sid);
      return;
    }
    // The follower's ring turning is the hand taking the phase: from here the pair is tempo-only.
    if (slave.bending && !this.phaseFree) {
      this.phaseFree = true;
      this.syncIntegral = 0;
      this.writeRoles();
      event("sync.phaseFree", { deck: sid });
    }
    // The MASTER under a hand (scratch, platter, nudge) has no phase worth following, and the trim
    // the follower last had would walk it the whole time; it holds the matched tempo instead and the
    // lock picks up from wherever the master lands. The follower under a hand keeps its trim: the
    // hand owns its sound, and phaseFree above has already handed the phase to it.
    if (master.jogging || master.bending) {
      slave.setSyncTrim(0);
      this.syncIntegral = 0;
      return;
    }
    if (slave.jogging || slave.bending) return; // keep last diag + integral
    // A loop of whole beats keeps the phase across its wrap and the lock carries on through it; one
    // that does not (a roll of a fraction of a beat, an IN/OUT off the grid) holds the matched tempo
    // with no trim, instead of the stale trim it used to keep (syncLoop.loopKeepsPhase).
    if (!loopKeepsPhase(sg, slave.loop) || !loopKeepsPhase(mg, master.loop)) {
      slave.setSyncTrim(0);
      this.syncIntegral = 0;
      this.syncFF = 0;
      return;
    }
    // fold = ratio of the two grids' beat frequencies (effRate·bpm). ~1 = locked; ~2 / ~0.5 = a
    // half/double DENSITY gap. commonPhaseError folds the phase onto the audible beat so the gap
    // can't make the error cycle at 2× (the chase that never settled).
    const fold = mg.bpm && master.rate ? (slave.rate * sg.bpm) / (master.rate * mg.bpm) : null;
    const err = commonPhaseError(beatPhase(sg, slave.position()), beatPhase(mg, master.position()), fold);
    // A big discontinuity (a seek, a re-acquire) means the integral's accumulation is stale — drop
    // it and let the P term re-acquire, then the integral rebuilds from the new phase.
    if (Math.abs(err) > 0.4) this.syncIntegral = 0;
    // RUBATO FEED-FORWARD: how much faster/slower the MASTER's beats run locally (vs its grid
    // average), minus the SLAVE's own local rubato → the fractional rate the slave needs just to
    // TRACK the tempo, before any phase correction. Anticipating it (feed-forward) beats chasing it
    // (the PI would always lag a moving tempo). Smoothed so the rate never steps as the window moves.
    // A COMMANDED tempo ramp (Smart Fader throw / AutoMixer transition) drives the master OFF its
    // grid, so the grid-rubato feed-forward predicts a wobble that isn't the real motion — it fought
    // the ramp and the pair couldn't settle. During a ramp, drop the feed-forward and let the PI
    // phase-lock track the commanded motion with the full trim headroom (the pre-feed-forward
    // behaviour Smart Fader was built on, now with the wider ±SYNC_TRIM_MAX clamp).
    if (this.commandedRamp) {
      this.syncFF = 0;
    } else {
      const ffTarget = localTempoDev(mg, master.position()) - localTempoDev(sg, slave.position());
      this.syncFF += AudioEngine.SYNC_FF_SMOOTH * (ffTarget - this.syncFF);
    }
    const ff = Math.max(-Deck.SYNC_TRIM_MAX, Math.min(Deck.SYNC_TRIM_MAX, this.syncFF));
    if (this.phaseFree) {
      // Tempo-only: keep riding the grids' local tempo (the feed-forward is tempo, not phase), and
      // leave the phase where the hand put it.
      slave.setSyncTrim(ff);
      this.syncDiagState = { active: true, slave: sid, masterBpm: mg.bpm, slaveBpm: sg.bpm, fold, errBeats: err, trim: slave.syncTrim, feedFwd: ff, saturated: false };
      return;
    }
    // The PI cleans up residual phase within whatever headroom the feed-forward leaves — so the
    // integral's anti-windup sees the true remaining budget and never winds up behind a saturated ff.
    const headroom = Math.max(0, Deck.SYNC_TRIM_MAX - Math.abs(ff));
    const pi = piTrim({
      err,
      integral: this.syncIntegral,
      dt: AudioEngine.SYNC_TICK_MS / 1000,
      kp: this.syncPhaseK,
      ki: AudioEngine.SYNC_INTEGRAL_K,
      clamp: headroom,
    });
    this.syncIntegral = pi.integral;
    slave.setSyncTrim(ff + pi.trim); // feed-forward tempo + feedback phase; setSyncTrim re-clamps as a guard
    // saturated = even ±SYNC_TRIM_MAX can't cover the feed-forward + phase demand (extreme rubato).
    this.syncDiagState = {
      active: true,
      slave: sid,
      masterBpm: mg.bpm,
      slaveBpm: sg.bpm,
      fold,
      errBeats: err,
      trim: slave.syncTrim,
      feedFwd: ff,
      saturated: Math.abs(this.syncFF + pi.raw) - Deck.SYNC_TRIM_MAX > 1e-6,
    };
    // Trace only when the loop is STRUGGLING (trim saturated, or a big residual phase error) —
    // the "tries to sync but can't settle" signature — so this per-tick path stays quiet otherwise.
    if (this.syncDiagState.saturated || Math.abs(err) > 0.25)
      trace("sync.pc", { slave: sid, err: +err.toFixed(3), fold: fold == null ? null : +fold.toFixed(3), ff: +ff.toFixed(4), trim: +slave.syncTrim.toFixed(4), sat: this.syncDiagState.saturated, cmd: this.commandedRamp });
  }

  /** Which deck is the SYNC slave (null = off) — the absolute setpoint to send over a
   *  session so a peer can mirror the button without a non-idempotent toggle. */
  get syncSlave(): DeckId | null {
    return this.slaveId;
  }
  /** ★ A PEER'S SYNC ROLE, TAKEN FOR REAL (operator, 2026-11-11: session sync audit). This used to be
   *  `mirrorSyncDisplay`: it lit the button and left `slaveId` null, so the next press here read the
   *  ENGINE ("off"), engaged instead of releasing, and its tempo intent released the sender — both
   *  ends inverted. Now the receiver holds the same role a local press would give it: the follower
   *  tempo-matches its leader and later leader moves re-match it. What it does NOT do is the
   *  phase-align SEEK: positions come from the sender's explicit seek (syncStateIntents), so two
   *  devices never each pick their own alignment. Idempotent, so a republished snapshot is free.
   *  On a following device this is harmless by construction: Deck.effRate runs at the anchor's tick
   *  rate (ignoring _rate and _syncTrim), and phaseCorrect skips following decks. */
  applySyncRole(slave: DeckId | null) {
    if (slave === this.slaveId) return;
    this.alignSeek = null;
    this.slaveId = slave;
    if (slave != null) {
      this.syncFoldFactor = null;
      this.matchSlaveTempo();
      this.deck(slave).setSyncTrim(0);
      this.syncIntegral = 0;
      this.syncFF = 0;
    }
    this.writeRoles();
  }

  /** Apply a REMOTE tempo setpoint. On the deck that is this engine's sync FOLLOWER the shared rule
   *  (syncRoles.isRoleEcho) decides whether it is the lock's own echo — applied without releasing —
   *  or a hand on the other device's fader, which releases here exactly as it did there. */
  applyRemoteTempo(id: DeckId, pct: number, follow?: boolean) {
    const deck = this.deck(id);
    if (isRoleEcho({ isFollower: this.slaveId === id, current: deck.tempo, incoming: pct, follow, eps: SYNC_ECHO_TEMPO_EPS })) {
      this.propagating = true;
      deck.setTempo(pct);
      this.propagating = false;
      return;
    }
    this.remoteWrite = true;
    try {
      deck.setTempo(pct);
    } finally {
      this.remoteWrite = false;
    }
  }

  /** Apply a REMOTE pitch setpoint — KEY's twin of applyRemoteTempo (integer semitones, so equal
   *  means equal). */
  applyRemotePitch(id: DeckId, semis: number, follow?: boolean) {
    const deck = this.deck(id);
    if (isRoleEcho({ isFollower: this.keySlaveId === id, current: deck.pitch, incoming: semis, follow, eps: 0 })) {
      this.keyPropagating = true;
      deck.setPitch(semis);
      this.keyPropagating = false;
      return;
    }
    this.remoteWrite = true;
    try {
      deck.setPitch(semis);
    } finally {
      this.remoteWrite = false;
    }
  }

  /** Run `fn` with the role hooks held: tempo/pitch writes inside it neither release a lock nor
   *  re-match a follower. For restoring an AUTHORITATIVE board (a snapshot carries the roles and
   *  every deck's tempo/pitch together, so each value is already the answer). */
  withRolesHeld<T>(fn: () => T): T {
    const p = this.propagating;
    const k = this.keyPropagating;
    this.propagating = true;
    this.keyPropagating = true;
    try {
      return fn();
    } finally {
      this.propagating = p;
      this.keyPropagating = k;
    }
  }

  /** ★ ROLE CHANGES NOBODY PRESSED (operator, 2026-11-11: session sync audit). The automatic
   *  hand-off (handMasterTo), a re-assert after a load, a release by a tempo/pitch move: all change
   *  roles on this engine without a button, and so without an intent — guests' MASTER label went
   *  stale. App listens here and, when this device is the anchor, sends the resulting state. */
  onRolesAuto?: (what: "sync" | "key", cause: AutoRoleCause) => void;
  /** True while a PEER's tempo/pitch is being written (applyRemoteTempo/Pitch), so a release it
   *  causes is reported as remote (syncRoles.shouldAnnounceAutoRole). */
  private remoteWrite = false;
  /** The follower was re-matched to its leader (every leader tempo move). App rate-limits this into
   *  `follow` tempo intents on the anchor (syncRoles.FollowTempoGate). */
  onFollowTempo?: (id: DeckId, pct: number) => void;
  /** Where the last engage/re-align put the follower, if it moved it — consumed by whoever emits the
   *  role change, so the far side lands on the same phase instead of being yanked by the tick. */
  private alignSeek: { deck: DeckId; pos: number } | null = null;
  takeAlignSeek(): { deck: DeckId; pos: number } | null {
    const a = this.alignSeek;
    this.alignSeek = null;
    return a;
  }

  /**
   * SYNC toggle. The gate, by current role of `id`:
   *   off    → `id` becomes SLAVE following the other (which becomes MASTER); align.
   *   slave  → release the pair (both off).
   *   master → flip direction: `id` becomes SLAVE following the other; align.
   * Engaging needs both decks analysed + a buffer, else it's a no-op (nothing to
   * lock to) so the button never lights on an un-syncable pair.
   */
  toggleSync(id: DeckId) {
    this.alignSeek = null; // only THIS press's alignment may be reported (takeAlignSeek)
    if (this.syncRole(id) === "slave") {
      this.slaveId = null; // toggle off
    } else {
      const me = this.deck(id);
      const them = this.deck(other(id));
      if (!me.beatgrid || !them.beatgrid || !me.isLoaded) return; // not `buffer`: see Deck.isLoaded
      this.slaveId = id; // engage / flip: `id` follows the other
      this.alignSlave();
    }
    this.writeRoles();
  }

  /** Make `id` the MASTER of the pair (the other deck follows it), matching the follower's tempo
   *  without moving either deck's position: the follower is stopped, and play() aligns its phase. */
  private handMasterTo(id: DeckId) {
    if (this.slaveId == null || this.masterId === id) return;
    trace("sync.handoff", { master: id });
    this.slaveId = other(id);
    this.phaseFree = false; // a new pair starts beat-locked
    this.syncFoldFactor = null;
    this.syncIntegral = 0;
    this.syncFF = 0;
    // The new master is the LIVE deck: fold its phase-lock trim into its tempo so its sounding rate
    // does not move by a hair (dropping the trim alone would be an audible pitch blip).
    const m = this.deck(id);
    const eff = m.rate * (1 + m.syncTrim);
    this.propagating = true;
    m.setTempo((eff - 1) * 100);
    m.setSyncTrim(0);
    this.propagating = false;
    this.matchSlaveTempo();
    this.writeRoles();
    this.onRolesAuto?.("sync", { kind: "handoff", remote: false }); // nobody pressed this: say so (the anchor sends it)
  }

  /** Release the pair (both off) without touching either deck's tempo. */
  releaseSync() {
    this.alignSeek = null;
    if (this.slaveId == null) return;
    this.slaveId = null;
    this.writeRoles();
  }

  /** Match only the slave's TEMPO to the master's effective BPM (half/double folded).
   *  Used both on engage and on every master tempo change (continuous follow). */
  private matchSlaveTempo() {
    const sid = this.slaveId;
    if (sid == null) return;
    const slave = this.deck(sid);
    const master = this.deck(other(sid));
    const sg = slave.beatgrid;
    const mg = master.beatgrid;
    if (!sg || !mg) return;
    // Fold the master's BPM into the slave's tempo octave. Re-folding fresh on every call flips the
    // fold an octave the instant masterEff crosses slaveBpm/√2 — that's the "jumps up" bug (target
    // 174→348 / 87→174, the slave's tempo doubling in one step). This was originally only guarded
    // during a COMMANDED ramp (Smart Fader / auto-mix), but the same crossing can happen from a
    // perfectly ordinary manual tempo-fader drag on the master while SYNC is engaged — nothing about
    // a plain drag makes it immune to walking across the boundary, and un-gated it hit the exact same
    // octave-jump discontinuity (reported as "desync when a tempo shift is at play"). So the octave
    // factor is now held for the WHOLE sync session, not just a ramp: captured on the first
    // matchSlaveTempo after each engage/re-align/ramp-boundary (syncFoldFactor reset to null there)
    // and reused after, so the slave sweeps continuously with the master (still an exact octave apart
    // → phase holds) regardless of what's driving the master's tempo. slaveFoldTarget returns null on
    // a degenerate 0/NaN grid (the raw while-loop here used to hang the thread).
    const masterEff = master.effectiveBpm ?? mg.bpm;
    const fold = slaveFoldTarget(masterEff, sg.bpm, this.syncFoldFactor);
    if (fold == null) return;
    this.syncFoldFactor = fold.factor; // lock/refresh the held octave for the rest of the session
    const target = fold.target;
    const slavePct = (target / sg.bpm - 1) * 100;
    trace("sync.match", { slave: sid, mEff: +masterEff.toFixed(1), sBpm: +sg.bpm.toFixed(1), fold: +target.toFixed(1), fac: +fold.factor.toFixed(3), sPct: +slavePct.toFixed(2), cmd: this.commandedRamp });
    this.propagating = true; // this setTempo is the echo — don't let it release sync
    slave.setTempo(slavePct);
    this.propagating = false;
    this.onFollowTempo?.(sid, slavePct);
  }

  /** Where deck `id` should start so it is in phase with the other deck of the SYNC pair (see
   *  syncAlign.ts). Unchanged unless: SYNC is engaged, the OTHER deck is playing, both have grids,
   *  and neither is in a loop (a loop deliberately offsets the phase, as in phaseCorrect). Applies to
   *  either deck: the master started under a playing follower lines up with the follower. */
  private syncedStart(id: DeckId, pos: number): number {
    if (this.slaveId == null) return pos;
    const me = this.deck(id);
    const them = this.deck(other(id));
    if (!them.playing || !me.beatgrid || !them.beatgrid) return pos;
    if (me.loop?.active || them.loop?.active) return pos;
    const selfSide = { grid: me.beatgrid, pos, rate: me.rate };
    const otherSide = { grid: them.beatgrid, pos: them.position(), rate: them.rate };
    // A deck STARTING lines up its bar (syncAlign.barAlignedStart); a jump on a deck already playing
    // only its beat, so a hot cue or a beat jump never moves further than half a beat.
    const next = (!me.playing ? barAlignedStart(selfSide, otherSide) : null) ?? phaseAlignedStart(selfSide, otherSide);
    if (next !== pos) this.syncIntegral = 0; // a fresh, already-aligned start: the PI starts from zero
    // An EVENT, not a trace: a synced start that lands off the beat is the thing a debug report needs.
    event("sync.start", { deck: id, from: +pos.toFixed(3), to: +next.toFixed(3) });
    return next;
  }

  /** Tempo-match + phase-align the slave to its master (on engage / re-sync). */
  private alignSlave() {
    const sid = this.slaveId;
    if (sid == null) return;
    this.phaseFree = false; // a fresh engage or re-align locks the beat again
    const slave = this.deck(sid);
    const master = this.deck(other(sid));
    const sg = slave.beatgrid;
    const mg = master.beatgrid;
    if (!sg || !mg || !slave.isLoaded) return; // not `buffer`: a deck with stems has released it
    this.syncFoldFactor = null; // fresh engage / re-arm (roles may have swapped) → re-capture the octave
    this.matchSlaveTempo();
    slave.setSyncTrim(0); // start the lock from zero; the corrector takes over from here
    this.syncIntegral = 0; // fresh engage / re-align → start the PI integral from zero
    this.syncFF = 0; // …and the rubato feed-forward

    // (A stopped follower is still placed here, bar-aligned: the auto-mixer and Smart Fader engage
    // and press play in the same moment and rely on this for phrase alignment. play() then re-checks
    // the BEAT phase at the real start, which is what a manual engage-then-play-later needs.)
    // ★ A PLAYING FOLLOWER LOCKS TO THE NEAREST BEAT (operator, 2026-11-10: "when i sync beats there
    // is a huge jump skip ahead in time interrupting the flow instead of just locking to the nearest
    // beat"). Bar-level alignment moves up to HALF A BAR (~0.9 s at 128 bpm): fine for a deck no one
    // hears yet, a skip in the music for one that is playing. A live deck moves at most half a beat
    // (phaseAlignedStart, half/double-time aware), and not at all against a stopped master.
    if (slave.playing) {
      if (!master.playing) return;
      const pos = slave.position();
      const next = phaseAlignedStart({ grid: sg, pos, rate: slave.rate }, { grid: mg, pos: master.position(), rate: master.rate });
      if (Math.abs(next - pos) > 1e-4) {
        slave.seek(next);
        this.alignSeek = { deck: sid, pos: next };
      }
      event("sync.engage", { deck: sid, live: true, moveMs: Math.round((next - pos) * 1000) });
      return;
    }
    // Phase align: bar-level when both downbeats are known (the two "1"s land
    // together — a phrase-tight mix), else per-beat. Minimal move (wrap to nearest).
    if (sg.downbeat != null && mg.downbeat != null) {
      const oFrac = barPhase(mg, master.position());
      const bar = barAnchor(sg, slave.position());
      let target = bar.start + oFrac * bar.length;
      const pos = slave.position();
      if (target - pos > bar.length / 2) target -= bar.length;
      else if (pos - target > bar.length / 2) target += bar.length;
      // ★ BEFORE THE TOP OF THE TRACK IS NOT A PLACE (operator, 2026-11-15: decks that will not line
      // up). A deck parked at 0 found its nearest in-phase point a fraction of a bar BEHIND the
      // start; seek() clamped it to 0, so it started off the beat and the slow lock had to drag it
      // in. The next in-phase point forward is just as in phase.
      while (target < 0) target += bar.length;
      slave.seek(target);
      this.alignSeek = { deck: sid, pos: slave.position() };
    } else {
      const oFrac = beatPhase(mg, master.position());
      const sBeat = nearestBeat(sg, slave.position());
      const interval = beatTimeOffset(sg, sBeat, 1) - sBeat || sg.interval;
      slave.seek(sBeat + oFrac * interval);
      this.alignSeek = { deck: sid, pos: slave.position() };
    }
  }

  /** Signal that a COMMANDED tempo ramp (Smart Fader throw / AutoMixer transition) is driving a
   *  deck's tempo off its grid, so the SYNC phase-lock drops its grid-rubato feed-forward (which
   *  assumes the master follows its own grid) and tracks the commanded motion with pure phase
   *  correction + the full trim headroom. Off → re-acquire the feed-forward from zero. */
  setCommandedRamp(on: boolean) {
    this.commandedRamp = on;
    this.syncFoldFactor = null; // a ramp boundary → re-capture the locked octave on the next match
    if (!on) this.syncFF = 0;
  }

  // Deck tempo hook: master moves → slave follows; the user moving the SLAVE's own
  // tempo means they're taking it off the leash, so release the lock.
  private onDeckTempo(id: DeckId) {
    if (this.propagating || this.slaveId == null) return;
    if (id === this.slaveId) {
      this.slaveId = null;
      this.writeRoles();
      this.onRolesAuto?.("sync", { kind: "release", remote: this.remoteWrite }); // released by a tempo move (here, or a peer's fader): say so
    } else {
      this.matchSlaveTempo();
    }
  }

  /** Re-assert the lock after a deck in the pair loads a new track (grid changed). */
  reassertSync(id: DeckId) {
    if (this.slaveId == null || (id !== this.slaveId && id !== this.masterId)) return;
    this.alignSeek = null;
    // The MASTER deck took a new track while the follower plays out: the follower is the music now.
    // Re-aligning the old way re-tuned and re-seeked the LIVE deck to a track nobody can hear yet.
    // Pass the master role to the live deck; the new track follows it (see handMasterTo).
    if (id === this.masterId && this.deck(this.slaveId).playing && !this.deck(id).playing && this.deck(this.slaveId).beatgrid && this.deck(id).beatgrid) {
      this.handMasterTo(this.slaveId);
      return;
    }
    if (!this.deck(this.slaveId).beatgrid) {
      this.slaveId = null; // slave lost its grid → can't follow
    } else {
      this.alignSlave();
    }
    this.writeRoles();
    this.onRolesAuto?.("sync", { kind: "reassert", remote: false }); // a load re-aligned (or dropped) the pair: the anchor sends the result
  }

  // ---- key-lock state machine --------------------------------------------------
  // KEY is the harmonic twin of SYNC: a persistent directional master/slave TOGGLE
  // (same gate, separate from tempo sync — you can lock key without locking tempo).
  // The slave is pitch-shifted by the SMALLEST move that makes it harmonically
  // COMPATIBLE with the master (Camelot-aware, mode-aware), not forced onto an exact
  // tonic; while locked the slave follows the master's key, and moving the slave's
  // own key (or releasing) un-shifts it back to the track's own pitch.
  private keySlaveId: DeckId | null = null;
  private keyPropagating = false;

  private get keyMasterId(): DeckId | null {
    return this.keySlaveId == null ? null : other(this.keySlaveId);
  }

  keyRole(id: DeckId): SyncRole {
    if (this.keySlaveId == null) return "off";
    return id === this.keySlaveId ? "slave" : "master";
  }
  get keyLocked(): boolean {
    return this.keySlaveId != null;
  }

  private writeKeyRoles() {
    this.deckA.keyRole = this.keyRole("A");
    this.deckB.keyRole = this.keyRole("B");
  }

  /** Which deck is the KEY slave (null = off) — absolute setpoint for the session. */
  get keySlave(): DeckId | null {
    return this.keySlaveId;
  }
  /** A peer's KEY role, taken for real — the twin of applySyncRole (was `mirrorKeyDisplay`, which
   *  lit the button only and inverted the next press; operator, 2026-11-11: session sync audit).
   *  Exactly what a local press does, minus the broadcast: engaging shifts the follower to a key
   *  compatible with its leader; releasing returns the old follower to its own key; a flip leaves
   *  the old follower's shift alone (toggleKey on a master does the same). */
  applyKeyRole(slave: DeckId | null) {
    const prev = this.keySlaveId;
    if (slave === prev) return;
    this.keySlaveId = slave;
    if (slave == null && prev != null) {
      this.keyPropagating = true;
      this.deck(prev).setPitch(0);
      this.keyPropagating = false;
    } else if (slave != null) {
      this.matchKeyToMaster();
    }
    this.writeKeyRoles();
  }

  /** KEY toggle. off → become key-SLAVE, smart-shifted to a key compatible with the
   *  other (= MASTER); slave → release (un-shift to the track's own key); master →
   *  flip direction. No-op to engage until both decks have a detected key. */
  toggleKey(id: DeckId) {
    if (this.keyRole(id) === "slave") {
      this.keySlaveId = null;
      this.keyPropagating = true;
      this.deck(id).setPitch(0); // release → back to the original key
      this.keyPropagating = false;
    } else {
      const me = this.deck(id);
      const them = this.deck(other(id));
      if (!me.key || !them.key) return;
      this.keySlaveId = id;
      this.matchKeyToMaster();
    }
    this.writeKeyRoles();
  }

  /** Smart-shift the slave to a key harmonically compatible with the master's
   *  CURRENT (pitch-shifted) key. Runs on engage and on every master key change. */
  private matchKeyToMaster() {
    const sid = this.keySlaveId;
    if (sid == null) return;
    const slave = this.deck(sid);
    const masterKey = this.deck(other(sid)).effectiveKey;
    if (!slave.key || !masterKey) return;
    const shift = smartKeyShift(slave.key, masterKey, 12);
    this.keyPropagating = true;
    slave.setPitch(shift);
    this.keyPropagating = false;
  }
  /** A deck's key shift changed, from anywhere: a KEY match (engage, reload, the master's key moving),
   *  its release, AUTO's own key match and its reset at the end of a mix, a session peer. App: redraw,
   *  so that deck's KEY readout shows it (operator, 2026-11-25: "key match does not show the pitch
   *  knob changing" — the readout only redrew when a press happened to refresh the app). */
  onPitchShown?: (id: DeckId) => void;

  // Deck pitch hook: master key moves → slave re-matches; the user moving the
  // SLAVE's own key takes it off the leash → release the lock.
  private onDeckPitch(id: DeckId) {
    this.onPitchShown?.(id);
    if (this.keyPropagating || this.keySlaveId == null) return;
    if (id === this.keySlaveId) {
      this.keySlaveId = null;
      this.writeKeyRoles();
      this.onRolesAuto?.("key", { kind: "release", remote: this.remoteWrite });
    } else {
      this.matchKeyToMaster();
    }
  }

  /** Re-assert the key lock after a deck in the pair loads a new track. */
  reassertKey(id: DeckId) {
    if (this.keySlaveId == null || (id !== this.keySlaveId && id !== this.keyMasterId)) return;
    if (!this.deck(this.keySlaveId).key) {
      this.keySlaveId = null;
    } else {
      this.matchKeyToMaster();
    }
    this.writeKeyRoles();
    this.onRolesAuto?.("key", { kind: "reassert", remote: false });
  }

  /** position in [-1, 1]: -1 = full A, 0 = both, +1 = full B. Smoothed with a short time
   *  constant so a stepped value stream (a broadcast LISTENER gets the crossfade coalesced
   *  to ~20Hz — see the room digest roll-up) glides instead of zippering. 15ms is below the
   *  perceptual threshold, so a local DJ's own fader feels instant. */
  setCrossfade(position: number) {
    const g = crossfadeGains(position);
    const t = this.ctx.currentTime;
    this.xfadeA.gain.setTargetAtTime(g.A, t, 0.015);
    this.xfadeB.gain.setTargetAtTime(g.B, t, 0.015);
  }

  // Master output is two independent things multiplied: the DJ's own volume fader (_masterVol,
  // unity = 1) and the session mute (_masterMuted — a joined listener who turned their own audio
  // off). Kept apart so un-muting restores the set level instead of slamming back to a hard 1.
  private _masterVol = 1;
  private _masterMuted = false;
  setMasterVolume(v: number) {
    this._masterVol = Math.max(0, Math.min(1, v));
    this.applyMaster();
  }
  get masterVolume() {
    return this._masterVol;
  }
  /** Trim applied BEFORE the limiter (0 = unity, negative = headroom). See masterHeadroom.ts for
   *  the measurement that motivates it. Ramped, because a step in a live master is a click. */
  setMasterHeadroomDb(db: number) {
    this.headroom.gain.setTargetAtTime(headroomGain(db), this.ctx.currentTime, 0.02);
  }
  setMasterMuted(muted: boolean) {
    this._masterMuted = muted;
    this.applyMaster();
  }
  private applyMaster() {
    const g = this._masterMuted ? 0 : this._masterVol;
    this.master.gain.setTargetAtTime(g, this.ctx.currentTime, 0.01);
  }
}
