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
// A stem SUBSET off-deck is mixed here from the track's finished stems (this device's saved set, else the
// shared one), ONE STEM AT A TIME as int16: a room's guest has the host's "drums only" pad without that
// track on a deck. Nothing is separated for it: no finished set = null ("unavailable"), retried later.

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
  /** One finished stem of the track (int16 stereo), or null when there is no finished set. */
  stem?: (vid: string, name: string) => Promise<StemPcm | null>;
  toBuffer?: (channels: Float32Array[], sampleRate: number) => AudioBuffer;
  /** How many decoded stems to keep between regions of one track (a phone: 1). */
  stemHold?: number;
}

export interface StemPcm {
  L: Int16Array;
  R: Int16Array;
  sampleRate: number;
}

/** [start, end) seconds of `stems` summed, as float32 stereo. Pure. */
export function mixStems(stems: readonly StemPcm[], start: number, end: number): { channels: Float32Array[]; sampleRate: number } | null {
  const sr = stems[0]?.sampleRate;
  if (!sr || stems.some((s) => s.sampleRate !== sr)) return null;
  const from = Math.max(0, Math.round(start * sr));
  const n = Math.min(Math.max(...stems.map((s) => s.L.length)), Math.round(end * sr)) - from;
  if (!(n > 0)) return null;
  const channels = [new Float32Array(n), new Float32Array(n)];
  for (const s of stems)
    [s.L, s.R].forEach((x, c) => {
      const out = channels[c];
      const m = Math.min(n, x.length - from);
      for (let i = 0; i < m; i++) out[i] += x[from + i] / 32768;
    });
  return { channels, sampleRate: sr };
}

export class SourceAcquirer {
  /** Off-deck decoded tracks held between acquire() and release(). */
  private readonly held = new Map<string, AudioBuffer>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Decoded stems held between acquire() and release(), oldest first ("vid:stem"). */
  private readonly stems = new Map<string, StemPcm>();

  constructor(private readonly d: AcquireDeps) {}

  /** How many acquire()s of each track are not released yet: the last one out drops the audio. */
  private readonly uses = new Map<string, number>();

  /** Make `vid` extractable. True when a deck holds it or its full mix is now decoded here. */
  async acquire(vid: string, mix = true): Promise<boolean> {
    this.uses.set(vid, (this.uses.get(vid) ?? 0) + 1);
    const ok = await this.fetch(vid, mix).catch(() => false);
    if (!ok) this.release(vid);
    return ok;
  }

  private fetch(vid: string, mix: boolean): Promise<boolean> {
    if (!mix) return Promise.resolve(true); // stem regions only: regionPcm fetches the stems it needs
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

  /** A region of an acquired track: from the deck holding it, else from the decoded mix or its stems. */
  async regionPcm(vid: string, start: number, end: number, stems?: readonly string[]): Promise<RegionLikePcm | null> {
    const deck = this.d.deckFor(vid);
    if (deck) {
      const got = await this.d.deckRegion(deck, start, end, stems);
      if (got || !stems?.length) return got; // the deck has the track but not (yet) its stems: go on
    }
    if (stems && stems.length) return this.stemRegion(vid, start, end, stems);
    const buf = this.held.get(vid) ?? this.d.cached(vid); // a clip still in memory plays before its bake lands
    if (!buf || !(end > start) || start >= buf.duration) return null;
    return { buffer: buf, offset: start, duration: Math.min(end, buf.duration) - start, shared: true };
  }

  private async stemRegion(vid: string, start: number, end: number, names: readonly string[]): Promise<RegionLikePcm | null> {
    if (!this.d.stem || !this.d.toBuffer) return null;
    const parts: { channels: Float32Array[]; sampleRate: number }[] = [];
    for (const name of names) {
      const key = `${vid}:${name}`;
      const pcm = this.stems.get(key) ?? (await this.d.stem(vid, name).catch(() => null));
      if (!pcm) return null;
      this.stems.delete(key);
      this.stems.set(key, pcm);
      for (const k of this.stems.keys()) if (this.stems.size > (this.d.stemHold ?? 1)) this.stems.delete(k);
      const cut = mixStems([pcm], start, end); // cut now, so only one stem need be whole at a time
      if (!cut) return null;
      parts.push(cut);
    }
    const sr = parts[0].sampleRate;
    if (parts.some((p) => p.sampleRate !== sr)) return null;
    const out = parts[0].channels;
    for (const p of parts.slice(1)) p.channels.forEach((x, c) => { for (let i = 0; i < Math.min(x.length, out[c].length); i++) out[c][i] += x[i]; });
    const buffer = this.d.toBuffer(out, sr);
    return { buffer, offset: 0, duration: buffer.duration, shared: false };
  }

  /** The bake layer has copied what it needs: drop the decoded track. */
  release(vid: string): void {
    const left = (this.uses.get(vid) ?? 1) - 1;
    if (left > 0) return void this.uses.set(vid, left);
    this.uses.delete(vid);
    for (const k of [...this.stems.keys()]) if (k.startsWith(`${vid}:`)) this.stems.delete(k);
    this.held.delete(vid);
  }

  /** Off-deck tracks currently held (for tests / diagnostics). */
  get holding(): number {
    return this.held.size;
  }
}
