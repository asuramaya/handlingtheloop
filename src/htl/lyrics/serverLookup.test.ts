// The client side of the server LRCLIB lookup, and the end of YouTube lyrics (operator, 2026-11-19:
// yes to a server-side lookup; "clear them out and take out youtube lyrics").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, { lines: unknown[]; model: string; ver: number }>();
const deleted: string[] = [];
vi.mock("@htl/persistence", () => ({
  getLyricsLocal: async (v: string) => store.get(v) ?? null,
  putLyricsLocal: async (v: string, r: { lines: unknown[]; model: string; ver: number }) => void store.set(v, r),
  deleteLyricsLocal: async (v: string) => {
    deleted.push(v);
    store.delete(v);
  },
}));
vi.mock("@htl/media", () => ({ identifyTrack: async () => null }));

const { lookupWords, resolveLyrics, cacheRemoteLyrics } = await import("./client");
const { isLyricsSource, LYRICS_SOURCES } = await import("./types");

const V = "dQw4w9WgXcQ";
const LRC = "[00:01.00] never gonna give you up\n[00:04.50] never gonna let you down";

let seen: string[];
function stubFetch(handler: (u: URL) => { status: number; body?: unknown } | "throw") {
  seen = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const u = new URL(String(input), "https://app.test");
      seen.push(u.host === "app.test" ? `${u.pathname}?${u.searchParams}` : `${u.host}${u.pathname}`);
      const r = handler(u);
      if (r === "throw") throw new TypeError("network");
      return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status });
    }),
  );
}

beforeEach(() => {
  store.clear();
  deleted.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe("lookupWords — the server first, LRCLIB direct only when the route is missing", () => {
  it("server synced → parsed lines, LRCLIB never called from the browser", async () => {
    stubFetch((u) => (u.pathname === "/api/lyrics/lookup" ? { status: 200, body: { status: "synced", synced: LRC, plain: null, artist: "Rick Astley", title: "NGGYU" } } : { status: 500 }));
    const r = await lookupWords(V, { artist: "Rick Astley", title: "NGGYU" }, 213, false);
    expect(r.via).toBe("server");
    expect(r.result?.synced?.map((l) => l.text)).toEqual(["never gonna give you up", "never gonna let you down"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("artist=Rick+Astley");
    expect(seen[0]).toContain("duration=213");
  });

  it("server plain / instrumental / miss are answers, not reasons to ask LRCLIB again", async () => {
    stubFetch(() => ({ status: 200, body: { status: "plain", synced: null, plain: "one\ntwo" } }));
    expect((await lookupWords(V, { artist: "A", title: "B" }, 0, false)).result).toEqual({ synced: null, plain: ["one", "two"], instrumental: false });
    stubFetch(() => ({ status: 200, body: { status: "instrumental", synced: null, plain: null } }));
    expect((await lookupWords(V, { artist: "A", title: "B" }, 0, false)).result?.instrumental).toBe(true);
    stubFetch(() => ({ status: 200, body: { status: "miss", synced: null, plain: null } }));
    expect((await lookupWords(V, { artist: "A", title: "B" }, 0, false)).result).toBeNull();
    expect(seen.every((s) => s.startsWith("/api/"))).toBe(true);
  });

  it("server 'failed' throws (a timeout is not a miss) — and does not hammer LRCLIB from every browser", async () => {
    stubFetch(() => ({ status: 200, body: { status: "failed" } }));
    await expect(lookupWords(V, { artist: "A", title: "B" }, 0, false)).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it("404 (an older server without the route) → asks LRCLIB directly", async () => {
    stubFetch((u) => (u.host === "lrclib.net" && u.pathname === "/api/get" ? { status: 200, body: { syncedLyrics: LRC } } : { status: 404 }));
    const r = await lookupWords(V, { artist: "A", title: "B" }, 200, false);
    expect(r.via).toBe("browser");
    expect(r.result?.synced).toHaveLength(2);
    expect(seen[0]).toMatch(/^\/api\/lyrics\/lookup/);
    expect(seen[1]).toBe("lrclib.net/api/get");
  });

  it("route unreachable → LRCLIB directly; with no names there is nothing to ask", async () => {
    stubFetch((u) => (u.host === "app.test" ? "throw" : { status: 404 }));
    expect((await lookupWords(V, null, 0, false)).result).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("force passes through so a re-fetch re-asks LRCLIB on the server", async () => {
    stubFetch(() => ({ status: 200, body: { status: "miss" } }));
    await lookupWords(V, { artist: "A", title: "B" }, 0, true);
    expect(seen[0]).toContain("force=1");
  });
});

describe("no code path produces YouTube lyrics", () => {
  const deck = { duration: 0, vocalPcm: async () => null } as never;
  // Each case its own video id: the resolver keeps a per-session memory cache keyed by id.
  // Fake timers: a line-timed result waits a few seconds for a vocal stem that is not coming.
  const run = async (videoId: string) => {
    const cues: [unknown[], string][] = [];
    const status: (string | null)[] = [];
    vi.useFakeTimers();
    const p = resolveLyrics({
      videoId,
      deck,
      trackTitle: "Rick Astley - Never Gonna Give You Up (Official Video)",
      duration: 213,
      enabled: true,
      stemsComing: () => false,
      sampleRate: 48000,
      stale: () => false,
      onCues: (l, s) => cues.push([l, s]),
      onStatus: (m) => status.push(m),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await p;
    vi.useRealTimers();
    return { cues, status };
  };

  it("'youtube' is not a lyrics source", () => {
    expect(isLyricsSource("youtube")).toBe(false);
    expect(LYRICS_SOURCES).toEqual(["lrclib", "aligned", "estimated", "pool"]);
  });

  it("a stored YouTube-caption record is deleted on read, never shown, and the track resolves from LRCLIB", async () => {
    const id = "vidYOUTUBE1";
    store.set(id, { lines: [{ start: 0, end: 2, text: "a caption" }], model: "youtube", ver: 11 });
    stubFetch((u) =>
      u.pathname === "/api/lyrics" ? { status: 200, body: { transcript: null } } : u.pathname === "/api/lyrics/lookup" ? { status: 200, body: { status: "synced", synced: LRC } } : { status: 404 },
    );
    const { cues } = await run(id);
    expect(deleted).toContain(id);
    expect(cues.map(([, s]) => s)).not.toContain("youtube");
    expect(cues[0][1]).toBe("lrclib");
    expect(seen.some((s) => s.includes("captions"))).toBe(false);
  });

  it("a track LRCLIB has never heard of shows nothing and says so — no captions fallback", async () => {
    stubFetch((u) => (u.pathname === "/api/lyrics" ? { status: 200, body: { transcript: null } } : u.pathname === "/api/lyrics/lookup" ? { status: 200, body: { status: "miss" } } : { status: 404 }));
    const { cues, status } = await run("vidNEVERHRD");
    expect(cues).toEqual([]);
    expect(status).toContain("No lyrics found");
    expect(seen.some((s) => s.includes("captions"))).toBe(false);
  });

  it("a pooled row with a non-LRCLIB model is refused", async () => {
    stubFetch((u) =>
      u.pathname === "/api/lyrics"
        ? { status: 200, body: { transcript: { v: 1, videoId: V, model: "youtube", lang: "en", source: "pool", conf: 0, ver: 11, lines: [{ start: 0, end: 1, text: "cap" }], createdAt: 0 } } }
        : { status: 200, body: { status: "miss" } },
    );
    const { cues } = await run("vidPOOLYT01");
    expect(cues).toEqual([]);
  });

  it("a session host's YouTube captions are not cached", () => {
    cacheRemoteLyrics(V, [{ start: 0, end: 1, text: "cap" }], "youtube");
    expect(store.has(V)).toBe(false);
    cacheRemoteLyrics(V, [{ start: 0, end: 1, text: "real" }], "aligned");
    expect(store.get(V)?.model).toBe("aligned");
  });

  it("a session host's lines are kept below OUR version, so this device re-derives them later", () => {
    cacheRemoteLyrics(V, [{ start: 0, end: 1, text: "real" }], "aligned");
    const ver = (store.get(V) as { ver?: number } | undefined)?.ver ?? 0;
    expect(ver).toBeGreaterThanOrEqual(6); // trustworthy words: kept and shown
    expect(ver).toBeLessThan(11); // not stamped as current: the wire never said which version made them
  });
});
