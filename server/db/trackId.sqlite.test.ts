import { describe, expect, it } from "vitest";
import { sqliteD1 } from "../testing/sqliteD1";
import { setManualIdentity } from "./trackId";
import { upsertRecordingMeta } from "./recordingMeta";

describe("an admin's label is the admin's", () => {
  it("setManualIdentity stores the label as manual, so a later engine pass cannot replace it", async () => {
    const db = sqliteD1();
    await setManualIdentity(db, "vidMANUAL01", { isrc: "USAAA2600001", artist: "A", title: "T", label: "Right Label" });
    // The engine later finds the same recording with a different label.
    await upsertRecordingMeta(db, { isrc: "USAAA2600001", label: "Wrong Label", source: "engine" });
    const row = db.raw.prepare("SELECT label, source FROM recording_meta WHERE isrc = ?").get("USAAA2600001") as { label: string; source: string };
    expect(row.label).toBe("Right Label");
  });
});
