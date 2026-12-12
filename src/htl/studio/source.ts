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
/**
 * ★ A CLIP IS A SOURCE TOO (operator, 2026-12-11: one pad matrix; "record mic samples and import into any
 * given pad"). Owned audio (a recording, an imported file) rides the same SourceRef as a track slice, its
 * `videoId` being `clip:<id>`: the account clip library's id (server/samples.ts), or `clip:local-…` while
 * it is not uploaded (signed out, or still uploading; this device only). start/end are seconds into the
 * clip. Everything keyed by a source (bakes, the acquirer, the room's kit ops) then works unchanged.
 */
export const CLIP_PREFIX = "clip:";
export const isClip = (videoId: string | null | undefined): boolean => !!videoId && videoId.startsWith(CLIP_PREFIX);
export const isLocalClip = (videoId: string | null | undefined): boolean => !!videoId && videoId.startsWith(CLIP_PREFIX + "local-");
export const clipVid = (id: string): string => CLIP_PREFIX + id;
export const clipIdOf = (videoId: string): string => videoId.slice(CLIP_PREFIX.length);

export interface SourceRef {
  readonly videoId: string;
  /** Seconds into the SOURCE track. end > start. */
  readonly start: number;
  readonly end: number;
  /** The stem subset to sum. Absent/empty = the full mix. Order-insensitive. */
  readonly stems?: readonly StemName[];
  /** ★ THE SOUND AS IT WAS HEARD (operator, 2026-12-01: "everything gets played back as the raw
   *  sample not like i hear it in the deck … and if i modify it i lose the sound i had created").
   *  The deck's effects at the moment of the grab — its EQ and master-chain devices, with their
   *  settings — PRINTED into the audio when it is baked. Data, not audio: every device renders the
   *  same print from the same track, and turning the deck's knobs afterwards changes nothing here. */
  readonly fx?: FxPrint;
  /** SAMPLE SHAPE (the sample editor, Ableton's clip/Simpler controls): played BACKWARDS, and faded in /
   *  out (seconds). Rendered into the bake, so every voice and every board plays the same shape. */
  readonly rev?: boolean;
  readonly fadeIn?: number;
  readonly fadeOut?: number;
}

/** A printed effects chain: devices in signal order, each with its settings (Fx.ts snapshotParams). */
export interface FxPrint {
  readonly chain: readonly { readonly kind: string; readonly params: Readonly<Record<string, number>> }[];
}

const FX_KINDS = new Set(["eq", "delay", "reverb", "saturator", "crush", "mod", "gate", "noise", "comp"]);
export const MAX_FX_DEVICES = 12;

/** A print, canonical: known kinds only, finite params rounded, key-sorted (so equal prints hash equal). Null when empty. */
export function normalizeFx(v: unknown): FxPrint | undefined {
  const c = (v as { chain?: unknown } | null | undefined)?.chain;
  if (!Array.isArray(c)) return undefined;
  const chain: { kind: string; params: Record<string, number> }[] = [];
  for (const d of c.slice(0, MAX_FX_DEVICES)) {
    const kind = (d as { kind?: unknown })?.kind;
    const ps = (d as { params?: unknown })?.params;
    if (typeof kind !== "string" || !FX_KINDS.has(kind) || !ps || typeof ps !== "object") continue;
    const params: Record<string, number> = {};
    for (const k of Object.keys(ps).sort().slice(0, 64)) {
      const x = (ps as Record<string, unknown>)[k];
      if (typeof x === "number" && Number.isFinite(x)) params[k] = Math.round(x * 1e4) / 1e4;
    }
    chain.push({ kind, params });
  }
  return chain.length ? { chain } : undefined;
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
  const fx = normalizeFx(s.fx);
  const len = us(s.end) - us(s.start);
  const fade = (x: unknown) => (typeof x === "number" && x > 0.0005 ? Math.round(Math.min(x, len) * 1e4) / 1e4 : 0);
  const fi = fade(s.fadeIn);
  const fo = fade(s.fadeOut);
  return { videoId: s.videoId, start: us(s.start), end: us(s.end), ...(stems ? { stems } : {}), ...(fx ? { fx } : {}), ...(s.rev === true ? { rev: true } : {}), ...(fi ? { fadeIn: fi } : {}), ...(fo ? { fadeOut: fo } : {}) };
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
  // (A print is appended only when there is one, so every bake made before prints existed keeps its key.)
  const shape = n.rev || n.fadeIn || n.fadeOut ? [{ rev: !!n.rev, fadeIn: n.fadeIn ?? 0, fadeOut: n.fadeOut ?? 0 }] : [];
  const canon = JSON.stringify([format, engineVersion, n.videoId, n.start, n.end, n.stems ?? null, ...(n.fx ? [n.fx] : []), ...shape]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canon));
  return "bake:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Shape a sample's audio IN PLACE as its SourceRef says: reversed, then faded in / out (linear). */
export function shapeChannels(channels: Float32Array[], sampleRate: number, s: Pick<SourceRef, "rev" | "fadeIn" | "fadeOut">): void {
  for (const c of channels) {
    if (s.rev) c.reverse();
    const n = c.length;
    const fi = Math.min(n, Math.round((s.fadeIn ?? 0) * sampleRate));
    for (let i = 0; i < fi; i++) c[i] *= i / fi;
    const fo = Math.min(n, Math.round((s.fadeOut ?? 0) * sampleRate));
    for (let i = 0; i < fo; i++) c[n - 1 - i] *= i / fo;
  }
}
