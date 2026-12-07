// GET /api/lyrics/lookup against SQLite with every migration applied, LRCLIB stubbed. One lookup per
// track ever: synced / plain / instrumental are kept, a miss is kept and re-asked after 30 days, a
// FAILED lookup is never stored (operator, 2026-11-19: yes to a server-side lookup and backfill).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "./testing/sqliteD1";
import { handleLyricsLookup, MISS_RETRY_MS, splitUploadTitle, topicChannelName } from "./lyricsLookup";
import { getLyrics, putLyrics } from "./db/transcripts";

const V = "dQw4w9WgXcQ";
const LRC = "[00:01.00] never gonna give you up\n[00:04.50] never gonna let you down";

type Route = (u: URL) => { status: number; body?: unknown };
let db: ReturnType<typeof sqliteD1>;
let calls: string[];
let route: Route;
const fetchFn = vi.fn(async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(`${u.pathname}?${u.searchParams}`);
  const r = route(u);
  return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const ask = async (q: string, opts: { now?: number; ip?: string; rl?: { limit: () => Promise<{ success: boolean }> } } = {}) => {
  const res = await handleLyricsLookup(
    new URL(`https://x.test/api/lyrics/lookup?${q}`),
    new Request("https://x.test/", { headers: { "cf-connecting-ip": opts.ip ?? "1.2.3.4" } }),
    { DB: db, RL_LYRICS: opts.rl },
    { fetchFn, now: () => opts.now ?? 1_000_000 },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

beforeEach(() => {
  db = sqliteD1();
  calls = [];
  route = () => ({ status: 404 });
});

describe("lyrics lookup — what LRCLIB says is kept per video", () => {
  it("synced: answered from LRCLIB once, from D1 every time after", async () => {
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: LRC, plainLyrics: "never gonna give you up\nnever gonna let you down", duration: 213 } } : { status: 404 });
    const a = await ask(`v=${V}&artist=Rick%20Astley&title=Never%20Gonna%20Give%20You%20Up&duration=213`);
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ status: "synced", synced: LRC, cached: false, artist: "Rick Astley" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/api/get?");
    expect(calls[0]).toContain("duration=213");
    const b = await ask(`v=${V}`); // no names needed once it's known
    expect(b.body).toMatchObject({ status: "synced", synced: LRC, cached: true });
    expect(calls).toHaveLength(1);
  });

  it("identifies itself with a generic User-Agent, nothing about the user", async () => {
    let headers: Headers | null = null;
    const spy = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      headers = new Headers(init?.headers);
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    await handleLyricsLookup(new URL(`https://x.test/api/lyrics/lookup?v=${V}&artist=A&title=B`), new Request("https://x.test/", { headers: { cookie: "htl_session=secret" } }), { DB: db }, { fetchFn: spy });
    expect(headers!.get("user-agent")).toMatch(/^handlingtheloop-lyrics\//);
    expect([...headers!.keys()]).toEqual(["user-agent"]);
  });

  it("plain-only: the words are kept so a device with a vocal stem can time them later", async () => {
    route = (u) => (u.pathname.endsWith("/search") ? { status: 200, body: [{ plainLyrics: "line one\nline two", syncedLyrics: null, duration: 200 }] } : { status: 404 });
    const a = await ask(`v=${V}&artist=A&title=B&duration=200`);
    expect(a.body).toMatchObject({ status: "plain", synced: null, plain: "line one\nline two" });
    expect((await ask(`v=${V}`)).body).toMatchObject({ status: "plain", cached: true });
  });

  it("instrumental: kept as an answer, with no text", async () => {
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { instrumental: true, syncedLyrics: null, plainLyrics: null } } : { status: 404 });
    expect((await ask(`v=${V}&artist=A&title=B&duration=300`)).body).toMatchObject({ status: "instrumental", synced: null, plain: null });
    expect((await ask(`v=${V}`)).body).toMatchObject({ status: "instrumental", cached: true });
  });

  it("miss: kept (negative cache), not re-asked within 30 days, re-asked after", async () => {
    const t0 = 5_000_000_000;
    expect((await ask(`v=${V}&artist=A&title=B&duration=180`, { now: t0 })).body).toMatchObject({ status: "miss", cached: false });
    const asked = calls.length;
    expect(asked).toBeGreaterThan(0);
    expect((await ask(`v=${V}&artist=A&title=B&duration=180`, { now: t0 + MISS_RETRY_MS - 1 })).body).toMatchObject({ status: "miss", cached: true });
    expect(calls.length).toBe(asked);
    // LRCLIB gained the track in the meantime.
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: LRC } } : { status: 404 });
    expect((await ask(`v=${V}&artist=A&title=B&duration=180`, { now: t0 + MISS_RETRY_MS + 1 })).body).toMatchObject({ status: "synced", cached: false });
    expect(calls.length).toBeGreaterThan(asked);
  });

  it("a miss asked under other names is re-asked with the new ones (the identity landed)", async () => {
    await ask(`v=${V}&artist=Uploader&title=Weird%20Title`);
    route = (u) => (u.searchParams.get("artist_name") === "Rick Astley" ? { status: 200, body: [{ syncedLyrics: LRC }] } : { status: 404 });
    expect((await ask(`v=${V}&artist=Rick%20Astley&title=Never%20Gonna%20Give%20You%20Up`)).body).toMatchObject({ status: "synced" });
  });

  it("transient failure (5xx / 429 / timeout) is NOT cached as a miss", async () => {
    route = () => ({ status: 503 });
    expect((await ask(`v=${V}&artist=A&title=B&duration=180`)).body).toMatchObject({ status: "failed" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lyrics_lookup").first<{ n: number }>()).toEqual({ n: 0 });
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: LRC } } : { status: 404 });
    expect((await ask(`v=${V}&artist=A&title=B&duration=180`)).body).toMatchObject({ status: "synced", cached: false });
  });

  it("a hit on one request beats a failure on another", async () => {
    route = (u) => (u.pathname.endsWith("/get") ? { status: 500 } : { status: 200, body: [{ syncedLyrics: LRC, duration: 180 }] });
    expect((await ask(`v=${V}&artist=A&title=B&duration=180`)).body).toMatchObject({ status: "synced" });
  });

  it("force=1 asks LRCLIB again even over a stored hit", async () => {
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: LRC } } : { status: 404 });
    await ask(`v=${V}&artist=A&title=B&duration=180`);
    const n = calls.length;
    await ask(`v=${V}&artist=A&title=B&duration=180&force=1`);
    expect(calls.length).toBeGreaterThan(n);
  });

  it("★ a forced re-ask under OTHER names gets its answer but never replaces the kept one (anonymous route)", async () => {
    const OTHER = "[00:01.00] some other song entirely";
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: u.searchParams.get("artist_name") === "Rick Astley" ? LRC : OTHER } } : { status: 404 });
    await ask(`v=${V}&artist=Rick%20Astley&title=Never%20Gonna%20Give%20You%20Up&duration=213`);
    const forced = await ask(`v=${V}&artist=Someone%20Else&title=Wrong&duration=213&force=1`);
    expect(forced.body).toMatchObject({ status: "synced", synced: OTHER }); // the caller still gets what it asked for
    expect((await ask(`v=${V}`)).body).toMatchObject({ synced: LRC, cached: true }); // everyone else: unchanged
  });

  it("a forced re-ask under the SAME names may refresh the kept row (LRCLIB was corrected)", async () => {
    let text = LRC;
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: text } } : { status: 404 });
    await ask(`v=${V}&artist=A&title=B&duration=180`);
    text = "[00:01.00] corrected";
    await ask(`v=${V}&artist=A&title=B&duration=180&force=1`);
    expect((await ask(`v=${V}`)).body).toMatchObject({ synced: "[00:01.00] corrected" });
  });
});

describe("lyrics lookup — names the caller didn't give", () => {
  it("from the identity cache first", async () => {
    await db.prepare("INSERT INTO track_identity (video_id, artist, title, source, updated_at) VALUES (?,?,?,?,?)").bind(V, "Rick Astley", "Never Gonna Give You Up", "acoustid", 1).run();
    const t = Date.now();
    await db.prepare("INSERT INTO community_tracks (video_id, title, artist, duration, plays, cached_at, updated_at) VALUES (?,?,?,?,?,?,?)").bind(V, "RICK ASTLEY - NGGYU (Official Video)", "RickAstleyVEVO", 213, 1, t, t).run();
    route = (u) => (u.pathname.endsWith("/get") ? { status: 200, body: { syncedLyrics: LRC } } : { status: 404 });
    expect((await ask(`v=${V}`)).body).toMatchObject({ status: "synced", artist: "Rick Astley", title: "Never Gonna Give You Up" });
    expect(calls[0]).toContain("duration=213"); // the community row's length
  });

  it("else from the upload title, split like the client does", async () => {
    const t = Date.now();
    await db.prepare("INSERT INTO community_tracks (video_id, title, artist, duration, plays, cached_at, updated_at) VALUES (?,?,?,?,?,?,?)").bind(V, "Bicep - Glue (Official Video)", "BICEP", 269, 1, t, t).run();
    await ask(`v=${V}`);
    expect(calls[0]).toContain("artist_name=Bicep");
    expect(calls[0]).toContain("track_name=Glue");
  });

  it("nothing to ask with → 'unnamed', nothing stored, LRCLIB not called", async () => {
    expect((await ask(`v=${V}`)).body).toMatchObject({ status: "unnamed" });
    expect(calls).toEqual([]);
  });

  it("splitUploadTitle", () => {
    expect(splitUploadTitle("Daft Punk - One More Time (Official Video)")).toEqual({ artist: "Daft Punk", title: "One More Time" });
    expect(splitUploadTitle("my bedroom jam")).toBeNull();
    expect(topicChannelName("4ware", "deadmau5 - Topic")).toEqual({ artist: "deadmau5", title: "4ware" });
    expect(topicChannelName("my bedroom jam", "someone")).toBeNull();
  });
});

describe("lyrics lookup — limits and shape", () => {
  it("rate-limits the COLD path per IP; a D1 answer is never limited", async () => {
    const deny = { limit: async () => ({ success: false }) };
    expect((await ask(`v=${V}&artist=A&title=B`, { rl: deny })).status).toBe(429);
    expect(calls).toEqual([]);
    route = (u) => (u.pathname.endsWith("/search") ? { status: 200, body: [{ syncedLyrics: LRC }] } : { status: 404 });
    await ask(`v=${V}&artist=A&title=B`);
    expect((await ask(`v=${V}`, { rl: deny })).body).toMatchObject({ status: "synced", cached: true });
  });

  it("bad id → 400; non-GET → 405; no D1 → 503 (the client then asks LRCLIB itself)", async () => {
    expect((await ask("v=nope")).status).toBe(400);
    const post = await handleLyricsLookup(new URL(`https://x.test/api/lyrics/lookup?v=${V}`), new Request("https://x.test/", { method: "POST" }), { DB: db });
    expect(post.status).toBe(405);
    const none = await handleLyricsLookup(new URL(`https://x.test/api/lyrics/lookup?v=${V}`), new Request("https://x.test/"), {});
    expect(none.status).toBe(503);
  });
});

describe("the lyrics pool can never serve a YouTube caption", () => {
  it("getLyrics reads only LRCLIB-derived models, whatever else is in the table", async () => {
    const t = Date.now();
    await db.prepare("INSERT INTO captions (video_id, cues, updated_at) VALUES (?,?,?)").bind(V, JSON.stringify([{ start: 0, end: 1, text: "caption" }]), t).run();
    await db
      .prepare("INSERT INTO lyrics (video_id, model, lang, conf, ver, lines, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(V, "youtube", "en", 1, 99, JSON.stringify([{ start: 0, end: 1, text: "caption" }]), t)
      .run();
    expect(await getLyrics(db, V)).toBeNull();
    await putLyrics(db, { videoId: V, model: "lrclib", lang: "und", conf: 0, ver: 11, lines: [{ start: 1, end: 4, text: "never gonna give you up" }] });
    expect((await getLyrics(db, V))?.model).toBe("lrclib");
  });
});
