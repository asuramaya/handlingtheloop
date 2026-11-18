// The Hugging Face export, driven through the real admin handler against SQLite. A TDZ (the identity
// map read before it was declared) made it throw on any non-empty table, and no test ran it.
import { describe, expect, it, vi } from "vitest";
import { memoryR2, sqliteD1 } from "./testing/sqliteD1";
import { setAnalysisReference, upsertAnalysis } from "./db/analysis";

vi.mock("./access", () => ({ verifyAccess: async () => ({ ok: true, email: "admin@example.test" }) }));
const { handleAdmin } = await import("./admin");

describe("hugging face export", () => {
  it("publishes every row with its provenance and the reference beside a measurement", async () => {
    const db = sqliteD1();
    await upsertAnalysis(db, { videoId: "vidAAAAAAAA", bpm: 64, key: "8A", version: 0 });
    await upsertAnalysis(db, { videoId: "vidAAAAAAAA", bpm: 128, key: "8A", version: 3 });
    await setAnalysisReference(db, "vidAAAAAAAA", { bpm: 64, key: "8A", source: "acousticbrainz" });
    await upsertAnalysis(db, { videoId: "vidBBBBBBBB", bpm: 90, key: "1B", version: 0 });
    let sent = "";
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (String(u).includes("/commit/")) sent = String(init?.body ?? "");
      return new Response("{}");
    });
    try {
      const res = await handleAdmin(
        new Request("https://admin.example.test/api/export", { method: "POST" }),
        { DB: db, AUDIO: memoryR2(), HF_TOKEN: "test" } as never,
        { waitUntil() {} },
      );
      expect(await res.json()).toMatchObject({ exported: 2 });
    } finally {
      vi.unstubAllGlobals();
    }
    const file = sent
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((l) => l.value?.path === "analysis.jsonl");
    const lines = Buffer.from(file.value.content, "base64").toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
    const byId = Object.fromEntries(lines.map((l: { video_id: string }) => [l.video_id, l]));
    expect(byId.vidAAAAAAAA).toMatchObject({ bpm: 128, source: "measured", reference: { bpm: 64, source: "acousticbrainz" } });
    expect(byId.vidBBBBBBBB).toMatchObject({ bpm: 90, source: "reference", version: 0 });
  });
});
