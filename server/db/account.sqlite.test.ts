import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { purgeAccount } from "./account";
import type { D1Database } from "./core";

// Account deletion over the REAL schema: every migration applied in order, then one row per
// per-user table, then purgeAccount. D1 does not enforce FK cascades, so a table the purge forgets
// keeps the person — this test is what notices (follow_requests was missed until 2026-12-07).

function d1(db: DatabaseSync): D1Database {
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

function migrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF"); // as on D1
  const dir = new URL("../../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  return db;
}

const count = (db: DatabaseSync, sql: string, ...v: unknown[]) => Number((db.prepare(sql).get(...(v as never[])) as { n: number }).n);

describe("purgeAccount over every migration", () => {
  it("leaves nothing keyed to the person: the account, follows, blocks, follow requests both ways", async () => {
    const db = migrated();
    const now = Date.now();
    db.exec(`INSERT INTO users (id, email, created_at, last_login) VALUES ('gone', 'g@x', ${now}, ${now}), ('alice', 'a@x', ${now}, ${now}), ('bob', 'b@x', ${now}, ${now})`);
    db.exec(`INSERT INTO follows (follower_id, followee_id, created_at) VALUES ('gone', 'alice', ${now}), ('bob', 'gone', ${now})`);
    db.exec(`INSERT INTO follow_requests (requester_id, target_id, created_at) VALUES ('gone', 'alice', ${now}), ('bob', 'gone', ${now}), ('bob', 'alice', ${now})`);
    db.exec(`INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ('gone', 'bob', ${now})`);
    await purgeAccount(d1(db), "gone");
    expect(count(db, "SELECT COUNT(*) AS n FROM users WHERE id = 'gone'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM follows WHERE follower_id = 'gone' OR followee_id = 'gone'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM follow_requests WHERE requester_id = 'gone' OR target_id = 'gone'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM blocks WHERE blocker_id = 'gone' OR blocked_id = 'gone'")).toBe(0);
    // Other people's rows are untouched.
    expect(count(db, "SELECT COUNT(*) AS n FROM follow_requests WHERE requester_id = 'bob' AND target_id = 'alice'")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM users")).toBe(2);
  });

  it("a bug report they filed keeps its diagnostics and loses the account link", async () => {
    const db = migrated();
    const now = Date.now();
    db.exec(`INSERT INTO users (id, email, created_at, last_login) VALUES ('gone', 'g@x', ${now}, ${now})`);
    db.exec(`INSERT INTO bug_reports (id, created_at, account_id, version, platform, snapshot) VALUES ('r1', ${now}, 'gone', 'abc', '{}', '{}')`);
    await purgeAccount(d1(db), "gone");
    expect(db.prepare("SELECT account_id FROM bug_reports WHERE id = 'r1'").get()).toEqual({ account_id: null });
  });
});
