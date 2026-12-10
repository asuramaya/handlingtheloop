// ★ THE SERVER FINGERPRINTS ITS OWN COPY (operator, 2026-12-09: "server fingerprints"). /api/identify
// used to take the Chromaprint fingerprint the CLIENT computed, and nothing tied it to the video: a
// tampered client could name any recording against any never-identified upload and attach the wrong
// ISRC (wrong usage reports; a 451 if that recording was taken down). Now the Worker decodes the
// cached MP4/AAC in R2 itself (fingerprint/ crate, built with `--features decode` into ./wasm) and
// never uses a client's fingerprint.
//
// Measured: ~0.3 s locally, 565–656 ms of CPU in production (2026-12-10; wrangler.jsonc caps a request at
// 2 s), once per track (the verdict is cached in D1); the result differs from the browser's fingerprint of the same file by < 5% of bits,
// well inside what AcoustID matches (same-song re-encodes run 5–15%, different songs ~50%).
//
// What it cannot fingerprint — a WebM/Opus copy (no decoder here), a copy over FP_MAX_BYTES (long
// mixes; AcoustID could not name a mix anyway), or a video not cached yet — is identified from the
// catalogues alone. A not-yet-cached video is fingerprinted on a later call, once its copy exists.
//
// Rebuild the wasm after changing fingerprint/src (needs Rust + wasm-pack): pnpm build:fingerprint-server.
// It builds for speed (opt-level 3, about 40% faster than the crate's size-first "z", +40 KB); the
// browser build keeps "z" because there the download is what costs.

/** AcoustID matches on about the first two minutes (the browser uses the same). */
export const FP_SECONDS = 120;
/** The whole file is decoded (the MP4 reader walks its structure), so very long copies are skipped. */
export const FP_MAX_BYTES = 20_000_000;

export type EncodedFingerprinter = (bytes: Uint8Array) => string | null;

let loading: Promise<EncodedFingerprinter> | null = null;

/** The wasm fingerprinter, loaded once per isolate, on first use only. */
export function loadServerFingerprinter(): Promise<EncodedFingerprinter> {
  return (loading ??= (async () => {
    const [glue, wasm] = await Promise.all([import("./wasm/htl_fingerprint_server.js"), import("./wasm/htl_fingerprint_server_bg.wasm")]);
    glue.initSync({ module: wasm.default });
    return (bytes: Uint8Array) => glue.fingerprint_encoded(bytes, FP_SECONDS) ?? null;
  })().catch((e) => {
    loading = null; // a failed load is retried on the next call, not cached as broken for the isolate's life
    throw e;
  }));
}

interface AudioObject {
  size: number;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}
interface AudioBucket {
  head(key: string): Promise<{ size: number; httpMetadata?: { contentType?: string } } | null>;
  get(key: string): Promise<AudioObject | null>;
}

/** The server's fingerprint of its cached copy of a video, or null when it has no usable copy. */
export async function fingerprintCachedAudio(
  audio: AudioBucket,
  videoId: string,
  load: () => Promise<EncodedFingerprinter> = loadServerFingerprinter,
): Promise<string | null> {
  const key = `a/${videoId}`;
  const head = await audio.head(key).catch(() => null);
  if (!head || head.size > FP_MAX_BYTES) return null;
  if (!(head.httpMetadata?.contentType ?? "audio/mp4").includes("mp4")) return null; // WebM/Opus: no decoder here
  const obj = await audio.get(key).catch(() => null);
  if (!obj) return null;
  try {
    const fp = await load();
    return fp(new Uint8Array(await obj.arrayBuffer()));
  } catch {
    return null; // never let a decode failure break identification: the catalogues still run
  }
}
