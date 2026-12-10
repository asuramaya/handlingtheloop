// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FP_MAX_BYTES, fingerprintCachedAudio, type EncodedFingerprinter } from "./index";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// 20 s of synthetic tones, encoded like YouTube's audio: fragmented MP4, AAC, 44.1 kHz stereo.
const FIXTURE = new Uint8Array(readFileSync(here("./fixtures/tones.m4a")));

/** The real wasm, loaded the way Node can (the Worker gets it as a compiled module instead). */
async function realWasm(): Promise<EncodedFingerprinter> {
  const glue = await import("./wasm/htl_fingerprint_server.js");
  glue.initSync({ module: readFileSync(here("./wasm/htl_fingerprint_server_bg.wasm")) });
  return (bytes) => glue.fingerprint_encoded(bytes, 120) ?? null;
}

function bucket(obj: { bytes: Uint8Array; type?: string; size?: number } | null) {
  return {
    head: async () => (obj ? { size: obj.size ?? obj.bytes.length, httpMetadata: { contentType: obj.type ?? "audio/mp4" } } : null),
    get: async () =>
      obj ? { size: obj.bytes.length, httpMetadata: { contentType: obj.type ?? "audio/mp4" }, arrayBuffer: async () => obj.bytes.slice().buffer } : null,
  };
}

describe("the server fingerprints its own cached copy", () => {
  it("decodes a fragmented MP4/AAC copy and fingerprints it (AcoustID format)", async () => {
    const fp = await fingerprintCachedAudio(bucket({ bytes: FIXTURE }), "vidFINGER01", realWasm);
    expect(fp).toMatch(/^[A-Za-z0-9_-]{100,}$/);
    // Deterministic: the same copy always gives the same fingerprint.
    expect(await fingerprintCachedAudio(bucket({ bytes: FIXTURE }), "vidFINGER01", realWasm)).toBe(fp);
  });

  it("gives up (null) rather than guess: no copy, a WebM copy, a copy too long to decode, garbage", async () => {
    expect(await fingerprintCachedAudio(bucket(null), "vidFINGER01", realWasm)).toBeNull();
    expect(await fingerprintCachedAudio(bucket({ bytes: FIXTURE, type: "audio/webm" }), "vidFINGER01", realWasm)).toBeNull();
    expect(await fingerprintCachedAudio(bucket({ bytes: FIXTURE, size: FP_MAX_BYTES + 1 }), "vidFINGER01", realWasm)).toBeNull();
    expect(await fingerprintCachedAudio(bucket({ bytes: new Uint8Array(5000).fill(7) }), "vidFINGER01", realWasm)).toBeNull();
  });

  it("a loader that throws never breaks identification", async () => {
    const broken = async (): Promise<EncodedFingerprinter> => {
      throw new Error("wasm unavailable");
    };
    expect(await fingerprintCachedAudio(bucket({ bytes: FIXTURE }), "vidFINGER01", broken)).toBeNull();
  });
});
