// The sampler's audio engine. It owns nothing about pad assignments or persistence (that's the
// React layer, useSampler.ts) — only voice playback + routing. It is ROUTE-AGNOSTIC: each play()
// carries its own `route` ("A" | "master" | "B"), and the engine just connects the voice to that
// node. The React layer maps the 24 pads to routes (0-7 → master / global, 8-15 → deck A, 16-23 →
// deck B); "A"/"B" land in that deck's channel input (so EQ / filter / fader / crossfader shape
// them), "master" cuts through post-crossfade. A "voice" is one AudioBufferSourceNode; each pad has
// at most one live voice (retrigger replaces it). Deck-region voices pass the deck's own decoded
// buffer with an {offset,duration} window; global voices pass an uploaded/captured clip's buffer.
// See docs/audio-io.md for the full signal flow.

export type SampleMode = "oneshot" | "gate" | "loop" | "bounce";
export type SampleRoute = "A" | "master" | "B";

// ★ THE PAD LAYOUT lives HERE, in the core lib, because two unrelated modules must agree on it:
// useSampler.ts (which owns the pads) and midi/controls.ts (which lets a user LEARN one onto
// hardware). They cannot import each other — a component may import from @htl, never the reverse
// — so when the numbers were written down twice they drifted, and a 12-global learn list against
// an 8-global sampler mapped every learned pad past the 8th onto the wrong one, silently.
export const SAMPLER_GLOBAL_COUNT = 8; // uploaded/captured one-shots, master route (the GLBL bank)
export const SAMPLER_REGION_COUNT = 8; // per-deck GRAB pads: a slice of that deck's own track
export const SAMPLER_PAD_COUNT = SAMPLER_GLOBAL_COUNT + SAMPLER_REGION_COUNT * 2; // 24, flat

/** Flat pad index → the route its voice takes. 0-7 master, 8-15 deck A, 16-23 deck B. */
export const samplerRouteOf = (i: number): SampleRoute =>
  i < SAMPLER_GLOBAL_COUNT ? "master" : i < SAMPLER_GLOBAL_COUNT + SAMPLER_REGION_COUNT ? "A" : "B";


// ★ WHO PRESSED IT (docs/session-state.md): in a room everyone plays the same pads, and two people on
// one pad must not cut each other off. A voice number is the pad's own (deck pad 0–23, or a kit layer)
// plus the presser's span. 0 = this board; 1 = the take loops, a player of their own that sounds the
// same on every board; 2 and up = the other people in the room (useSampler gives each one a number).
export const PRESSER_SPAN = 4096;
export const PRESSER_ME = 0;
export const PRESSER_TAKE = 1;
export const PRESSER_ROOM0 = 2;
export const voiceOf = (pad: number, who = PRESSER_ME): number => pad + who * PRESSER_SPAN;

export interface PlayOpts {
  /** The KIT pad this voice sounds (0–127): what lights, stops and follows it. */
  kit?: number;
  /** Rides a deck's tempo: the rate is re-set from the deck's BPM while it sounds (followDeck). */
  follow?: { deck: "A" | "B"; srcBpm: number; semis: number };
  buffer: AudioBuffer;
  offset?: number; // seconds into the buffer (region start; 0 for a whole file)
  duration?: number; // seconds to play (region length; undefined = to the buffer's end)
  /** A channel, or "A:<chain>" / "B:<chain>": into one chain of that deck's rack (BoardPad.route). */
  route: SampleRoute | `${"A" | "B"}:${string}`;
  mode: SampleMode;
  gain?: number; // 0..1.5 (unity = 1)
  rate?: number; // playback rate (region voices tempo-sync to the deck; default 1 = original)
  when?: number; // AudioContext time to start at; absent or past = now (see play())
}

export class Sampler {
  private voices = new Map<number, { src: AudioBufferSourceNode; g: GainNode; kit?: number; follow?: PlayOpts["follow"] }>();
  /** Fired when a voice starts or stops (so the UI can light/clear playing pads). */
  onChange: (() => void) | null = null;

  /** ★ SIDECHAIN KEYS (operator, 2026-11-18: "sidechaining does not respond to sampler"). Every voice
   *  also feeds a tap for its route and one for all pads, so a compressor keyed from a deck hears that
   *  deck's pads too (they enter its channel AFTER the deck's own pre-rack sidechain tap), and one
   *  keyed from SMP hears every pad, global ones included. Taps go nowhere until the engine patches
   *  them into a sidechain input, so they cost nothing otherwise. */
  readonly taps: Record<SampleRoute, GainNode>;
  readonly tapAll: GainNode;

  constructor(
    private ctx: AudioContext,
    private routes: Record<SampleRoute, AudioNode>,
    /** The door into a deck's chain by name (FxRack.chainInput). Absent: a chain route plays the channel. */
    private chainIn?: (deck: "A" | "B", chain: string) => AudioNode,
  ) {
    this.tapAll = ctx.createGain();
    this.taps = { A: ctx.createGain(), master: ctx.createGain(), B: ctx.createGain() };
    for (const t of Object.values(this.taps)) t.connect(this.tapAll);
  }

  /** Trigger pad `pad`. Retrigger chokes the pad's current voice (re-fire from 0).
   *
   *  ★ `o.when` (AudioContext time) schedules the hit instead of firing now — the studio layer's
   *  scheduler (src/htl/clock/scheduler.ts) uses it for note repeat and launch-quantized loops. A
   *  scheduled hit chokes the previous voice AT `when`, not at the call: note repeat hands several
   *  hits for one pad to the audio thread inside a single look-ahead window, and each must cut the
   *  one before it exactly on the grid. A `when` that is absent or already past means "now", so
   *  every pre-existing caller behaves exactly as before. One-shots played by hand stay immediate on
   *  purpose — on an MPC, Timing Correct quantizes the RECORDED note, never the sound you hear.
   *
   *  Returns a canceller that withdraws THIS voice if it has not been superseded (the scheduler calls
   *  it on a seek/stop for hits that have not sounded yet). */
  play(pad: number, o: PlayOpts): () => void {
    const when = o.when !== undefined && o.when > this.ctx.currentTime ? o.when : 0;
    if (when > 0) this.chokeAt(pad, when);
    else this.stop(pad, true);
    if (this.ctx.state === "suspended") void this.ctx.resume();
    const src = this.ctx.createBufferSource();
    const start = Math.max(0, Math.min(o.offset ?? 0, o.buffer.duration));
    const len = o.duration && o.duration > 0 ? o.duration : undefined;
    // ★ ONE BUFFER, SET ONCE. Bounce used to set the plain buffer here and then its ping-pong copy below,
    // and a source's buffer cannot be set twice: every Bounce press threw after stopping the pad's last
    // voice, so the pad went silent the moment Bounce was picked (the editor's "controls mute the pad",
    // operator 2026-12-11; caught 2026-12-20 measuring the output across every editor control).
    src.buffer = o.mode === "bounce" ? Sampler.bounceBuffer(this.ctx, o.buffer, start, len ?? o.buffer.duration - start) : o.buffer;
    if (o.rate && o.rate > 0) src.playbackRate.value = o.rate; // tempo-sync (region voices ride the deck rate)
    const g = this.ctx.createGain();
    g.gain.value = o.gain ?? 1;
    // A chain route sounds through that chain; its sidechain key is still its DECK's (the voice is in that
    // deck's channel either way).
    const ch = o.route.length > 2 && o.route[1] === ":" ? o.route.slice(2) : null;
    const base = (ch ? o.route[0] : o.route) as SampleRoute;
    src.connect(g).connect((ch && this.chainIn?.(base as "A" | "B", ch)) || this.routes[base] || this.routes.master);
    g.connect(this.taps[base] ?? this.taps.master);
    if (o.mode === "bounce") {
      // Ping-pong: loop a [forward ++ reversed] copy of the window so it plays out then back,
      // seamlessly (the mirror makes both folds click-free — the turn samples match).
      src.loop = true;
      src.loopStart = 0;
      src.loopEnd = src.buffer.duration;
      src.start(when, 0);
    } else if (o.mode === "loop") {
      src.loop = true;
      src.loopStart = start;
      src.loopEnd = len ? Math.min(o.buffer.duration, start + len) : o.buffer.duration;
      src.start(when, start);
    } else {
      // one-shot / gate play the window once; gate is stopped early on release().
      src.start(when, start, len);
    }
    src.onended = () => {
      const v = this.voices.get(pad);
      if (v && v.src === src) {
        this.voices.delete(pad);
        this.onChange?.();
      }
    };
    this.voices.set(pad, { src, g, kit: o.kit, follow: o.follow });
    this.onChange?.();
    return () => {
      const v = this.voices.get(pad);
      if (v && v.src === src) this.stop(pad);
      else Sampler.kill(src, g); // superseded: just make sure it never sounds
    };
  }

  /** Stop the pad's current voice at context time `when` (a scheduled retrigger's choke point), and
   *  release its nodes once it has actually ended. The map entry is handed to the new voice now. */
  private chokeAt(pad: number, when: number): void {
    const v = this.voices.get(pad);
    if (!v) return;
    this.voices.delete(pad);
    v.src.onended = () => Sampler.kill(v.src, v.g);
    try {
      v.src.stop(when);
    } catch {
      Sampler.kill(v.src, v.g);
    }
  }

  private static kill(src: AudioBufferSourceNode, g: GainNode): void {
    try {
      src.onended = null;
      src.stop();
    } catch {
      /* already stopped */
    }
    try {
      src.disconnect();
      g.disconnect();
    } catch {
      /* ignore */
    }
  }

  /** Gate release — stop the held voice. (No-op for one-shot/loop if already ended.) */
  release(pad: number): void {
    this.stop(pad);
  }

  stop(pad: number, silent = false): void {
    const v = this.voices.get(pad);
    if (!v) return;
    try {
      v.src.onended = null;
      v.src.stop();
    } catch {
      /* already stopped */
    }
    try {
      v.src.disconnect();
      v.g.disconnect();
    } catch {
      /* ignore */
    }
    this.voices.delete(pad);
    if (!silent) this.onChange?.();
  }

  stopAll(): void {
    for (const k of [...this.voices.keys()]) this.stop(k, true);
    this.onChange?.();
  }

  private stopWhere(f: (voice: number, kit: number | undefined) => boolean): void {
    let any = false;
    for (const [n, v] of [...this.voices]) if (f(n, v.kit)) (this.stop(n, true), (any = true));
    if (any) this.onChange?.();
  }
  /** Stop kit pad `k`: every layer, and every presser's voice unless `who` names one. */
  stopKit(k: number, who?: number): void {
    this.stopWhere((n, kit) => kit === k && (who === undefined || Math.floor(n / PRESSER_SPAN) === who));
  }
  /** Stop pad number `pad` for every presser (its deck loaded another track). */
  stopPad(pad: number): void {
    this.stopWhere((n) => n % PRESSER_SPAN === pad);
  }
  /** Is anyone sounding kit pad `k`? (What lights it, on every board.) */
  kitPlaying(k: number): boolean {
    for (const v of this.voices.values()) if (v.kit === k) return true;
    return false;
  }
  /** The kit pads sounding now. */
  soundingKit(): Set<number> {
    const out = new Set<number>();
    for (const v of this.voices.values()) if (v.kit !== undefined) out.add(v.kit);
    return out;
  }
  /** Deck `deck` now plays at `bpm`: every voice riding it follows, whoever pressed it. */
  followDeck(deck: "A" | "B", bpm: number): void {
    if (!(bpm > 0)) return;
    for (const v of this.voices.values())
      if (v.follow?.deck === deck) v.src.playbackRate.value = (bpm / v.follow.srcBpm) * 2 ** (v.follow.semis / 12);
  }

  isPlaying(pad: number): boolean {
    return this.voices.has(pad);
  }

  /** Live-adjust a sounding voice's gain (e.g. while held). Short ramp so a live move on a
   *  sounding voice doesn't click. */
  setGain(pad: number, gain: number): void {
    const v = this.voices.get(pad);
    if (v) v.g.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.012);
  }

  /** Live-adjust a sounding voice's playback rate (a region voice following a deck tempo move). */
  setRate(pad: number, rate: number): void {
    const v = this.voices.get(pad);
    if (v && rate > 0) v.src.playbackRate.value = rate;
  }

  /** Build a ping-pong buffer for `bounce` mode: the [startSec, startSec+lenSec) window
   *  followed by its reverse, so looping it plays the slice forward then backward forever.
   *  Both folds are click-free (the mirror repeats the turn sample). */
  private static bounceBuffer(ctx: AudioContext, src: AudioBuffer, startSec: number, lenSec: number): AudioBuffer {
    const sr = src.sampleRate;
    const s0 = Math.max(0, Math.floor(startSec * sr));
    const n = Math.min(src.length - s0, Math.max(1, Math.floor(lenSec * sr)));
    const ch = src.numberOfChannels;
    const out = ctx.createBuffer(ch, n * 2, sr);
    for (let c = 0; c < ch; c++) {
      const inD = src.getChannelData(c);
      const outD = out.getChannelData(c);
      for (let i = 0; i < n; i++) outD[i] = inD[s0 + i]; // forward
      for (let i = 0; i < n; i++) outD[n + i] = inD[s0 + n - 1 - i]; // reversed
    }
    return out;
  }
}
