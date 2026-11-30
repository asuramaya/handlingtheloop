// Keep both, measured wins (operator, 2026-11-18: "label them, don't drop, possibly keep both but
// which wins?"), run against SQLite with the real migrations.
import { describe, expect, it } from "vitest";
import { sqliteD1 } from "../testing/sqliteD1";
import { exportAnalysisLine, listAnalysis, setAnalysisReference, THIRD_PARTY_ANALYSIS_VERSION, upsertAnalysis } from "./analysis";

const V = "dQw4w9WgXcQ";

async function lookup(db: ReturnType<typeof sqliteD1>, bpm: number, key: string) {
  // What /api/features does: the guarded version-0 write, then the reference beside it.
  await upsertAnalysis(db, { videoId: V, bpm, key, version: THIRD_PARTY_ANALYSIS_VERSION });
  await setAnalysisReference(db, V, { bpm, key, source: "acousticbrainz" });
}

describe("analysis reference", () => {
  it("a lookup alone: the row is the reference, labelled as such", async () => {
    const db = sqliteD1();
    await lookup(db, 113, "4A");
    const [r] = await listAnalysis(db);
    const line = exportAnalysisLine(r, undefined);
    expect(line).toMatchObject({ bpm: 113, key: "4A", version: 0, source: "reference", reference: { bpm: 113, key: "4A", source: "acousticbrainz" } });
  });

  it("a measurement after a lookup wins the main fields and keeps the reference", async () => {
    const db = sqliteD1();
    await lookup(db, 113, "4A");
    await upsertAnalysis(db, { videoId: V, bpm: 113.4, key: "4A", keyName: "F minor", duration: 213, version: 3 });
    const line = exportAnalysisLine((await listAnalysis(db))[0], { isrc: "GBARL9300135", mbid: null });
    expect(line).toMatchObject({ bpm: 113.4, version: 3, source: "measured", reference: { bpm: 113, key: "4A" }, isrc: "GBARL9300135" });
  });

  it("a lookup after a measurement cannot take the main fields, but is kept beside them", async () => {
    const db = sqliteD1();
    await upsertAnalysis(db, { videoId: V, bpm: 120, key: "8B", version: 3 });
    await lookup(db, 60, "8A"); // a half-tempo, wrong-mode database answer
    const line = exportAnalysisLine((await listAnalysis(db))[0], undefined);
    expect(line).toMatchObject({ bpm: 120, key: "8B", source: "measured", reference: { bpm: 60, key: "8A" } });
  });

  it("a plain measurement exports no reference", async () => {
    const db = sqliteD1();
    await upsertAnalysis(db, { videoId: V, bpm: 120, key: "8B", version: 3 });
    expect(exportAnalysisLine((await listAnalysis(db))[0], undefined)).toMatchObject({ source: "measured", reference: null, isrc: null });
  });
});
