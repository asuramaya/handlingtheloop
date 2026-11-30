// The audio unlock gate: listen for a user gesture for as long as the engine cannot make sound,
// and only for that long.
//
// ★ WHAT IT REPLACED. App armed pointerdown/touchend/keydown listeners ONCE, at mount, and only if
// the context was not already running; it detached them the first time a tap found the context
// "running". Three ways that left a refreshed phone silent with nothing on screen saying so:
//   1. "running" is not "audible". The playback (stretch) worklet node may still be missing — the
//      "scrub works, Play silent" state — and the tap that would have retried it was the one that
//      detached the listener.
//   2. Never re-armed. A context that later drops out of "running" (iOS "interrupted" for a call or
//      Siri, a bfcache restore, a lock-screen return) gets only resumeOutput() from a non-gesture
//      event, which iOS is free to refuse; the gesture that would have worked had no listener.
//   3. Never armed at all when the context happened to be running at mount.
// The gate re-evaluates on every signal (statechange, pageshow, visibility, worklet pass) and stays
// armed until the context is running AND both decks' playback nodes are attached.

export type GateLog = (ch: string, data: Record<string, unknown>) => void;

/** The parts of the engine the gate needs — an interface so the state machine is testable. */
export interface UnlockTarget {
  /** AudioContext.state: "running" | "suspended" | "interrupted" (iOS) | "closed". */
  readonly ctxState: string;
  /** Both decks' playback nodes are attached. */
  readonly playbackReady: boolean;
  /** Resume + in-gesture primer. MUST be called synchronously inside the gesture. */
  unlock(): void;
  /** Re-attach any missing worklet nodes. */
  ensureWorklets(): Promise<void>;
  /** Extra in-gesture work (iOS background-audio bridge). */
  onGesture?(): void;
}

export interface GateEnv {
  addEventListener(type: string, fn: () => void, opts?: AddEventListenerOptions): void;
  removeEventListener(type: string, fn: () => void, opts?: EventListenerOptions): void;
}

export const GESTURE_EVENTS = ["pointerdown", "touchend", "keydown"] as const;

export type GateNeed = "none" | "gesture" | "engine";

/** What, if anything, is still missing. "gesture": the context is not running, so a tap is needed.
 *  "engine": the context runs but a playback node is missing — a tap retries the attach. */
export function gateNeed(ctxState: string, playbackReady: boolean): GateNeed {
  if (ctxState === "closed") return "none"; // nothing a gesture can do for a closed context
  if (ctxState !== "running") return "gesture";
  return playbackReady ? "none" : "engine";
}

export class AudioUnlockGate {
  armed = false;
  private lastNeed: GateNeed | null = null;
  private disposed = false;

  constructor(
    private readonly target: UnlockTarget,
    private readonly env: GateEnv,
    private readonly log: GateLog,
  ) {}

  /** What the engine still needs. */
  get need(): GateNeed {
    return gateNeed(this.target.ctxState, this.target.playbackReady);
  }

  /** Re-check and arm or disarm. `why` labels the flight-recorder line (only written on a change). */
  evaluate(why: string): GateNeed {
    if (this.disposed) return "none";
    const need = this.need;
    if (need === "none") this.disarm();
    else this.arm();
    if (need !== this.lastNeed) {
      this.log("audio.gate", { need, why, ctx: this.target.ctxState, playback: this.target.playbackReady });
      this.lastNeed = need;
    }
    return need;
  }

  /** The gesture handler. Public so an explicit "Tap to start audio" button can call it directly. */
  readonly onGesture = (): void => {
    if (this.disposed) return;
    this.target.unlock();
    try {
      this.target.onGesture?.();
    } catch {
      /* best effort */
    }
    // The context resumes asynchronously and the worklet pass settles later — re-evaluate on both.
    void this.target
      .ensureWorklets()
      .catch(() => {})
      .then(() => this.evaluate("worklets"));
    this.evaluate("gesture");
  };

  private arm(): void {
    if (this.armed) return;
    this.armed = true;
    for (const e of GESTURE_EVENTS) this.env.addEventListener(e, this.onGesture, { capture: true });
  }

  private disarm(): void {
    if (!this.armed) return;
    this.armed = false;
    for (const e of GESTURE_EVENTS) this.env.removeEventListener(e, this.onGesture, { capture: true });
  }

  dispose(): void {
    this.disarm();
    this.disposed = true;
  }
}
