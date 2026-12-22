// MATERIALIZATION — bake each block's audio once, locally; play it as a plain buffer (§5, stage 2).
//
// ★ WHY. A block is a short REGION, not a track: "bars 17-19 of Terra Beppin, drums only" is a few
// seconds of one stem. So an arrangement's working set is the sum of its blocks' regions, not of its
// source tracks — the order-of-magnitude reduction that lets an arrangement open on a phone, where
// trackCache holds only 2 decoded tracks. Baking walks the sources ONE AT A TIME (load, extract every
// region that needs it, release), so peak memory is one source plus the bakes, never all sources.
//
// ★ READINESS NEVER GATES TIME (§6 I4). voice() is SYNCHRONOUS and returns null for anything not yet
// baked; the scheduler plays what is ready and leaves the rest silent. Nothing here ever makes a
// playing timeline wait for audio — a device that paused for audio would drift out of time with every
// other device, and that is the failure a shared timeline does not recover from.
//
// ★ CAPABILITY NEVER ENTERS THE DOCUMENT (§6 I5). A source this device cannot produce (a stem subset
// on a device with no stems, a track it cannot fetch) is "unavailable" HERE, as local state. The block
// itself is unchanged and plays wherever it can.
//
// ★ A SHARED REGION IS COPIED BEFORE IT IS KEPT. Deck.regionPcm may return `shared: true` — a slice
// of a LIVE deck buffer that "the memory pager owns" and must never be cached or retained. Storing it
// as-is would pin memory the pager is trying to free, the same family as the iOS OOM thread
// (971d5eb2). copyRegion() always produces private PCM.
//
// Storage is an injected key-value store (BakeKv) so this file has no IndexedDB in it; the app adapts
// persistence/audioCache's hardened store under the "bake:" key prefix. A bake is re-derivable cache,
// so losing one is always safe.

import type { SourceRef } from "./source";
import { bakeKey, normalizeSource, shapeChannels } from "./source";

/** One channel per entry, Float32 PCM. */
export interface BakeKv {
  get(key: string): Promise<ArrayBuffer[] | null>;
  put(key: string, channels: ArrayBuffer[]): Promise<void>;
  delete(key: string): Promise<void>;
}

/** What baking needs from the engine — injected, so this is testable without audio. */
export interface BakeDeps {
  /** Make `videoId` loaded somewhere it can be extracted from; resolve false if it cannot be. */
  /** `mix` false = every region wanted from it is a stem subset: the full mix need not be decoded. */
  acquire(videoId: string, mix?: boolean): Promise<boolean>;
  /** The region's PCM (Deck.regionPcm's contract), or null if this device cannot produce it. */
  regionPcm(videoId: string, start: number, end: number, stems?: readonly string[]): Promise<RegionPcmLike | null>;
  /** Release the source once every region that needed it is baked (frees the deck/cache slot). */
  release(videoId: string): void;
  /** Build an AudioBuffer from stored channels (ctx.createBuffer + copyToChannel). */
  toBuffer(channels: Float32Array[], sampleRate: number): AudioBuffer;
  /** PRINT a source's effects into its audio (SourceRef.fx) — an offline render of the chain, tail
   *  included. Absent: a print is ignored (raw audio). */
  print?(channels: Float32Array[], sampleRate: number, fx: NonNullable<SourceRef["fx"]>): Promise<{ channels: Float32Array[]; sampleRate: number }>;
}

export interface RegionPcmLike {
  buffer: Pick<AudioBuffer, "numberOfChannels" | "sampleRate" | "getChannelData" | "length">;
  offset: number;
  duration: number;
  shared: boolean;
}

export type Readiness = "ready" | "baking" | "pending" | "unavailable";

/** Copy [offset, offset+duration) out of a region into PRIVATE channels — never a view of the source. */
export function copyRegion(r: RegionPcmLike): { channels: Float32Array[]; sampleRate: number } {
  const sr = r.buffer.sampleRate;
  const from = Math.max(0, Math.round(r.offset * sr));
  const n = Math.max(0, Math.min(r.buffer.length - from, Math.round(r.duration * sr)));
  const channels: Float32Array[] = [];
  for (let c = 0; c < r.buffer.numberOfChannels; c++) {
    const out = new Float32Array(n);
    out.set(r.buffer.getChannelData(c).subarray(from, from + n)); // .set copies; subarray alone would alias
    channels.push(out);
  }
  return { channels, sampleRate: sr };
}

// Stored layout: channel buffers followed by one 8-byte header [sampleRate f64]. Kept in the same
// ArrayBuffer[] shape the stem store already uses, so no schema change is needed to persist bakes.
export function encode(channels: Float32Array[], sampleRate: number): ArrayBuffer[] {
  const head = new Float64Array([sampleRate]);
  return [...channels.map((c) => c.slice().buffer as ArrayBuffer), head.buffer as ArrayBuffer];
}
export function decode(stored: ArrayBuffer[]): { channels: Float32Array[]; sampleRate: number } | null {
  if (stored.length < 2) return null;
  const head = new Float64Array(stored[stored.length - 1]);
  const sampleRate = head[0];
  if (!(sampleRate > 0) || head.length !== 1) return null;
  return { channels: stored.slice(0, -1).map((b) => new Float32Array(b)), sampleRate };
}

export interface BakerOptions {
  /** Upper bound on bytes held IN MEMORY as ready voices. Least-recently-used voices are dropped
   *  (they stay in the KV store and reload on demand). Phones should pass a small number. */
  memoryBudgetBytes?: number;
}

/**
 * Bakes sources and serves them as voices. One instance per arrangement session.
 */
export class Baker {
  private readonly ready = new Map<string, { buffer: AudioBuffer; bytes: number }>(); // insertion order = LRU
  private readonly state = new Map<string, Readiness>();
  private readonly keys = new Map<string, string>(); // source identity -> bake key
  private bytes = 0;
  private readonly budget: number;

  constructor(private readonly kv: BakeKv, private readonly deps: BakeDeps, opts: BakerOptions = {}) {
    this.budget = opts.memoryBudgetBytes ?? 64 * 1024 * 1024;
  }

  /** SYNCHRONOUS: the voice for this source if ready, else null (play silence). Never waits. */
  voice(key: string): AudioBuffer | null {
    const hit = this.ready.get(key);
    if (!hit) return null;
    this.ready.delete(key); // refresh LRU position
    this.ready.set(key, hit);
    return hit.buffer;
  }

  readiness(key: string): Readiness {
    return this.ready.has(key) ? "ready" : this.state.get(key) ?? "pending";
  }

  get memoryBytes(): number {
    return this.bytes;
  }

  /** The key for a source, computed once and remembered. */
  async keyOf(s: SourceRef): Promise<string> {
    const id = JSON.stringify(normalizeSource(s));
    const k = this.keys.get(id);
    if (k) return k;
    const key = await bakeKey(s);
    this.keys.set(id, key);
    return key;
  }

  /**
   * Make every source ready, ONE TRACK AT A TIME: stored bakes are loaded from the KV store; the
   * rest are grouped by videoId, and each track is acquired once, all its regions extracted, then
   * released before the next. Resolves when done; per-source failure marks that source
   * "unavailable" and never rejects the batch.
   */
  async warm(sources: readonly SourceRef[]): Promise<void> {
    const byTrack = new Map<string, { src: SourceRef; key: string }[]>();
    for (const src of sources) {
      const key = await this.keyOf(src);
      if (this.ready.has(key) || this.state.get(key) === "baking") continue;
      this.state.set(key, "baking"); // claimed before the first wait, so two warms never bake one sound twice
      const stored = await this.kv.get(key).catch(() => null);
      const dec = stored ? decode(stored) : null;
      if (dec) {
        this.admit(key, this.deps.toBuffer(dec.channels, dec.sampleRate));
        continue;
      }
      const n = normalizeSource(src);
      if (!byTrack.has(n.videoId)) byTrack.set(n.videoId, []);
      byTrack.get(n.videoId)!.push({ src: n, key });
    }
    for (const [videoId, items] of byTrack) {
      let acquired = false;
      try {
        acquired = await this.deps.acquire(videoId, items.some((x) => !x.src.stems?.length));
        for (const { src, key } of items) {
          if (!acquired) {
            this.state.set(key, "unavailable");
            continue;
          }
          const pcm = await this.deps.regionPcm(videoId, src.start, src.end, src.stems).catch(() => null);
          if (!pcm || !(pcm.duration > 0)) {
            this.state.set(key, "unavailable");
            continue;
          }
          let { channels, sampleRate } = copyRegion(pcm); // ★ never keep a shared slice
          // The sample's SHAPE (reverse, fades — the sample editor), then its effects (whose tails ring past it).
          if (src.rev || src.fadeIn || src.fadeOut) shapeChannels(channels, sampleRate, src);
          // The sound as it was heard: its effects printed in. ★ A failed print is NOT the raw audio: that is
          // another sound, and it would be stored under this one's key for good. Unavailable; tried again.
          if (src.fx && this.deps.print) {
            const printed = await this.deps.print(channels, sampleRate, src.fx).catch(() => null);
            if (!printed) {
              this.state.set(key, "unavailable");
              continue;
            }
            ({ channels, sampleRate } = printed);
          }
          // Ready the moment it is made; the store write follows on its own (operator, 2026-12-16: "loading
          // the sample has a significant delay on first load" — it waited on IndexedDB before it could be
          // drawn or played). A lost write only means baking again next session.
          this.admit(key, this.deps.toBuffer(channels, sampleRate));
          void this.kv.put(key, encode(channels, sampleRate)).catch(() => {});
        }
      } finally {
        // A throw anywhere above must not leave the rest marked "baking": warm() would skip them for good.
        for (const { key } of items) if (this.state.get(key) === "baking") this.state.set(key, "unavailable");
        if (acquired) this.deps.release(videoId);
      }
    }
  }

  private admit(key: string, buffer: AudioBuffer): void {
    const bytes = buffer.length * buffer.numberOfChannels * 4;
    const prev = this.ready.get(key);
    if (prev) this.bytes -= prev.bytes;
    this.ready.delete(key);
    this.ready.set(key, { buffer, bytes });
    this.bytes += bytes;
    this.state.set(key, "ready");
    // Evict least-recently-used voices from MEMORY (not from the store) until under budget — but
    // never the one just admitted, or a single oversize bake would thrash forever.
    for (const [k, v] of this.ready) {
      if (this.bytes <= this.budget || k === key) break;
      this.ready.delete(k);
      this.bytes -= v.bytes;
      this.state.set(k, "pending"); // re-warmable from the store
    }
  }
}

/** In-memory BakeKv — for tests, and for devices with no IndexedDB (a bake is cache; that is fine). */
export function memoryKv(): BakeKv & { size(): number } {
  const m = new Map<string, ArrayBuffer[]>();
  return {
    async get(k) { return m.get(k) ?? null; },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    size: () => m.size,
  };
}
