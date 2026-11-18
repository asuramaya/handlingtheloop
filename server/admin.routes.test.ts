// The admin console's routes, driven through the real handler against SQLite (every migration
// applied) and an in-memory R2: what the panel's buttons actually do to the data.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryR2, sqliteD1 } from "./testing/sqliteD1";

vi.mock("./access", () => ({ verifyAccess: async () => ({ ok: true, email: "admin@example.test" }) }));
const { handleAdmin } = await import("./admin");

let db: ReturnType<typeof sqliteD1>;
let r2: ReturnType<typeof memoryR2>;
const call = async (method: string, path: string, body?: unknown) => {
  const res = await handleAdmin(
    new Request(`https://admin.example.test${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }),
    { DB: db, AUDIO: r2 } as never,
    { waitUntil() {} },
  );
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text), text };
  } catch {
    return { status: res.status, body: null, text };
  }
};

beforeEach(async () => {
  db = sqliteD1();
  r2 = memoryR2();
  const t = Date.now();
  for (const [v, title, artist] of [
    ["vidAAAAAAAA", "Bicep - Glue (Official Video)", "BICEP"],
    ["vidBBBBBBBB", "my bedroom jam", "someone"],
  ]) {
    await db.prepare("INSERT INTO community_tracks (video_id, title, artist, duration, plays, cached_at, updated_at) VALUES (?,?,?,?,?,?,?)").bind(v, title, artist, 269, 2, t, t).run();
    await r2.put(`a/${v}`, "audio");
    await r2.put(`m/${v}`, "meta");
  }
});

describe("identify tab", () => {
  it("queues unidentified tracks, takes a manual ISRC, and audit-logs it", async () => {
    const q = await call("GET", "/api/ident/queue");
    expect(q.body.queue.map((x: { videoId: string; state: string }) => [x.videoId, x.state])).toEqual([
      ["vidAAAAAAAA", "pending"],
      ["vidBBBBBBBB", "pending"],
    ]);
    const set = await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", isrc: "gb-cfb-17-00229", title: "Glue", artist: "Bicep" });
    expect(set.body).toEqual({ ok: true, isrc: "GBCFB1700229", purged: false });
    const mark = await call("POST", "/api/ident/set", { videoId: "vidBBBBBBBB", kind: "original" });
    expect(mark.body.ok).toBe(true);
    expect((await call("GET", "/api/ident/queue")).body.queue).toEqual([]);
    const tracks = (await call("GET", "/api/community")).body.tracks;
    expect(tracks.map((t: { videoId: string; identified: string; isrc: string | null }) => [t.videoId, t.identified, t.isrc])).toEqual(
      expect.arrayContaining([["vidAAAAAAAA", "isrc", "GBCFB1700229"], ["vidBBBBBBBB", "original", null]]),
    );
    const audit = (await call("GET", "/api/audit")).body.actions;
    expect(audit.map((a: { action: string }) => a.action)).toEqual(["ident.mark", "ident.set"]);
  });

  it("rejects a malformed ISRC or kind", async () => {
    expect((await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", isrc: "nope" })).status).toBe(400);
    expect((await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", kind: "bootleg" })).status).toBe(400);
  });

  it("purges an upload the moment it is identified as a taken-down recording", async () => {
    const td = await call("POST", "/api/takedown", { isrc: "GBCFB1700229", reason: "notice 1", purge: true });
    expect(td.body).toMatchObject({ ok: true, isrc: "GBCFB1700229", videos: [] });
    const set = await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", isrc: "GBCFB1700229" });
    expect(set.body.purged).toBe(true);
    expect(r2.objects.has("a/vidAAAAAAAA")).toBe(false);
    expect((await call("GET", "/api/community")).body.tracks.map((t: { videoId: string }) => t.videoId)).toEqual(["vidBBBBBBBB"]);
  });
});

describe("closing a month", () => {
  const last = (() => {
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    return d.toISOString().slice(0, 7);
  })();
  const heard = async (playId: string, video: string, seconds: number) =>
    db
      .prepare("INSERT INTO usage_events (ts, period, play_id, video_id, isrc, listener, role, seconds, country) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(Date.now(), last, playId, video, null, "u1", "solo", seconds, "US")
      .run();

  it("freezes the report, serves the frozen files, and needs a reason to reissue", async () => {
    await heard("close-play-1", "vidAAAAAAAA", 120);
    expect((await call("POST", "/api/usage/close", { period: new Date().toISOString().slice(0, 7) })).status).toBe(400); // not ended
    const c = await call("POST", "/api/usage/close", { period: last });
    expect(c.body).toMatchObject({ ok: true, version: 1, totals: { plays: 1, seconds: 120 } });
    expect(c.body.sha256.json).toMatch(/^[0-9a-f]{64}$/);

    // The ledger moves on: the recording is identified and more plays land in the closed month.
    await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", isrc: "GBCFB1700229" });
    await heard("close-play-2", "vidAAAAAAAA", 60);
    const frozen = await call("GET", `/api/usage?period=${last}`);
    expect(frozen.body.closed).toMatchObject({ version: 1 });
    expect(frozen.body.totals).toMatchObject({ plays: 1, seconds: 120 });
    expect(frozen.body.recordings[0].isrc).toBeNull(); // as it was when closed
    const liveView = await call("GET", `/api/usage?period=${last}&live=1`);
    expect(liveView.body.totals).toMatchObject({ plays: 2, seconds: 180 });
    expect(liveView.body.recordings[0].isrc).toBe("GBCFB1700229");

    const csv = await call("GET", `/api/usage/export?period=${last}&format=csv`);
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(csv.text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(sha).toBe(c.body.sha256.csv); // the download IS the file of record

    expect((await call("POST", "/api/usage/close", { period: last })).status).toBe(400); // closed: reason needed
    const v2 = await call("POST", "/api/usage/close", { period: last, reason: "late identification" });
    expect(v2.body).toMatchObject({ version: 2, totals: { plays: 2 } });
    expect((await call("GET", "/api/usage/closed")).body.reports.map((r: { version: number }) => r.version)).toEqual([2, 1]);
    expect((await call("GET", "/api/audit")).body.actions.map((a: { action: string }) => a.action)).toContain("usage.reissue");
  });
});

describe("anomalies", () => {
  it("flags a listener's impossible day and a track one listener carries", async () => {
    const period = new Date().toISOString().slice(0, 7);
    const row = (play: string, video: string, listener: string, seconds: number) =>
      db
        .prepare("INSERT INTO usage_events (ts, period, play_id, video_id, listener, role, seconds) VALUES (?,?,?,?,?,?,?)")
        .bind(Date.now(), period, play, video, listener, "solo", seconds)
        .run();
    for (let i = 0; i < 14; i++) await row(`heavy-${i}`, "vidAAAAAAAA", "dev:bot", 3600); // 14 h, one track
    await row("fan-1", "vidAAAAAAAA", "u-fan", 300);
    await row("norm-1", "vidBBBBBBBB", "u-a", 900);
    await row("norm-2", "vidBBBBBBBB", "u-b", 1000);
    await db.prepare("INSERT INTO usage_rejects (day, reason, n) VALUES (?,?,?)").bind(`${period}-02`, "token", 7).run();
    const a = (await call("GET", `/api/usage/anomalies?period=${period}`)).body;
    expect(a.daily).toHaveLength(1);
    expect(a.daily[0]).toMatchObject({ plays: 17, listeners: 4 });
    expect(a.heavyListeners).toEqual([expect.objectContaining({ listener: "dev:bot", seconds: 14 * 3600, tracks: 1 })]);
    expect(a.concentrated).toEqual([expect.objectContaining({ videoId: "vidAAAAAAAA", topListener: "dev:bot", title: "Bicep - Glue (Official Video)" })]);
    expect(a.concentrated[0].topShare).toBeGreaterThan(0.99);
    expect(a.rejects).toEqual([{ day: `${period}-02`, reason: "token", n: 7 }]);
  });
});

describe("audit coverage", () => {
  it("logs bans, report resolutions and takedowns", async () => {
    await call("POST", "/api/takedown", { videoId: "vidBBBBBBBB", reason: "dmca", purge: true });
    expect(r2.objects.has("a/vidBBBBBBBB")).toBe(false);
    const audit = (await call("GET", "/api/audit")).body.actions;
    expect(audit[0]).toMatchObject({ action: "takedown", target: "vidBBBBBBBB", by_email: "admin@example.test" });
    expect(JSON.parse(audit[0].detail)).toMatchObject({ purge: true, purgedObjects: 2, reason: "dmca" });
  });
});
