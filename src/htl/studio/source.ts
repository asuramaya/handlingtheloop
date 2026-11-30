// SOURCE REFS — a block owns what it plays (docs/daw-layer.md §3.2, stage 2).
//
// ★ WHY THIS EXISTS. A sampler region pad is keyed by videoId in RegionDesc — good — but it is
// ROUTED BY PAD INDEX (0-7 master, 8-15 deck A, 16-23 deck B) and plays only while that track is
// loaded on that deck. "Hard Cocktail's drums at bar 9" has to be true whether or not Hard Cocktail
// is on deck B right now. So an arranged block pins its own source here and plays through its own
// voice; the deck becomes one way to AUTHOR a block, never a dependency for playing one.
//
// ★ THE DOCUMENT HOLDS REFERENCES, NEVER AUDIO (§6 I1). A SourceRef is ~100 bytes of control data:
// which track, which seconds, which stems. Each device derives the audio itself.
//
// ★ CONTENT-ADDRESSED BAKES (§6 I6). bakeKey() hashes everything that determines the materialized
// PCM — the source, the bake format and the engine version — so two devices that bake the same
// block get the same key, and an engine change invalidates every stale bake automatically instead
// of serving audio rendered by different DSP.

import { ENGINE_VERSION, type StemName } from "../room/protocol";

/** Everything needed to derive a block's audio from a track, and nothing about where it is loaded. */
export interface SourceRef {
  readonly videoId: string;
  /** Seconds into the SOURCE track. end > start. */
  readonly start: number;
  readonly end: number;
  /** The stem subset to sum. Absent/empty = the full mix. Order-insensitive. */
  readonly stems?: readonly StemName[];
}

/** The shape a sampler region pad already persists (useSampler.ts RegionDesc), minus its UI fields. */
export interface RegionLike {
  start: number;
  end: number;
  stems?: readonly StemName[];
  stem?: StemName; // legacy single-stem field, read for back-compat only
}

/**
 * Pin a region pad's slice as a SourceRef. This is the bridge from what a pad BORROWS (its deck's
 * loaded track) to what a block OWNS. Returns null for a region that cannot describe audio.
 */
export function fromRegion(videoId: string, r: RegionLike): SourceRef | null {
  if (!videoId || !(r.end > r.start) || r.start < 0) return null;
  const stems = r.stems?.length ? r.stems : r.stem ? [r.stem] : undefined;
  return normalizeSource({ videoId, start: r.start, end: r.end, stems });
}

const STEM_ORDER: readonly StemName[] = ["drums", "bass", "vocals", "other"];

/**
 * One canonical form per meaning: stems de-duplicated and ordered, a full set (all four) collapsed
 * to "full mix", times rounded to the microsecond. Two refs that describe the same audio must
 * produce the same bake key; without this, ["bass","drums"] and ["drums","bass"] would bake twice.
 */
export function normalizeSource(s: SourceRef): SourceRef {
  const us = (x: number) => Math.round(x * 1e6) / 1e6;
  let stems = s.stems ? STEM_ORDER.filter((n) => s.stems!.includes(n)) : undefined;
  if (stems && (stems.length === 0 || stems.length === STEM_ORDER.length)) stems = undefined;
  return stems ? { videoId: s.videoId, start: us(s.start), end: us(s.end), stems } : { videoId: s.videoId, start: us(s.start), end: us(s.end) };
}

/**
 * The bake format. Bump it when what a bake CONTAINS changes (sample layout, a warp step being added),
 * so old bakes stop matching instead of being misread. v1 is the raw extracted region: tempo is
 * applied at play time by playbackRate, the way region pads already tempo-sync.
 */
export const BAKE_FORMAT = 1;

/** Content address of a source's materialized audio on this engine. Async: uses SubtleCrypto SHA-256. */
export async function bakeKey(s: SourceRef, engineVersion: number = ENGINE_VERSION, format: number = BAKE_FORMAT): Promise<string> {
  const n = normalizeSource(s);
  // Canonical JSON: fixed key order, so the hash depends only on meaning.
  const canon = JSON.stringify([format, engineVersion, n.videoId, n.start, n.end, n.stems ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canon));
  return "bake:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
