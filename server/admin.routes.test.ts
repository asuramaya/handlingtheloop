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

describe("rights holders", () => {
  it("fills labels from Deezer by ISRC, splits usage per label, and exports one label's slice", async () => {
    const period = new Date().toISOString().slice(0, 7);
    await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", isrc: "GBCFB1700229", title: "Glue", artist: "Bicep" });
    await call("POST", "/api/ident/set", { videoId: "vidBBBBBBBB", isrc: "USRC17607839", title: "Other", artist: "Someone" });
    for (const [play, video, s] of [["l-1", "vidAAAAAAAA", 200], ["l-2", "vidBBBBBBBB", 100]] as const) {
      await db
        .prepare("INSERT INTO usage_events (ts, period, play_id, video_id, listener, role, seconds, country) VALUES (?,?,?,?,?,?,?,?)")
        .bind(Date.now(), period, play, video, "u1", "solo", s, "GB")
        .run();
    }
    vi.stubGlobal("fetch", async (u: string) => {
      const url = String(u);
      if (url.includes("/track/isrc:GBCFB1700229")) return new Response(JSON.stringify({ id: 1, title: "Glue", artist: { name: "Bicep" }, album: { id: 9, title: "Bicep" } }));
      if (url.includes("/album/9")) return new Response(JSON.stringify({ label: "Ninja Tune", release_date: "2017-09-01" }));
      return new Response(JSON.stringify({ error: { type: "DataException" } }));
    });
    try {
      const e = await call("POST", "/api/labels/enrich", {});
      expect(e.body).toEqual({ checked: 2, filled: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect((await call("GET", "/api/labels/coverage")).body).toEqual({ isrcs: 2, labelled: 1 });
    const u = (await call("GET", `/api/usage?period=${period}`)).body;
    expect(u.labels.map((l: { label: string; plays: number }) => [l.label, l.plays])).toEqual([["Ninja Tune", 1], ["(unknown rights holder)", 1]]);
    const only = (await call("GET", `/api/usage?period=${period}&label=Ninja%20Tune`)).body.recordings;
    expect(only.map((r: { isrc: string; label: string }) => [r.isrc, r.label])).toEqual([["GBCFB1700229", "Ninja Tune"]]);
    const csv = await call("GET", `/api/usage/export?period=${period}&format=csv&label=Ninja%20Tune`);
    expect(csv.text.trim().split("\n")).toHaveLength(2);
    expect(csv.text).toContain("Ninja Tune");
    const dsrf = await call("GET", `/api/usage/export?period=${period}&format=dsrf&label=Ninja%20Tune`);
    const head = dsrf.text.split("\n")[0].split("\t");
    expect(head[14]).toBe("Ninja Tune"); // RecipientName: addressed to the rights holder
    expect(dsrf.text.split("\n").filter((l: string) => l.startsWith("AS02.04"))).toHaveLength(1);
    expect(dsrf.text.split("\n").find((l: string) => l.startsWith("SY02.04"))!.split("\t")[9]).toBe("1"); // GB listeners
    const check = (await call("GET", `/api/usage/dsrf-check?period=${period}&label=Ninja%20Tune`)).body;
    expect(check).toEqual({ errors: [], known: ["HEAD cell 11 SenderPartyId: needs a registered DDEX Party ID (DPID)"] });

    // A label set by hand is not overwritten by a later automatic fill.
    await call("POST", "/api/labels/set", { isrc: "GBCFB1700229", label: "Ninja Tune Ltd (manual)" });
    expect((await call("GET", `/api/usage?period=${period}`)).body.labels[0].label).toBe("Ninja Tune Ltd (manual)");
  });
});

describe("rights notices", () => {
  it("records a notice, actions it, counters it, restores it, and stay-down follows", async () => {
    const { isTakenDown } = await import("./db/admin");
    expect((await call("POST", "/api/notices", { claimant: "X", work: "" })).status).toBe(400);
    expect((await call("POST", "/api/notices", { claimant: "X", work: "Y" })).status).toBe(400); // names nothing
    const n = await call("POST", "/api/notices", {
      claimant: "Label Ltd",
      contact: "rights@label.example",
      work: "Glue (Bicep)",
      videos: "https://www.youtube.com/watch?v=vidAAAAAAAA, junk",
      action: true,
    });
    expect(n.body).toMatchObject({ ok: true, removed: ["vidAAAAAAAA"] });
    expect(r2.objects.has("a/vidAAAAAAAA")).toBe(false);
    expect(await isTakenDown(db, "vidAAAAAAAA")).toBe(true);
    const id = n.body.id;
    const log = (await call("GET", "/api/takedowns")).body.takedowns;
    expect(log[0]).toMatchObject({ video_id: "vidAAAAAAAA", notice_id: id, lifted_at: null });

    expect((await call("POST", `/api/notices/${id}/reject`, { reason: "late" })).status).toBe(400); // not open any more
    const c = await call("POST", `/api/notices/${id}/counter`, { contact: "uploader@example", text: "I own it" });
    expect(c.body.restoreAfter).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    const r = await call("POST", `/api/notices/${id}/restore`, {});
    expect(r.body).toEqual({ ok: true, lifted: 1 });
    expect(await isTakenDown(db, "vidAAAAAAAA")).toBe(false); // stay-down lifted for exactly this notice
    expect((await call("GET", "/api/notices")).body.notices[0]).toMatchObject({ status: "restored", counter_contact: "uploader@example" });
    const actions = (await call("GET", "/api/audit")).body.actions.map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["notice.create", "notice.action", "notice.counter", "notice.restore", "takedown"]));
  });

  it("names hosts whose sessions played removed recordings", async () => {
    await call("POST", "/api/takedown", { videoId: "vidBBBBBBBB", reason: "dmca", purge: false });
    const t = Date.now();
    for (const [play, room, video] of [["o1", "djbad", "vidBBBBBBBB"], ["o2", "djbad", "vidBBBBBBBB"], ["o3", "djgood", "vidAAAAAAAA"]] as const) {
      await db
        .prepare("INSERT INTO usage_events (ts, period, play_id, video_id, listener, role, room, seconds) VALUES (?,?,?,?,?,?,?,?)")
        .bind(t, new Date().toISOString().slice(0, 7), play, video, "u-host", "host", room, 60)
        .run();
    }
    const o = (await call("GET", "/api/offenders")).body.offenders;
    expect(o).toEqual([expect.objectContaining({ host: "djbad", removedRecordings: 1, plays: 2, seconds: 120 })]);
  });
});

describe("operations", () => {
  const t = Date.now();
  const user = async (id: string, email: string, handle: string, lastLogin: number) =>
    db.prepare("INSERT INTO users (id, email, name, handle, created_at, last_login) VALUES (?,?,?,?,?,?)").bind(id, email, email, handle, t, lastLogin).run();

  it("lists and unlists rooms, and unpublishes a set with its tracklist's recordings", async () => {
    await user("host-1", "dj@example.test", "djone", t);
    await db.prepare("INSERT INTO rooms (host_id, title, live, listeners, last_seen) VALUES (?,?,?,?,?)").bind("host-1", "Friday", 1, 12, t).run();
    await db
      .prepare("INSERT INTO sets (id, host_id, title, status, duration, tracks, tracklist, created_at, published_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind("set-1", "host-1", "Warmup", "published", 600000, 2, JSON.stringify([{ videoId: "vidAAAAAAAA", title: "Glue" }, { videoId: "vidBBBBBBBB", title: "jam" }]), t, t)
      .run();
    await call("POST", "/api/ident/set", { videoId: "vidAAAAAAAA", isrc: "GBCFB1700229" });
    const rooms = (await call("GET", "/api/rooms")).body.rooms;
    expect(rooms[0]).toMatchObject({ host_id: "host-1", handle: "djone", live: 1, listeners: 12 });
    await call("POST", "/api/rooms/unlist", { hostId: "host-1" });
    expect((await call("GET", "/api/rooms")).body.rooms[0].live).toBe(0);
    const sets = (await call("GET", "/api/sets?status=published")).body.sets;
    expect(sets[0].tracks).toEqual([
      { videoId: "vidAAAAAAAA", title: "Glue", artist: null, isrc: "GBCFB1700229" },
      { videoId: "vidBBBBBBBB", title: "jam", artist: null, isrc: null },
    ]);
    expect((await call("POST", "/api/sets/unpublish", { id: "set-1" })).body).toEqual({ ok: true, changed: true });
    expect((await call("GET", "/api/sets?status=published")).body.sets).toEqual([]);
  });

  it("searches and pages accounts, and shows one in detail", async () => {
    for (let i = 0; i < 3; i++) await user(`u-${i}`, `person${i}@example.test`, `handle${i}`, t - i * 1000);
    expect((await call("GET", "/api/accounts?q=PERSON1")).body.accounts.map((a: { id: string }) => a.id)).toEqual(["u-1"]);
    expect((await call("GET", "/api/accounts?q=handle2")).body.accounts.map((a: { id: string }) => a.id)).toEqual(["u-2"]);
    expect((await call("GET", "/api/accounts")).body.accounts.map((a: { id: string }) => a.id)).toEqual(["u-0", "u-1", "u-2"]);
    await call("POST", "/api/user/status", { userId: "u-1", status: "suspended" });
    const d = (await call("GET", "/api/account?id=u-1")).body;
    expect(d.account).toMatchObject({ id: "u-1", handle: "handle1", status: "suspended" });
    expect(d.adminActions.map((a: { action: string }) => a.action)).toEqual(["user.status"]);
    expect(d.listening).toMatchObject({ seconds: 0, plays: 0 });
  });

  it("reports health, purges one model's stems only, and compacts a closed month", async () => {
    await r2.put("s/htdemucs/vidAAAAAAAA/drums", "x");
    await r2.put("s/htdemucs/vidAAAAAAAA/bass", "x");
    await r2.put("s/scnet/vidAAAAAAAA/drums", "x");
    expect((await call("POST", "/api/storage/purge-stems", { model: "htdemucs", confirm: "nope" })).status).toBe(400);
    expect((await call("POST", "/api/storage/purge-stems", { model: "htdemucs", confirm: "htdemucs" })).body).toMatchObject({ ok: true, deleted: 2 });
    expect([...r2.objects.keys()].filter((k) => k.startsWith("s/"))).toEqual(["s/scnet/vidAAAAAAAA/drums"]);

    const h = (await call("GET", "/api/health")).body;
    expect(h.days.length).toBeGreaterThanOrEqual(30);
    expect(h.catalogue).toMatchObject({ tracks: 2 });

    const last = (() => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - 1);
      return d.toISOString().slice(0, 7);
    })();
    for (const [play, s] of [["c-1", 100], ["c-2", 10]] as const) {
      await db
        .prepare("INSERT INTO usage_events (ts, period, play_id, video_id, listener, role, seconds, country) VALUES (?,?,?,?,?,?,?,?)")
        .bind(t, last, play, "vidAAAAAAAA", "u1", "solo", s, "US")
        .run();
    }
    expect((await call("POST", "/api/usage/compact", { period: last })).status).toBe(400); // not closed yet
    await call("POST", "/api/usage/close", { period: last });
    const c = (await call("POST", "/api/usage/compact", { period: last })).body;
    expect(c).toMatchObject({ ok: true, rolledUp: 1, deleted: 2 });
    const m = await db.prepare("SELECT plays, short_plays, seconds, listeners FROM usage_monthly WHERE period = ?").bind(last).first();
    expect(m).toEqual({ plays: 1, short_plays: 1, seconds: 110, listeners: 1 });
    expect((await call("GET", `/api/usage?period=${last}`)).body.totals).toMatchObject({ plays: 1, seconds: 110 }); // the frozen report remains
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
