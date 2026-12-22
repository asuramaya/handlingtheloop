// PAD PERFORMER — held pads note-repeat on THEIR OWN DECK's clock (operator ruling 3efa87e3).
//
// Glues the pure pieces together without touching the engine: a pushed deck clock (deckClock.ts) per
// deck, one LIVE-tier Scheduler per deck, repeat events from noteRepeat.ts, and an injected playPad()
// that the app maps to Sampler.play(pad, {..., when}). Everything engine-side is injected, so this
// runs in tests with no audio and is wired later through the engine seam (decision 21870e61).
//
// ★ PUSHED CLOCKS (§3.0). setDeckClock() is called BY THE DECK on every state change. A push withdraws
// whatever this deck has queued but not yet sounded (Scheduler.reset) and re-plans on the new clock,
// so a seek or tempo move re-times repeats instead of leaving stale hits in the audio thread.
//
// ★ FIRST HIT POLICY — flagged, not settled. By default repeats fire on grid lines AT OR AFTER the
// press (note repeat "follows Timing Correct", MPC p.73). Whether the hardware also sounds an
// IMMEDIATE first hit is unverified; `immediateFirstHit` flips it without touching anything else.

import { type ClockEvent, LIVE_LOOKAHEAD_MS, Scheduler, WAKE_MS } from "../clock/scheduler";
import { type Division, repeatEvents } from "../clock/noteRepeat";
import { type SongClockState, tickAt } from "../clock/songClock";

export type DeckRef = "A" | "B";

export interface PadPerformerDeps {
  nowServerMs: () => number;
  toCtxTime: (serverMs: number) => number;
  /** Sound `pad` at context time `ctxTime` (0 = now). Return a canceller (Sampler.play does). */
  /** `deck` = whose grid the hit is on; `record` = this board's own press (a remote board's held
   *  repeat is voiced here but RECORDED only by the board that pressed it — its hits arrive as ops). */
  playPad: (pad: number, ctxTime: number, deck: DeckRef, record: boolean, who: number) => (() => void) | void;
  immediateFirstHit?: boolean;
  lookaheadMs?: number;
  wakeMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

interface Held {
  pad: number;
  deck: DeckRef;
  division: Division;
  swing: number;
  record: boolean;
  /** Who holds it (Sampler.ts PRESSER_ME…): two people can repeat one pad at once. */
  who: number;
}

type RepeatEvent = ClockEvent & { pad: number; record: boolean; who: number };

export class PadPerformer {
  private readonly clocks: Record<DeckRef, SongClockState | null> = { A: null, B: null };
  private readonly held = new Map<string, Held>();
  private readonly schedulers: Record<DeckRef, Scheduler<RepeatEvent>>;
  private readonly lookahead: number;

  constructor(private readonly d: PadPerformerDeps) {
    this.lookahead = d.lookaheadMs ?? LIVE_LOOKAHEAD_MS;
    const make = (deck: DeckRef) =>
      new Scheduler<RepeatEvent>({
        nowServerMs: d.nowServerMs,
        toCtxTime: d.toCtxTime,
        // A frozen placeholder state when the deck has no clock: planWindow plans nothing for it.
        state: () => this.clocks[deck] ?? STOPPED,
        events: () => this.eventsFor(deck),
        fire: (e, ctxTime) => d.playPad(e.pad, ctxTime, deck, e.record, e.who),
        lookaheadMs: this.lookahead,
        wakeMs: d.wakeMs ?? WAKE_MS,
        setInterval: d.setInterval,
        clearInterval: d.clearInterval,
      });
    this.schedulers = { A: make("A"), B: make("B") };
  }

  /** Called BY THE DECK whenever its state changes (or null when it has no usable grid). */
  setDeckClock(deck: DeckRef, state: SongClockState | null): void {
    this.clocks[deck] = state;
    this.schedulers[deck].reset(this.d.nowServerMs());
  }

  /** Start note repeat on `pad`, quantized to `deck`'s own grid. */
  hold(pad: number, deck: DeckRef, division: Division, swing = 50, opts: { record?: boolean; who?: number } = {}): void {
    const record = opts.record ?? true;
    const who = opts.who ?? 0;
    this.held.set(`${who}:${pad}`, { pad, deck, division, swing, record, who });
    if (this.d.immediateFirstHit) this.d.playPad(pad, 0, deck, record, who);
    const s = this.schedulers[deck];
    if (!s.running) s.start();
    else s.wake();
  }

  /** Stop repeating `pad` and withdraw any repeat already queued but not yet sounded. */
  release(pad: number, who = 0): void {
    const h = this.held.get(`${who}:${pad}`);
    if (!h) return;
    this.held.delete(`${who}:${pad}`);
    const s = this.schedulers[h.deck];
    s.reset(this.d.nowServerMs());
    if (![...this.held.values()].some((x) => x.deck === h.deck)) s.stop();
  }

  /** Everyone `gone` says is gone lets go (they left the room holding a pad: no release will come). */
  releaseWho(gone: (who: number) => boolean): void {
    for (const h of [...this.held.values()]) if (gone(h.who)) this.release(h.pad, h.who);
  }

  isHeld(pad: number, who = 0): boolean {
    return this.held.has(`${who}:${pad}`);
  }

  dispose(): void {
    this.held.clear();
    this.schedulers.A.stop();
    this.schedulers.B.stop();
  }

  private eventsFor(deck: DeckRef): RepeatEvent[] {
    const state = this.clocks[deck];
    if (!state?.playing) return [];
    const now = this.d.nowServerMs();
    const from = tickAt(state, now);
    // A little past the scheduler's horizon so its half-open window is always covered.
    const to = tickAt(state, now + this.lookahead + (this.d.wakeMs ?? WAKE_MS) * 2);
    const out: RepeatEvent[] = [];
    for (const h of this.held.values()) if (h.deck === deck) for (const e of repeatEvents(h.pad, h.division, h.swing, from, to)) out.push({ ...e, id: `${h.who}:${e.id}`, record: h.record, who: h.who });
    return out;
  }
}

const STOPPED: SongClockState = { timeSig: { num: 4, den: 4 }, tempoMap: [{ bar: 0, bpm: 120 }], playing: false, anchor: { serverMs: 0, tick: 0 } };
