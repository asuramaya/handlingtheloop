// The ledger, admin catalogue and stay-down SQL, run for real against SQLite (what D1 is) with the
// schema built from the migration files themselves. The pure report builders are tested in
// usageReport.test.ts; this file proves the statements those builders are fed by actually execute
// and join the way the code assumes.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Database } from "./db/core";
import { playsForPeriod, recordUsage, usagePeriods, periodOf, playStates, listenerSecondsToday, recordRejects, rejectsForPeriod } from "./db/usage";
import { listAdminActions, logAdminAction } from "./db/adminLog";
import { clearIdentity, getTrackId, identificationQueue, saveIdentification, setManualIdentity } from "./db/trackId";
import type { IdentifyResult } from "./identify/engine";
import { isTakenDown, listAdminTracks, logTakedown, videosForIsrc, identityCoverage } from "./db/admin";
import { aggregateUsage } from "./usageReport";

function d1(): D1Database {
  const db = new DatabaseSync(":memory:");
  for (const m of ["0002_community", "0003_takedowns", "0010_identity", "0028_isrc_video", "0030_usage_ledger", "0031_takedown_isrc", "0032_admin_actions", "0033_usage_gate", "0034_identity_engine"]) {
    db.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), "utf8"));
  }
  const plain = (r: unknown) => (r ? { ...(r as object) } : null);
  return {
    prepare(sql: string) {
      let vals: unknown[] = [];
      const stmt = {
        bind(...v: unknown[]) {
          vals = v;
          return stmt;
        },
        async first<T>() {
          return plain(db.prepare(sql).get(...(vals as never[]))) as T | null;
        },
        async all<T>() {
          return { results: db.prepare(sql).all(...(vals as never[])).map((r) => plain(r)) as T[], success: true };
        },
        async run() {
          const r = db.prepare(sql).run(...(vals as never[]));
          return { success: true, meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
  };
}

let db: D1Database;
const ISRC = "USRC17607839";
beforeEach(async () => {
  db = d1();
  const t = Date.now();
  for (const [v, title] of [
    ["vidAAAAAAAA", "Song (Official Video)"],
    ["vidBBBBBBBB", "Song lyric upload"],
    ["vidCCCCCCCC", "Unknown bootleg"],
  ]) {
    await db
      .prepare("INSERT INTO community_tracks (video_id, title, artist, duration, plays, cached_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind(v, title, "uploader", 200, 3, t, t)
      .run();
  }
  for (const v of ["vidAAAAAAAA", "vidBBBBBBBB"]) {
    await db
      .prepare("INSERT INTO track_identity (video_id, isrc, mbid, artist, title, source, updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind(v, ISRC, "mbid-1", "Real Artist", "Real Song", "acoustid", t)
      .run();
  }
});

describe("usage ledger SQL", () => {
  it("records deltas, snapshots the ISRC, and sums them per play", async () => {
    await recordUsage(db, "u1", "US", [
      { playId: "play-one-1", videoId: "vidAAAAAAAA", seconds: 40, role: "host", room: "dj", stems: true, source: "youtube" },
      { playId: "play-one-1", videoId: "vidAAAAAAAA", seconds: 20, role: "host", room: "dj", source: "youtube" },
      { playId: "play-two-2", videoId: "vidCCCCCCCC", seconds: 12, role: "audience", source: "youtube" },
    ]);
    await recordUsage(db, "dev:abc", "GB", [{ playId: "play-thr-3", videoId: "vidBBBBBBBB", seconds: 31, role: "audience", source: "youtube" }]);
    const period = periodOf(Date.now());
    const plays = await playsForPeriod(db, period);
    expect(plays.find((p) => p.playId === "play-one-1")).toMatchObject({ seconds: 60, isrc: ISRC, stems: true, title: "Real Song", artist: "Real Artist", duration: 200 });
    expect(plays.find((p) => p.playId === "play-two-2")).toMatchObject({ isrc: null, title: "Unknown bootleg" });
    const { totals, recordings } = aggregateUsage(period, plays);
    expect(recordings[0]).toMatchObject({ key: `isrc:${ISRC}`, plays: 2, seconds: 91, listeners: 2 });
    expect(recordings[0].videoIds.sort()).toEqual(["vidAAAAAAAA", "vidBBBBBBBB"]);
    expect(totals).toMatchObject({ plays: 2, shortPlays: 1, listeners: 2 }); // u1 + one anonymous device
    expect(await usagePeriods(db)).toEqual([period]);
  });

  it("re-joins identity at report time, so a recording identified later is reported under its ISRC", async () => {
    await recordUsage(db, "u1", "US", [{ playId: "late-id-01", videoId: "vidCCCCCCCC", seconds: 50, role: "solo", source: "youtube" }]);
    await db.prepare("INSERT INTO track_identity (video_id, isrc, source, updated_at) VALUES (?,?,?,?)").bind("vidCCCCCCCC", "GBAYE0601498", "acoustid", 1).run();
    const [p] = await playsForPeriod(db, periodOf(Date.now()));
    expect(p.isrc).toBe("GBAYE0601498");
  });

  it("inserts batches larger than one statement's bound-value limit", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ playId: `bulk-play-${i}`, videoId: "vidAAAAAAAA", seconds: 31, role: "solo" as const, source: "youtube" as const }));
    expect(await recordUsage(db, "u1", null, many)).toBe(40);
    expect((await playsForPeriod(db, periodOf(Date.now()))).length).toBe(40);
  });
});

describe("admission gate SQL", () => {
  it("reads per-play totals, the listener's day, and counts rejects", async () => {
    await recordUsage(db, "u1", "US", [
      { playId: "gate-play-1", videoId: "vidAAAAAAAA", seconds: 40, role: "solo" },
      { playId: "gate-play-1", videoId: "vidAAAAAAAA", seconds: 20, role: "solo" },
      { playId: "gate-play-2", videoId: "vidBBBBBBBB", seconds: 5, role: "solo" },
    ]);
    const states = await playStates(db, ["gate-play-1", "gate-play-2", "nope-nope-1"]);
    expect(states.get("gate-play-1")).toEqual({ seconds: 60, listener: "u1", videoId: "vidAAAAAAAA" });
    expect(states.has("nope-nope-1")).toBe(false);
    expect(await listenerSecondsToday(db, "u1")).toBe(65);
    expect(await listenerSecondsToday(db, "u2")).toBe(0);
    await recordRejects(db, { token: 2, day_cap: 1 });
    await recordRejects(db, { token: 3 });
    const rows = await rejectsForPeriod(db, periodOf(Date.now()));
    expect(rows.map((r) => [r.reason, r.n])).toEqual([["day_cap", 1], ["token", 5]]);
  });
  it("logs admin actions newest first and filters by action", async () => {
    await logAdminAction(db, "a@b", "takedown", "vidAAAAAAAA", { purge: true });
    await logAdminAction(db, "a@b", "user.status", "u9", { status: "banned" });
    const all = await listAdminActions(db);
    expect(all.map((a) => a.action)).toEqual(["user.status", "takedown"]);
    expect(JSON.parse(all[1].detail!)).toEqual({ purge: true });
    expect((await listAdminActions(db, { action: "takedown" })).length).toBe(1);
    expect((await listAdminActions(db, { before: all[0].id })).map((a) => a.action)).toEqual(["takedown"]);
  });
});

describe("identification storage SQL", () => {
  const verdict = (decision: "isrc" | "review" | "none", isrc = "GBCFB1700229"): IdentifyResult => {
    const best = { source: "deezer" as const, isrc, mbid: null, title: "Glue", artist: "Bicep", duration: 269, label: "Ninja Tune", release: "Bicep", year: 2017 };
    const g = { isrc, confidence: decision === "isrc" ? 0.97 : 0.6, sources: decision === "isrc" ? (["deezer", "musicbrainz"] as const).slice() : (["deezer"] as const).slice(), best, durationAgrees: true };
    return {
      hint: { title: "Glue", artist: "Bicep", duration: 269 },
      verdict: { decision, chosen: decision === "none" ? null : (g as never), groups: decision === "none" ? [] : ([g] as never) },
      candidates: [{ ...best, evidence: 0.85 }],
      tried: ["deezer", "musicbrainz"],
    };
  };

  it("writes an accepted recording with its label, and queues the rest by heard time", async () => {
    expect(await saveIdentification(db, "vidCCCCCCCC", verdict("review"))).toBe("saved");
    let row = await getTrackId(db, "vidCCCCCCCC");
    expect(row).toMatchObject({ isrc: null, source: "review", method: "tried:deezer+musicbrainz" });
    expect(JSON.parse(row!.candidates!)[0].isrc).toBe("GBCFB1700229");

    await recordUsage(db, "u1", "US", [{ playId: "queue-play-1", videoId: "vidCCCCCCCC", seconds: 99, role: "solo" }]);
    const q = await identificationQueue(db, periodOf(Date.now()));
    expect(q.map((x) => [x.videoId, x.state, x.heard])).toEqual([["vidCCCCCCCC", "review", 99]]);

    await saveIdentification(db, "vidCCCCCCCC", verdict("isrc"));
    row = await getTrackId(db, "vidCCCCCCCC");
    expect(row).toMatchObject({ isrc: "GBCFB1700229", source: "multi", method: "deezer+musicbrainz", label: "Ninja Tune", release_year: 2017, title: "Glue" });
    expect(await identificationQueue(db, periodOf(Date.now()))).toEqual([]);
  });

  it("never lets an automatic run overwrite a manual decision or downgrade an ISRC", async () => {
    await setManualIdentity(db, "vidCCCCCCCC", { kind: "mix" });
    expect(await saveIdentification(db, "vidCCCCCCCC", verdict("isrc"))).toBe("kept");
    expect((await getTrackId(db, "vidCCCCCCCC"))?.source).toBe("mix");
    expect(await saveIdentification(db, "vidAAAAAAAA", verdict("none"))).toBe("kept"); // already has an ISRC
    expect((await getTrackId(db, "vidAAAAAAAA"))?.isrc).toBe(ISRC);
    await setManualIdentity(db, "vidAAAAAAAA", { isrc: "GBAYE0601498", title: "T", artist: "A" });
    expect(await getTrackId(db, "vidAAAAAAAA")).toMatchObject({ isrc: "GBAYE0601498", source: "manual", confidence: 1 });
    await clearIdentity(db, "vidAAAAAAAA");
    expect(await getTrackId(db, "vidAAAAAAAA")).toBeNull();
  });
});

describe("admin catalogue and stay-down SQL", () => {
  it("lists recordings with their uploads and finds them by ISRC", async () => {
    const rows = await listAdminTracks(db, "");
    const a = rows.find((r) => r.videoId === "vidAAAAAAAA")!;
    expect(a).toMatchObject({ isrc: ISRC, canonicalTitle: "Real Song", identified: "isrc", uploads: 2 });
    expect(rows.find((r) => r.videoId === "vidCCCCCCCC")).toMatchObject({ identified: "pending", uploads: 1 });
    expect((await listAdminTracks(db, ISRC.toLowerCase())).map((r) => r.videoId).sort()).toEqual(["vidAAAAAAAA", "vidBBBBBBBB"]);
    expect(await identityCoverage(db)).toEqual({ tracks: 3, isrc: 2, nomatch: 0 });
    expect((await videosForIsrc(db, ISRC)).sort()).toEqual(["vidAAAAAAAA", "vidBBBBBBBB"]);
  });

  it("keeps a taken-down video and every upload of a taken-down recording from being re-cached", async () => {
    expect(await isTakenDown(db, "vidCCCCCCCC")).toBe(false);
    await logTakedown(db, { videoId: "vidCCCCCCCC", reason: "dmca", byEmail: "a@b", purged: true });
    expect(await isTakenDown(db, "vidCCCCCCCC")).toBe(true);

    // A recording taken down before this upload was known: the new upload is caught once fingerprinted.
    await logTakedown(db, { videoId: "-", reason: "ISRC", byEmail: "a@b", purged: false, isrc: ISRC });
    expect(await isTakenDown(db, "vidAAAAAAAA")).toBe(true);
    expect(await isTakenDown(db, "vidBBBBBBBB")).toBe(true);
    expect(await isTakenDown(db, "vidDDDDDDDD")).toBe(false);
  });
});
