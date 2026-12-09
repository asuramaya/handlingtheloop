import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Database } from "./db/core";
import { readFileSync } from "node:fs";
import { getUserLibrary, putUserLibrary } from "./db/userdata";
import { _resetLibraryEnsured, cleanSound, libraryRoute } from "./library";

function d1(): D1Database {
  const db = new DatabaseSync(":memory:");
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
  } as unknown as D1Database;
}

const kick = { name: "kick", source: { videoId: "d-JBBNg8YKs", start: 174.25, end: 174.6, stems: ["drums"] }, srcBpm: 154.4, tags: ["Kick", "SICKO"] };

describe("the sound library (account-native REFERENCES)", () => {
  let db: D1Database;
  let n = 0;
  const call = async (user: string, method: string, sub: string, body?: unknown) => {
    const r = await libraryRoute(db, user, method, sub, async () => body, 1000 + n, () => `s${++n}`);
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  beforeEach(() => {
    db = d1();
    n = 0;
    _resetLibraryEnsured();
  });

  it("a kick grabbed off a pad is kept as a reference — no audio — and listed back", async () => {
    const add = await call("u1", "POST", "", kick);
    expect(add.status).toBe(200);
    const list = await call("u1", "GET", "");
    expect(list.json.sounds).toEqual([{ id: "s1", name: "kick", source: { videoId: "d-JBBNg8YKs", start: 174.25, end: 174.6, stems: ["drums"] }, srcBpm: 154.4, tags: ["kick", "sicko"], createdAt: 1000 }]);
  });

  it("it is the ACCOUNT's: another account neither sees nor touches it", async () => {
    await call("u1", "POST", "", kick);
    expect((await call("u2", "GET", "")).json.sounds).toEqual([]);
    expect((await call("u2", "DELETE", "/s1")).status).toBe(404);
    expect((await call("u2", "PATCH", "/s1", { name: "mine" })).status).toBe(404);
  });

  it("rename, retag, delete", async () => {
    await call("u1", "POST", "", kick);
    const p = await call("u1", "PATCH", "/s1", { name: "big kick", tags: ["kick", "808"] });
    expect((p.json.sound as { name: string; tags: string[] }).name).toBe("big kick");
    expect((p.json.sound as { tags: string[] }).tags).toEqual(["kick", "808"]);
    await call("u1", "DELETE", "/s1");
    expect((await call("u1", "GET", "")).json.sounds).toEqual([]);
  });

  it("a sound keeps its PRINTED EFFECTS (the way it was heard), canonical", async () => {
    await call("u1", "POST", "", { ...kick, source: { ...kick.source, fx: { chain: [{ kind: "reverb", params: { mix: 0.3 } }, { kind: "nope", params: {} }] } } });
    const s = ((await call("u1", "GET", "")).json.sounds as { source: { fx?: unknown } }[])[0];
    expect(s.source.fx).toEqual({ chain: [{ kind: "reverb", params: { mix: 0.3 } }] });
  });

  it("only real references: a video id, a span of 30 s at most, known stems, a name", () => {
    expect(cleanSound({ ...kick, source: { ...kick.source, videoId: "../etc" } })).toEqual({ ok: false, error: "source.videoId" });
    expect(cleanSound({ ...kick, source: { ...kick.source, end: 300 } })).toEqual({ ok: false, error: "source span" });
    expect(cleanSound({ ...kick, name: "  " })).toEqual({ ok: false, error: "name" });
    const c = cleanSound({ ...kick, source: { ...kick.source, stems: ["drums", "kazoo"] }, srcBpm: 9999 });
    expect(c.ok && c.source.stems).toEqual(["drums"]);
    expect(c.ok && c.srcBpm).toBeNull();
  });

  it("★ shares a database with the Collection blob (migration 0018) — both work, neither breaks the other", async () => {
    // The sound library's table was once ALSO named user_library: on a database with 0018 it could
    // never store a sound, and where it ran first, library sync broke. Apply the real migration first.
    const mig = readFileSync(new URL("../migrations/0018_user_library.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
    await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY)").run(); // 0018's FK target
    await db.prepare("INSERT INTO users (id) VALUES ('u1')").run();
    for (const stmt of mig.split(";").map((x) => x.trim()).filter(Boolean)) await db.prepare(stmt).run();
    await putUserLibrary(db, "u1", '{"collection":[]}', 5);
    expect((await call("u1", "POST", "", kick)).status).toBe(200);
    expect(((await call("u1", "GET", "")).json.sounds as unknown[]).length).toBe(1);
    expect(await getUserLibrary(db, "u1")).toEqual({ data: '{"collection":[]}', updated_at: 5 });
  });
});
