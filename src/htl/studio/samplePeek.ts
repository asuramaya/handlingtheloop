// THE SAMPLE EDITOR'S WAVEFORMS — any slice of a track, baked on demand, drawn from the bake's peaks.
//
// ★ OUT OF THE ENGINE, AND FIXED (operator, 2026-12-16: "loading the sample has a significant delay on
// first load and still disappears sometimes"). It used to live in AudioEngine.samplePeaks:
//   - DISAPPEARS. It warmed a slice only the FIRST time it saw it. The baker keeps ready voices under a
//     memory budget and drops the least recently used (back to "pending", reloadable from its store), so
//     a slice that was dropped was never asked for again: the editor, reopened, had no picture, ever.
//     The same if the key lookup failed (the rejected promise stayed in the map). Now a slice that is
//     not ready and not being baked is warmed again whenever it is asked for.
//   - SLOW. With stems one draw asks for FIVE slices (the mix and each stem), and each started its own
//     warm(): five acquires and five releases of the track, one after another. Requests made in the same
//     moment now go to the baker as ONE batch, which takes the track once for all of them.
// Drawing only: nothing audible depends on this.

import type { SourceRef } from "./source";
import type { Readiness } from "./bake";
import { bufferPeaks } from "./peaks";

/** What this needs from the Baker. */
export interface PeekBaker {
  keyOf(s: SourceRef): Promise<string>;
  voice(key: string): AudioBuffer | null;
  readiness(key: string): Readiness;
  warm(sources: readonly SourceRef[]): Promise<void>;
}

const REASK_MS = 2000;
const RETRY_MS = 15000;

export class SamplePeek {
  private readonly keys = new Map<string, string>(); // source identity -> bake key (once known)
  private readonly asked = new Set<string>(); // identities in a warm now (queued or running)
  private readonly lastAsk = new Map<string, number>(); // identity -> when it was last sent to the baker
  private batch: SourceRef[] = [];

  constructor(
    private readonly baker: PeekBaker,
    /** A batch finished: whoever draws asks again. */
    private readonly onReady: () => void,
    /** When the queued batch goes out (default: after the current task's synchronous work). */
    private readonly later: (f: () => void) => void = (f) => queueMicrotask(f),
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** The slice's peaks if its bake is in memory; else null, and its bake is on the way. Synchronous. */
  peaks(source: SourceRef): Float32Array | null {
    const id = JSON.stringify(source);
    const key = this.keys.get(id);
    if (key) {
      const buf = this.baker.voice(key);
      if (buf) return bufferPeaks(buf);
      // Dropped from memory: ask again, but not while it is on its way.
      const r = this.baker.readiness(key);
      if (r === "baking") return null;
      // ★ Never in a loop of its own: each ask ends in onReady, which redraws, which asks. So a slice is
      // asked again at most once per REASK_MS (slices too big for the budget together cannot evict each
      // other forever), and one this board cannot make ("unavailable": its track or stems are on no deck
      // here) once per RETRY_MS, in case a deck has loaded it since.
      if (!this.due(id, r === "unavailable" ? RETRY_MS : REASK_MS)) return null;
    } else {
      void this.baker.keyOf(source).then(
        (k) => this.keys.set(id, k),
        () => {}, // not remembered: the next ask tries again
      );
      if (!this.due(id, REASK_MS)) return null;
    }
    this.ask(id, source);
    return null;
  }

  /** True (and noted) if `id` was not asked within the last `gap` ms. The first ask is always due. */
  private due(id: string, gap: number): boolean {
    if (this.asked.has(id)) return false;
    const t = this.now();
    if (t - (this.lastAsk.get(id) ?? -Infinity) < gap) return false;
    this.lastAsk.set(id, t);
    return true;
  }

  private ask(id: string, source: SourceRef): void {
    if (this.asked.has(id)) return;
    this.asked.add(id);
    const first = this.batch.length === 0;
    this.batch.push(source);
    if (!first) return;
    this.later(() => {
      const go = this.batch;
      this.batch = [];
      const ids = go.map((s) => JSON.stringify(s));
      void this.baker
        .warm(go)
        .catch(() => {})
        .then(() => {
          for (const i of ids) this.asked.delete(i);
          this.onReady();
        });
    });
  }
}
