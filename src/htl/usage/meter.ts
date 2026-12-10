// The usage meter: how many seconds of each track this device actually let someone HEAR.
//
// Fed once a second with what each deck is doing, it accumulates audible time per PLAY (one load
// of one track on one deck) and hands back deltas for the ledger (server/db/usage.ts). Pure and
// clock-free: the caller supplies `dt`, so a test can play an hour in a loop.
//
// "Audible" is decided by the caller (playing, above the noise floor after the channel fader,
// through the crossfader, on a device whose sound is on). A cued deck in the headphones, a deck
// faded out, or a muted room listener is NOT a play: nobody in the room heard it.

export type UsageRole = "solo" | "host" | "performer" | "audience" | "replay";

export interface UsageContext {
  role: UsageRole;
  room: string | null; // host @handle of the session being heard
  setId: string | null; // recorded set being replayed
  // Decks only ever play YouTube tracks (TIDAL / Spotify playlists are matched to YouTube first), and
  // the ledger meters decks only: sampler pads are outside it (operator, 2026-12-09).
  source: "youtube";
}

export interface DeckSample {
  deck: string;
  videoId: string | null;
  audible: boolean;
  stems: boolean;
}

export interface UsageDeltaOut {
  playId: string;
  videoId: string;
  seconds: number;
  role: UsageRole;
  room: string | null;
  setId: string | null;
  stems: boolean;
  source: UsageContext["source"];
}

interface OpenPlay {
  playId: string;
  videoId: string;
  ctx: UsageContext;
  pending: number;
  stems: boolean;
}

/** A tick longer than this is a suspended tab or a sleeping laptop, not listening time. */
export const MAX_TICK_SECONDS = 5;

const sameCtx = (a: UsageContext, b: UsageContext) =>
  a.role === b.role && a.room === b.room && a.setId === b.setId && a.source === b.source;

export class UsageMeter {
  private open = new Map<string, OpenPlay>();
  private closed: OpenPlay[] = [];
  constructor(private newId: () => string) {}

  tick(dt: number, samples: DeckSample[], ctx: UsageContext): void {
    const step = Math.max(0, Math.min(dt, MAX_TICK_SECONDS));
    for (const s of samples) {
      let p = this.open.get(s.deck);
      // A new track on the deck, or the same track now heard in a different capacity (joined a
      // room, started a replay), is a new play: attribution must not smear across contexts.
      if (p && (p.videoId !== s.videoId || !sameCtx(p.ctx, ctx))) {
        this.close(s.deck);
        p = undefined;
      }
      if (!s.videoId) continue;
      if (!p) {
        p = { playId: this.newId(), videoId: s.videoId, ctx: { ...ctx }, pending: 0, stems: false };
        this.open.set(s.deck, p);
      }
      if (s.audible) {
        p.pending += step;
        if (s.stems) p.stems = true;
      }
    }
  }

  private close(deck: string): void {
    const p = this.open.get(deck);
    if (!p) return;
    this.open.delete(deck);
    if (p.pending > 0) this.closed.push(p);
  }

  /** Everything heard since the last drain, as deltas. Open plays keep their id and continue. */
  drain(minSeconds = 0.5): UsageDeltaOut[] {
    const out: UsageDeltaOut[] = [];
    const emit = (p: OpenPlay) => {
      if (p.pending < minSeconds) return false;
      out.push({
        playId: p.playId,
        videoId: p.videoId,
        seconds: Math.round(p.pending * 10) / 10,
        role: p.ctx.role,
        room: p.ctx.room,
        setId: p.ctx.setId,
        stems: p.stems,
        source: p.ctx.source,
      });
      p.pending = 0;
      return true;
    };
    for (const p of this.closed) emit(p);
    this.closed = [];
    for (const p of this.open.values()) emit(p);
    return out;
  }

  /** Seconds metered but not yet drained (for tests and the debug overlay). */
  get pendingSeconds(): number {
    let s = 0;
    for (const p of this.closed) s += p.pending;
    for (const p of this.open.values()) s += p.pending;
    return s;
  }
}

/** Which capacity this device is hearing in, from the room / replay state. */
export function usageRole(o: {
  replaying: boolean;
  inRoom: boolean;
  host: boolean;
  controlling: boolean;
  publicListener: boolean;
}): UsageRole {
  if (o.replaying) return "replay";
  if (o.publicListener) return "audience";
  if (!o.inRoom) return "solo";
  if (o.host) return "host";
  return o.controlling ? "performer" : "audience";
}
