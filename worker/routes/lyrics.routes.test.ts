// The worker's lyrics routes, through the real handler against SQLite: the pool refuses a provenance
// that isn't LRCLIB words, /api/captions is gone, and /api/lyrics/lookup is wired (operator,
// 2026-11-19: "clear them out and take out youtube lyrics"; yes to a server-side lookup).
import { beforeEach, describe, expect, it } from "vitest";
import { memoryR2, sqliteD1 } from "../../server/testing/sqliteD1";
import { handleAudioRoutes } from "./audio";

const V = "dQw4w9WgXcQ";
let db: ReturnType<typeof sqliteD1>;
const call = async (method: string, path: string, body?: unknown) => {
  const url = new URL(`https://x.test${path}`);
  const res = await handleAudioRoutes(
    url,
    new Request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }),
    { DB: db, AUDIO: memoryR2() } as never,
    { waitUntil: (p: Promise<unknown>) => void p } as never,
  );
  return res ? { status: res.status, body: await res.json().catch(() => null) } : null;
};

beforeEach(() => {
  db = sqliteD1();
});

describe("lyrics routes", () => {
  it("POST /api/lyrics refuses a youtube (or any unknown) model instead of filing it as aligned", async () => {
    const lines = [{ start: 0, end: 2, text: "a caption" }];
    expect((await call("POST", "/api/lyrics", { videoId: V, model: "youtube", ver: 11, lines }))?.status).toBe(400);
    expect((await call("POST", "/api/lyrics", { videoId: V, ver: 11, lines }))?.status).toBe(400);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lyrics").first()).toEqual({ n: 0 });
  });

  it("POST then GET round-trips an LRCLIB line-timed copy", async () => {
    const lines = [{ start: 1, end: 4, text: "never gonna give you up" }];
    expect((await call("POST", "/api/lyrics", { videoId: V, model: "lrclib", ver: 11, lines }))?.status).toBe(200);
    await new Promise((r) => setTimeout(r, 0)); // the write rides waitUntil
    const got = await call("GET", `/api/lyrics?v=${V}`);
    expect(got?.body.transcript).toMatchObject({ model: "lrclib", ver: 11, lines });
  });

  it("GET /api/lyrics does not serve the captions table", async () => {
    await db.prepare("INSERT INTO captions (video_id, cues, updated_at) VALUES (?,?,?)").bind(V, JSON.stringify([{ start: 0, end: 1, text: "cap" }]), 1).run();
    expect((await call("GET", `/api/lyrics?v=${V}`))?.body).toEqual({ transcript: null });
  });

  it("/api/captions is no longer a route", async () => {
    expect(await call("GET", `/api/captions?v=${V}`)).toBeNull();
  });

  it("/api/lyrics/lookup is wired (no names, nothing known → unnamed, no LRCLIB call)", async () => {
    expect((await call("GET", `/api/lyrics/lookup?v=${V}`))?.body).toMatchObject({ status: "unnamed" });
  });
});
