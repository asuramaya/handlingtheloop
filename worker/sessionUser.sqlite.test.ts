import { describe, expect, it } from "vitest";
import { addUser, sqliteD1 } from "../server/testing/sqliteD1";
import { SESSION_COOKIE } from "../server/session";
import { type Env, sessionUser } from "./shared";

// The Worker's own session lookup (room connect, playlist sync, catalogue writes) must keep the rule
// accounts.ts's currentUser keeps: a suspended / banned account is signed out.
describe("sessionUser", () => {
  const withSession = (status: string) => {
    const d1 = sqliteD1();
    const db = d1.raw;
    addUser(db, "u1", { status });
    db.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('s1', 'u1', 0, ${Date.now() + 3_600_000})`);
    const req = new Request("https://x/", { headers: { cookie: `${SESSION_COOKIE}=s1` } });
    return sessionUser(req, { DB: d1 } as unknown as Env);
  };
  it("an active account is signed in", async () => {
    expect((await withSession("active"))?.id).toBe("u1");
  });
  it("a suspended or banned account is not", async () => {
    expect(await withSession("suspended")).toBeNull();
    expect(await withSession("banned")).toBeNull();
  });
});
