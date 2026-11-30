// COMP — the deck's dynamics processor, and (in LIMIT mode) the master brickwall. The DSP lives in
// an AudioWorklet (compWorklet.ts) because a compressor's identity is its detector and its
// ballistics, and Web Audio's DynamicsCompressorNode exposes neither.
//
//   input ─┬─→ dry·(1−mix) ────────────────────────────────────────────────→ output
//          └─→ [comp worklet] ──────────────────────────────→ wet ─(mix)──→ output
//                    ▲
//   sidechain ───────┘   (input 1: the other deck OR the mic — AudioEngine.setSidechainSource
//                          picks which, and drives `scExt` to match so the patch and the gate
//                          can never disagree. Until 2026-09-09 this line claimed the mic was
//                          already handled; it was not — only A<->B was ever wired.)
//
// It's an INSERT (dry/wet crossfade like the saturator), not a send — which also hands you
// PARALLEL compression for free: mix at 50% with a hard ratio is the New-York drum trick.
//
// MODE is the instrument: GLUE (SSL-G buss), FET (1176), OPTO (LA-2A), LIMIT (brickwall). The
// worklet reads them all from the same knobs; the ballistics are what change.
import { BaseFxDevice, type FxKind } from "./Fx";
import { clamp } from "./fxDsp";
import { watchProcessor } from "./workletWatch";

export const COMP_MODES = ["GLUE", "FET", "OPTO", "LIMIT"] as const;
export type CompMode = (typeof COMP_MODES)[number];

// Sidechain source: what the detector listens to. EXT is the one that matters for DJing — the
// other deck (or the mic) ducks THIS deck, so a vocal or an incoming track carves its own space.
export const COMP_SC_SOURCES = ["INT", "EXT"] as const;

export class CompFx extends BaseFxDevice {
  readonly kind: FxKind = "comp";

  /** External sidechain input — the engine patches the other deck / the mic into this. */
  readonly sidechain: GainNode;

  /** Set by AudioEngine: re-run the patch when `scSrc` changes. The device knows WHICH source is
   *  wanted; only the engine can see the other deck and the mic, so it does the wiring. */
  onSidechainSourceChange?: () => void;
  private node: AudioWorkletNode | null = null;
  private readonly dryLeg: GainNode;

  // Worklet params (the worklet is the source of truth for the sound; these are for getParam).
  private readonly wp: Record<string, number> = {
    mode: 0,
    threshold: -18,
    ratio: 4,
    attackMs: 10,
    releaseMs: 250,
    knee: 6,
    makeupDb: 0,
    auto: 1,
    scHz: 0,
    scLoHz: 20000,
    scExt: 0,
    // 0 = own audio (an ordinary compressor), 1 = the other deck, 2 = the live mic. The ENGINE
    // owns the actual patching; this param exists so the choice rides every mechanism a param
    // already has — presets, profiles, room sync, MIDI, undo — instead of needing its own copy
    // of each. `scExt` follows it, so the gate and the patch can never disagree.
    scSrc: 0,
    lookMs: 0,
    ceilingDb: -0.3,
  };
  private _gr = 0; // live gain reduction (dB, ≥ 0) — the needle
  // The worklet's TRACE: per 128-sample block, TRACE_STRIDE numbers — [detector level dB, gain dB
  // (≤ 0) at that sample, audio in peak dB, audio out peak dB (before makeup), deepest GR dB (≥ 0),
  // the release in use (ms)] —
  // newest last, in a ring of TRACE_LEN blocks (~5.5 s at 48 kHz). `traceCount` counts every block
  // ever written, so a reader can tell what is new; `traceAt` is when the last batch arrived
  // (performance.now()), so a scrolling view can glide between batches. Metering only.
  static readonly TRACE_LEN = 2048;
  static readonly TRACE_STRIDE = 6;
  readonly trace = new Float32Array(CompFx.TRACE_LEN * CompFx.TRACE_STRIDE);
  traceCount = 0;
  traceAt = 0;
  /** Built without its worklet → carrying audio but not compressing it. See FxDevice.degraded. */
  degraded = false;

  constructor(ctx: AudioContext) {
    super(ctx, 1); // an insert: mix 1 = fully compressed (the dry leg crossfades out)
    this.sidechain = ctx.createGain();
    this.dryLeg = this.dry;

    try {
      this.node = new AudioWorkletNode(ctx, "comp", {
        numberOfInputs: 2, // [0] audio, [1] external sidechain
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: "explicit",
      });
      watchProcessor(this.node, "comp", "the master brickwall runs this processor too");
      this.input.connect(this.node, 0, 0);
      this.sidechain.connect(this.node, 0, 1);
      this.node.connect(this.wet);
      this.node.port.onmessage = (e) => {
        const { gr, tr } = e.data as { gr?: number; tr?: number[] };
        if (typeof gr === "number") this._gr = gr;
        if (tr) {
          const S = CompFx.TRACE_STRIDE;
          for (let i = 0; i + S - 1 < tr.length; i += S) {
            const k = (this.traceCount % CompFx.TRACE_LEN) * S;
            for (let j = 0; j < S; j++) this.trace[k + j] = tr[i + j];
            this.traceCount += 1;
          }
          this.traceAt = typeof performance !== "undefined" ? performance.now() : 0;
        }
      };
      for (const k in this.wp) this.node.port.postMessage({ [k]: this.wp[k] });
    } catch (e) {
      // No worklet (a very early add) → pass the audio through rather than dropping the channel.
      console.warn("[htl] comp worklet unavailable, degrading to a pass-through:", e);
      this.degraded = true;
      this.input.connect(this.wet);
    }

    this.applyDry();
    this.registerParams();
  }

  private post(k: string, v: number) {
    this.wp[k] = v;
    this.node?.port.postMessage({ [k]: v });
  }

  // Insert crossfade: the compressed signal REPLACES the dry rather than stacking on top of it
  // (BaseFxDevice keeps dry at unity for sends). At mix < 1 this is parallel compression.
  private applyDry() {
    const dry = this.isBypassed ? 1 : 1 - this.mixAmount;
    this.dryLeg.gain.setTargetAtTime(dry, this.ctx.currentTime, 0.01);
  }
  protected setMix(v: number) {
    super.setMix(v);
    this.applyDry();
  }
  // `hard` is FORWARDED, not dropped. The FxDevice interface declares setBypass(on, hard?) and the
  // whole engine calls it with two — every snapshot restore, room intent and pad throw in Deck.ts
  // passes `true` to mean "land this now, it is administrative, not a live toggle". An override
  // taking one parameter is legal TypeScript (a narrower implementation is assignable), so nothing
  // ever flagged it; the flag was simply discarded for this device while ModFx forwarded it.
  setBypass(on: boolean, hard = false) {
    super.setBypass(on, hard);
    this.applyDry();
  }

  /** Live gain reduction in dB (≥ 0) — drives the meter. Read every frame; costs nothing. */
  get gainReduction(): number {
    return this._gr;
  }
  get modeIndex(): number {
    return this.wp.mode;
  }

  // ★ PER-MODE MEMORY. MODE must preset its ballistics — picking FET and leaving a 30 ms attack
  // would be a lie — but it is a ONE-TAP CYCLER, so the same act that makes the modes honest also
  // silently discarded whatever the operator had just dialled in. Both are true, and the way out
  // is not to weaken the preset: each mode now remembers the settings you last used IN it, so the
  // factory preset lands only the FIRST time you arrive somewhere. Cycle GLUE → FET → GLUE and
  // your GLUE is exactly as you left it. This is how a real multi-mode device behaves, and it is
  // what makes the cycler safe to explore rather than a thing you learn not to touch.
  // ★ A TEMPLATE MUST STATE EVERY KEY IT OWNS. `scLoHz` — the sidechain LOW-pass — was not in this
  // list and no template set it, so it was neither remembered per mode nor reset by one: whatever
  // the last mode left there leaked into the next, and a mode you had never visited still arrived
  // carrying someone else's detector. Same for `scHz`, which only GLUE set. A key that is half in
  // the template is worse than one that is out of it, because it looks deliberate.
  private static readonly MODE_KEYS = ["ratio", "attackMs", "releaseMs", "knee", "scHz", "scLoHz", "lookMs"] as const;
  private readonly modeMem = new Map<number, Record<string, number>>();

  private rememberMode(m: number) {
    const snap: Record<string, number> = {};
    for (const k of CompFx.MODE_KEYS) snap[k] = this.wp[k];
    this.modeMem.set(m, snap);
  }

  private setMode(v: number) {
    const m = clamp(Math.round(v), 0, COMP_MODES.length - 1);
    const prev = clamp(Math.round(this.wp.mode), 0, COMP_MODES.length - 1);
    if (m === prev) return;
    this.rememberMode(prev);
    this.post("mode", m);
    const seen = this.modeMem.get(m);
    if (seen) {
      for (const k of CompFx.MODE_KEYS) this.post(k, seen[k]);
      return;
    }
    if (m === 0) {
      // GLUE — the SSL buss comp: gentle ratio, slow-ish attack lets transients through, auto
      // release does the rest. The sidechain HP is ON by default because that's the whole point.
      this.post("ratio", 4);
      this.post("attackMs", 10);
      this.post("releaseMs", 250);
      this.post("knee", 6);
      this.post("scHz", 80);
      this.post("scLoHz", 20000);
      this.post("lookMs", 0);
    } else if (m === 1) {
      // FET — an 1176: it grabs. Fast everything, hard knee. A gentle SC-HP so a kick does not
      // trigger every grab; the detector still hears the whole top.
      this.post("ratio", 8);
      this.post("attackMs", 0.05);
      this.post("releaseMs", 120);
      this.post("knee", 2);
      this.post("scHz", 60);
      this.post("scLoHz", 20000);
      this.post("lookMs", 0);
    } else if (m === 2) {
      // OPTO — the cell decides; attack and release are program-dependent in the worklet. The
      // detector is deliberately UNfiltered: an opto levels what it hears, all of it.
      this.post("ratio", 3);
      this.post("attackMs", 10);
      this.post("releaseMs", 600);
      this.post("knee", 10);
      this.post("scHz", 0);
      this.post("scLoHz", 20000);
      this.post("lookMs", 0);
    } else {
      // LIMIT — a ceiling, not a suggestion. Lookahead makes it true, and a limiter that cannot
      // hear part of the signal is not a ceiling, so the sidechain runs wide open.
      this.post("knee", 1);
      this.post("attackMs", 0.2);
      this.post("releaseMs", 80);
      this.post("scHz", 0);
      this.post("scLoHz", 20000);
      this.post("lookMs", 1.5);
    }
  }

  private registerParams() {
    this.params.push(
      { id: "mode", def: 0, get: () => this.wp.mode, set: (v) => this.setMode(v) },
      { id: "threshold", def: -18, get: () => this.wp.threshold, set: (v) => this.post("threshold", clamp(v, -60, 0)) },
      { id: "ratio", def: 4, get: () => this.wp.ratio, set: (v) => this.post("ratio", clamp(v, 1, 20)) },
      { id: "attack", def: 10, get: () => this.wp.attackMs, set: (v) => this.post("attackMs", clamp(v, 0.02, 100)) },
      { id: "release", def: 250, get: () => this.wp.releaseMs, set: (v) => this.post("releaseMs", clamp(v, 20, 3000)) },
      { id: "knee", def: 6, get: () => this.wp.knee, set: (v) => this.post("knee", clamp(v, 0, 24)) },
      { id: "makeup", def: 0, get: () => this.wp.makeupDb, set: (v) => this.post("makeupDb", clamp(v, -12, 24)) },
      { id: "auto", def: 1, get: () => this.wp.auto, set: (v) => this.post("auto", v >= 0.5 ? 1 : 0) },
      // The sidechain high-pass. Without it the kick pumps the whole track — this one filter is
      // most of why a buss compressor works at all.
      { id: "scHp", def: 0, get: () => this.wp.scHz, set: (v) => this.post("scHz", v <= 20 ? 0 : clamp(v, 20, 500)) },
      // Parked near the top by default (near-transparent) — same "no special off state"
      // convention as Delay/Reverb's own LP cut, not a 0-sentinel that needs its own branch.
      { id: "scLp", def: 20000, get: () => this.wp.scLoHz, set: (v) => this.post("scLoHz", clamp(v, 1000, 20000)) },
      { id: "scExt", def: 0, get: () => this.wp.scExt, set: (v) => this.post("scExt", v >= 0.5 ? 1 : 0) },
      {
        id: "scSrc",
        def: 0,
        get: () => this.wp.scSrc,
        set: (v) => {
          const src = clamp(Math.round(v), 0, 3); // INT, other deck, MIC, SMP (sampler pads)
          this.wp.scSrc = src;
          // The worklet gate follows the source. Setting one without the other is how the old
          // shape got into its dead state: every shipped preset carried scExt:0 while the audio
          // sat patched, so the feature was wired, correct, and unreachable.
          this.post("scExt", src === 0 ? 0 : 1);
          this.onSidechainSourceChange?.();
        },
      },
      { id: "lookahead", def: 0, get: () => this.wp.lookMs, set: (v) => this.post("lookMs", clamp(v, 0, 10)) },
      { id: "ceiling", def: -0.3, get: () => this.wp.ceilingDb, set: (v) => this.post("ceilingDb", clamp(v, -12, 0)) },
    );
  }

  /** The pad throw: slam the threshold down + hit it harder. Released → back to the user's setting.
   *  Mix is guaranteed audible by the base class (see BaseFxDevice.throwMix). */
  private _throwPrev: { thr: number; ratio: number } | null = null;
  protected applyThrowBoost(on: boolean) {
    if (on) {
      if (this._throwPrev == null) this._throwPrev = { thr: this.wp.threshold, ratio: this.wp.ratio };
      this.post("threshold", Math.max(-60, this.wp.threshold - 18));
      this.post("ratio", Math.min(20, Math.max(this.wp.ratio, 10)));
    } else {
      const p = this._throwPrev;
      this._throwPrev = null;
      if (!p) return;
      this.post("threshold", p.thr);
      this.post("ratio", p.ratio);
    }
  }

  dispose() {
    try {
      this.node?.disconnect();
      this.sidechain.disconnect();
    } catch {
      /* ignore */
    }
    super.dispose();
  }
}

/** Master-bus brickwall: the same worklet, in LIMIT mode, guaranteeing nothing leaves above the
 *  ceiling. With the EQ reaching +12 and the saturator driving +20, the stack needs an end-stop —
 *  otherwise every aggressive move is a gamble on the browser's clipping. */
/** ★ A LIMITER FOR ONE DECK, BEFORE THE SUM — and the measurement says the free win it looked like
 *  does not exist. Built for the operator's (c) ruling on the cross-deck punch: the master brickwall
 *  hears BOTH decks, so deck B's kick asks for reduction that lands on deck A (1.88 dB hot, 0.00 dB
 *  at mid mix, 489901b3). The reasoning was that a limiter hearing ONE deck cannot duck the other.
 *
 *  That reasoning is right about the COUPLING and was wrong about the OUTCOME, which only a
 *  two-deck measurement could show (fxlab --deck-limiter, on the real engine, both decks audible):
 *
 *    shared master limiter            master GR 2.86 dB   deck A 0.00   deck B 0.00
 *    per-deck, ceiling -1 dB          master GR 4.58 dB   deck A 0.89   deck B 2.63   ← WORSE
 *    per-deck, ceiling -7 dB          master GR 0.79 dB   deck A 6.55   deck B 8.42   ← works
 *
 *  A limiter does not lower a signal, it caps it — so a ceiling just under the master's pushes each
 *  deck UP to that cap, and two decks at -1 dBFS sum well above it. The master then reduces HARDER
 *  than before and the decks are coupled through it exactly as they were. The mechanism only
 *  decouples when the per-deck ceiling is low enough that the SUM clears the master's, which costs
 *  6-8 dB of reduction per deck.
 *
 *  SO PER-DECK LIMITING IS NOT AN ALTERNATIVE TO HEADROOM — IT IS HEADROOM, taken per deck and
 *  shaped by a limiter instead of by a fader. The operator's own instinct on the headroom question
 *  ("my sound is relative to speakers and to how loud the track was mastered") turns out to govern
 *  this too: the level has to come from somewhere, and no topology change conjures it.
 *
 *  -7 dB is therefore the honest ceiling: the value at which the thing actually works. It ships
 *  behind a setting, OFF by default, and what it costs in level is the decision, not a detail. */
export function makeDeckLimiter(ctx: AudioContext): CompFx {
  const c = new CompFx(ctx);
  c.setParam("mode", 3); // LIMIT
  c.setParam("ceiling", -7); // measured: -1 makes the master reduce MORE, -7 is where it stops
  c.setParam("lookahead", 1.5);
  c.setParam("mix", 1);
  c.setParam("auto", 0); // a limiter must never invent makeup gain
  return c;
}

export function makeMasterLimiter(ctx: AudioContext): CompFx {
  const c = new CompFx(ctx);
  c.setParam("mode", 3); // LIMIT
  c.setParam("ceiling", -0.3);
  c.setParam("lookahead", 1.5);
  c.setParam("mix", 1);
  c.setParam("auto", 0); // a limiter must never invent makeup gain
  return c;
}
