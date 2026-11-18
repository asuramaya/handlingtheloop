// Worklet module loading that can neither hang the engine nor lie about what it loaded.
//
// ★ WHY A DEADLINE. AudioEngine.ensureWorklets() shares ONE in-flight promise between every caller
// (boot, the unlock gesture, the FX repair, a restored rack waiting to be built). If a single
// addModule() never settles, that promise never settles either, and every one of those callers waits
// forever: the unlock tap "retries" by joining the same dead promise, the deck's playback node is
// never created, and the deck plays nothing while its waveform scrolls. Whether iOS Safari parks
// addModule() on a context that has not been unlocked by a gesture is UNVERIFIED (operator report,
// 2026-11-18: refresh with cached stems "still catching edge cases where it fails to resume or
// silently fails"); this makes the answer not matter. A module that has not answered by the deadline
// reports `false` for this round (the caller skips node creation and the next gesture tries again),
// and its promise is KEPT, so if it lands later we hear about it and attach then.
//
// ★ WHY A SECOND addModule() FOR THE SAME NAME IS SAFE. A retry after a slow first attempt can
// evaluate the module twice; registerProcessor() then throws NotSupportedError for the duplicate
// name. That error means the processor IS registered — exactly what we wanted — so it counts as ok.

export type WorkletLog = (ch: string, data: Record<string, unknown>) => void;

export const WORKLET_DEADLINE_MS = 5000;

/** registerProcessor() refusing a name that is already registered — i.e. the module is there. */
export function isDuplicateRegistration(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? "";
  const msg = String((e as { message?: string } | null)?.message ?? e ?? "");
  return name === "NotSupportedError" && /already|registered|duplicate/i.test(msg);
}

export class ModuleLoader {
  private added = new Set<string>();
  private pending = new Map<string, Promise<boolean>>();
  private watchingLate = new Set<string>();

  constructor(
    /** Performs the real addModule for `name` (the engine wraps the blob URL). Rejects on failure. */
    private readonly add: (name: string, src: string) => Promise<void>,
    private readonly log: WorkletLog,
    /** Called when a module that missed its deadline finally registers. */
    private readonly onLate: (name: string) => void,
    private readonly deadlineMs = WORKLET_DEADLINE_MS,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  has(name: string): boolean {
    return this.added.has(name);
  }

  /** True when every name is registered. */
  hasAll(names: readonly string[]): boolean {
    return names.every((n) => this.added.has(n));
  }

  /** Register `name` once. Resolves true when registered, false when it failed OR is still pending at
   *  the deadline (the caller retries on a later pass; a late success is reported through onLate). */
  async load(name: string, src: string): Promise<boolean> {
    if (this.added.has(name)) return true;
    let p = this.pending.get(name);
    if (!p) {
      const t0 = Date.now();
      p = this.add(name, src).then(
        () => {
          this.added.add(name);
          return true;
        },
        (e: unknown) => {
          if (isDuplicateRegistration(e)) {
            this.added.add(name);
            this.log("worklet-dup", { name });
            return true;
          }
          console.warn(`[htl] ${name} worklet addModule failed:`, e);
          this.log("worklet-fail", { name, err: String((e as Error)?.message ?? e).slice(0, 120), ms: Date.now() - t0 });
          return false;
        },
      );
      const mine = p;
      void mine.finally(() => {
        if (this.pending.get(name) === mine) this.pending.delete(name);
      });
      this.pending.set(name, p);
    }
    const SLOW = Symbol("slow");
    const won = await Promise.race([p, this.sleep(this.deadlineMs).then(() => SLOW)]);
    if (won !== SLOW) return won as boolean;
    this.log("worklet-slow", { name, ms: this.deadlineMs });
    // ★ THE NEXT PASS ASKS AGAIN, IT DOES NOT JOIN THE STALLED CALL. Measured (restorelab "hang": an
    // addModule() that never settles before a gesture): when the retry joined the pending promise, the
    // tap that should have fixed it waited on the same dead call and the decks never got a playback
    // node. A fresh addModule() after the gesture registers at once; if the stalled one also lands,
    // its duplicate registration is harmless (counted as loaded above).
    if (this.pending.get(name) === p) this.pending.delete(name);
    if (!this.watchingLate.has(name)) {
      this.watchingLate.add(name);
      void p.then((ok) => {
        this.watchingLate.delete(name);
        if (!ok) return;
        this.log("worklet-late", { name });
        this.onLate(name);
      });
    }
    return false;
  }
}
