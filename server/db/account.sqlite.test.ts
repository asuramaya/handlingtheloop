import { describe, expect, it } from "vitest";
import { purgeAccount } from "./account";
import { addUser, sqliteD1 } from "../testing/sqliteD1";

// Account deletion over the REAL schema: every migration applied in order, then rows in per-user
// tables, then purgeAccount. D1 does not enforce FK cascades, so a table the purge forgets keeps
// the person — this test is what notices (follow_requests was missed until 2026-12-07).

const count = (db: ReturnType<typeof sqliteD1>["raw"], sql: string) => Number((db.prepare(sql).get() as { n: number }).n);

describe("purgeAccount over every migration", () => {
  it("leaves nothing keyed to the person: the account, follows, blocks, follow requests both ways", async () => {
    const d1 = sqliteD1();
    const db = d1.raw;
    const now = Date.now();
    for (const u of ["gone", "alice", "bob"]) addUser(db, u);
    db.exec(`INSERT INTO follows (follower_id, followee_id, created_at) VALUES ('gone', 'alice', ${now}), ('bob', 'gone', ${now})`);
    db.exec(`INSERT INTO follow_requests (requester_id, target_id, created_at) VALUES ('gone', 'alice', ${now}), ('bob', 'gone', ${now}), ('bob', 'alice', ${now})`);
    db.exec(`INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ('gone', 'bob', ${now})`);
    await purgeAccount(d1, "gone");
    expect(count(db, "SELECT COUNT(*) AS n FROM users WHERE id = 'gone'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM follows WHERE follower_id = 'gone' OR followee_id = 'gone'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM follow_requests WHERE requester_id = 'gone' OR target_id = 'gone'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM blocks WHERE blocker_id = 'gone' OR blocked_id = 'gone'")).toBe(0);
    // Other people's rows are untouched.
    expect(count(db, "SELECT COUNT(*) AS n FROM follow_requests WHERE requester_id = 'bob' AND target_id = 'alice'")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM users")).toBe(2);
  });

  it("a bug report they filed keeps its diagnostics and loses the account link", async () => {
    const d1 = sqliteD1();
    const db = d1.raw;
    addUser(db, "gone");
    db.exec(`INSERT INTO bug_reports (id, created_at, account_id, version, platform, snapshot) VALUES ('r1', ${Date.now()}, 'gone', 'abc', '{}', '{}')`);
    await purgeAccount(d1, "gone");
    expect(db.prepare("SELECT account_id FROM bug_reports WHERE id = 'r1'").get()).toEqual({ account_id: null });
  });
});
