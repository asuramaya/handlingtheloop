import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "../../server/testing/sqliteD1";

// What the engine was asked with, per call — the point of this file.
const asked: { fingerprint: string | null | undefined; acoustidKey: string | null | undefined }[] = [];
vi.mock("../../server/identify/engine", async (orig) => ({
  ...(await orig<typeof import("../../server/identify/engine")>()),
  identifyTrack: async (input: { fingerprint?: string | null }, deps: { acoustidKey?: string | null }) => {
    asked.push({ fingerprint: input.fingerprint, acoustidKey: deps.acoustidKey });
    return { hint: { title: "", artist: "", duration: null }, verdict: { decision: "none", chosen: null }, candidates: [], tried: deps.acoustidKey ? ["acoustid", "deezer"] : ["deezer"] };
  },
}));
// The server's own fingerprint: "SERVER-FP" when R2 holds a copy, null otherwise.
let copyCached = false;
vi.mock("../../server/fingerprint", () => ({ fingerprintCachedAudio: async () => (copyCached ? "SERVER-FP" : null) }));

import { handleCatalogRoutes } from "./catalog";

const VID = "vidIDENT001";
async function identify(db: ReturnType<typeof sqliteD1>, body: Record<string, unknown>) {
  const env = { DB: db, AUDIO: {}, ACOUSTID_API_KEY: "test-key" } as never;
  const req = new Request("https://x/api/identify", { method: "POST", body: JSON.stringify({ videoId: VID, ...body }) });
  const res = await handleCatalogRoutes(new URL("https://x/api/identify"), req, env, { waitUntil: () => {} } as never);
  return (await res!.json()) as { needsFingerprint?: boolean };
}

describe("/api/identify never uses the client's fingerprint", () => {
  beforeEach(() => {
    asked.length = 0;
    copyCached = false;
  });

  it("a client-sent fingerprint is ignored; with no cached copy the catalogues decide alone", async () => {
    const db = sqliteD1();
    const r = await identify(db, { fingerprint: "FORGED-FP-OF-ANOTHER-SONG", duration: 200 });
    expect(asked).toEqual([{ fingerprint: null, acoustidKey: null }]);
    expect(r.needsFingerprint).toBe(false); // and the client is not asked to decode for one
  });

  it("once the server holds a copy, its OWN fingerprint goes to AcoustID", async () => {
    const db = sqliteD1();
    await identify(db, {}); // catalogues first, no copy yet
    copyCached = true;
    await identify(db, { fingerprint: "FORGED-FP-OF-ANOTHER-SONG" });
    expect(asked.at(-1)).toEqual({ fingerprint: "SERVER-FP", acoustidKey: "test-key" });
  });
});
