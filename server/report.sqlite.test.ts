import { describe, expect, it } from "vitest";
import { addUser, sqliteD1 } from "./testing/sqliteD1";
import { handleAccountRoute } from "./accounts";

// What the app's Report buttons send (src/components/social/ReportButton.tsx, 2026-12-09): a person
// from their profile, and a live room from its header. The moderator must land on the account.
async function report(db: ReturnType<typeof sqliteD1>, body: Record<string, unknown>) {
  const req = new Request("https://x/api/report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = await handleAccountRoute(new URL(req.url), req, { DB: db } as never);
  return res!.status;
}

describe("/api/report from a profile or a room", () => {
  it("a user report and a room report both name the account behind the handle", async () => {
    const db = sqliteD1();
    await handleAccountRoute(new URL("https://x/api/u/nobody"), new Request("https://x/api/u/nobody"), { DB: db } as never); // creates the identity columns
    addUser(db.raw, "u-alice", { handle: "alice", handle_folded: "alice" });
    expect(await report(db, { kind: "user", handle: "alice" })).toBe(200);
    expect(await report(db, { kind: "room", handle: "Alice", room: "alice" })).toBe(200);
    const rows = db.raw.prepare("SELECT kind, room, target_user FROM reports ORDER BY id").all();
    expect(rows).toEqual([
      { kind: "user", room: null, target_user: "u-alice" },
      { kind: "room", room: "alice", target_user: "u-alice" },
    ]);
  });

  it("refuses an unknown kind", async () => {
    expect(await report(sqliteD1(), { kind: "nonsense", handle: "alice" })).toBe(400);
  });
});
