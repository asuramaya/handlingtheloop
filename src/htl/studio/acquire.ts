// SOURCE ACQUIRE — get a block's source audio on THIS board without the track being on a deck.
//
// A block owns its source (§3.2): it must keep sounding after its deck loads another track, and a late
// joiner who never had the track must still hear it. The bake layer (bake.ts) asks for a region of a
// track; this answers from the cheapest place that has it, in order:
//   1. a DECK holding the track   — zero-copy; the only path that can give a STEM subset;
//   2. the decoded-track cache    — a recently loaded track still in memory (trackCache.ts);
//   3. the stored audio bytes     — this device's saved copy (audioCache getAudio), decoded;
//   4. a download                 — the network (fetchYouTubeAudio), then saved and decoded.
// ★ No audio crosses the room: every board derives the region from its own copy of the track.
//
// ★ MEMORY. Decoding a whole track to cut a 2-second region is the expensive part (a 4-minute stereo
// track is ~90 MB of float32). So off-deck decodes run ONE AT A TIME (a queue), the decoded buffer is
// held only until the bake layer releases the track (it copies the region out first — bake.ts never
// keeps a shared slice), and it is then dropped.
//
// A stem SUBSET off-deck needs the track's stems, which only a deck holds today: that returns null
// ("unavailable"), and the bake retries the next time a deck loads the track. Flagged in the doc.

export interface RegionLikePcm {
  buffer: AudioBuffer;
  offset: number;
  duration: number;
  shared: boolean;
}

export interface AcquireDeps {
  /** Which deck holds `vid` now, if any. */
  deckFor: (vid: string) => "A" | "B" | null;
  /** That deck's region (Deck.regionPcm). */
  deckRegion: (deck: "A" | "B", start: number, end: number, stems?: readonly string[]) => Promise<RegionLikePcm | null>;
  /** A decoded copy still in memory (trackCache), or null. */
  cached: (vid: string) => AudioBuffer | null;
  /** This device's stored bytes for the track, or null. */
  stored?: (vid: string) => Promise<ArrayBuffer | null>;
  /** Download the track's bytes (and save them), or null. */
  download?: (vid: string) => Promise<ArrayBuffer | null>;
  decode: (bytes: ArrayBuffer) => Promise<AudioBuffer>;
}

export class SourceAcquirer {
  /** Off-deck decoded tracks held between acquire() and release(). */
  private readonly held = new Map<string, AudioBuffer>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: AcquireDeps) {}

  /** Make `vid` extractable. True when a deck holds it or its full mix is now decoded here. */
  acquire(vid: string): Promise<boolean> {
    if (this.d.deckFor(vid)) return Promise.resolve(true);
    if (this.held.has(vid)) return Promise.resolve(true);
    const cached = this.d.cached(vid);
    if (cached) {
      this.held.set(vid, cached);
      return Promise.resolve(true);
    }
    // One off-deck decode at a time: queue behind whatever is decoding now.
    const run = this.queue.then(async () => {
      if (this.held.has(vid)) return true;
      const bytes = (await this.d.stored?.(vid).catch(() => null)) ?? (await this.d.download?.(vid).catch(() => null)) ?? null;
      if (!bytes) return false;
      try {
        this.held.set(vid, await this.d.decode(bytes));
        return true;
      } catch {
        return false;
      }
    });
    this.queue = run.catch(() => false);
    return run;
  }

  /** A region of an acquired track. A stem subset is only available from a deck. */
  async regionPcm(vid: string, start: number, end: number, stems?: readonly string[]): Promise<RegionLikePcm | null> {
    const deck = this.d.deckFor(vid);
    if (deck) return this.d.deckRegion(deck, start, end, stems);
    if (stems && stems.length) return null; // needs the track's stems: only a deck has them (retried on load)
    const buf = this.held.get(vid) ?? this.d.cached(vid); // a clip still in memory plays before its bake lands
    if (!buf || !(end > start) || start >= buf.duration) return null;
    return { buffer: buf, offset: start, duration: Math.min(end, buf.duration) - start, shared: true };
  }

  /** The bake layer has copied what it needs: drop the decoded track. */
  release(vid: string): void {
    this.held.delete(vid);
  }

  /** Off-deck tracks currently held (for tests / diagnostics). */
  get holding(): number {
    return this.held.size;
  }
}
