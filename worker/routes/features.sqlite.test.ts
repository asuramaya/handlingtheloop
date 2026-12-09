import { describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "../../server/testing/sqliteD1";

// The public DBs are not asked: every ISRC "has" 128 BPM in A minor.
vi.mock("../../server/features", () => ({ featuresByIsrc: async () => ({ bpm: 128, key: "Am" }) }));

import { handleCatalogRoutes } from "./catalog";

const VID = "vidFEATURE1";

async function ask(db: ReturnType<typeof sqliteD1>, isrc: string) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as Parameters<typeof handleCatalogRoutes>[3];
  const res = await handleCatalogRoutes(new URL(`https://x/api/features?isrc=${isrc}&v=${VID}`), new Request("https://x/"), { DB: db } as never, ctx);
  await Promise.all(pending);
  return res!;
}
const stored = (db: ReturnType<typeof sqliteD1>) =>
  db.raw.prepare("SELECT bpm, ref_bpm FROM track_analysis WHERE video_id = ?").get(VID) as { bpm: number; ref_bpm: number } | undefined;

describe("GET /api/features stores only pairings the server made", () => {
  it("answers but does not store for an ISRC the server never tied to this video", async () => {
    const db = sqliteD1();
    const res = await ask(db, "USXXX2600001");
    expect(((await res.json()) as { features: { bpm: number } }).features.bpm).toBe(128);
    expect(stored(db)).toBeUndefined();
  });

  it("stores for the radio memo's own pairing (the app's real use)", async () => {
    const db = sqliteD1();
    db.raw.prepare("CREATE TABLE IF NOT EXISTS isrc_video (isrc TEXT PRIMARY KEY, video_id TEXT NOT NULL, title TEXT, artist TEXT, updated_at INTEGER NOT NULL)").run();
    db.raw.prepare("INSERT INTO isrc_video (isrc, video_id, updated_at) VALUES (?,?,0)").run("USAAA2600002", VID);
    await ask(db, "USAAA2600002");
    expect(stored(db)?.ref_bpm).toBe(128);
  });
});
