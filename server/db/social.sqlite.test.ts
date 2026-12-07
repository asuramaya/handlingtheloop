import { describe, expect, it } from "vitest";
import { approveFollowRequest, blockUser, followRequestCount, followUser } from "./social";
import { addUser, sqliteD1 } from "../testing/sqliteD1";

// A block wins over a pending follow request (2026-12-07): it used to sit in the blocker's queue,
// and approving it re-made the follow edge the block had removed.
describe("blocks and follow requests", () => {
  const setup = async () => {
    const d1 = sqliteD1();
    const db = d1.raw;
    addUser(db, "priv", { private: 1 });
    addUser(db, "fan");
    const d = d1;
    expect(await followUser(d, "fan", "priv")).toEqual({ ok: true, state: "requested" });
    return { db, d };
  };
  const follows = (db: ReturnType<typeof sqliteD1>["raw"]) => Number((db.prepare("SELECT COUNT(*) AS n FROM follows").get() as { n: number }).n);

  it("blocking clears the pending request, either way round", async () => {
    const a = await setup();
    await blockUser(a.d, "priv", "fan");
    expect(await followRequestCount(a.d, "priv")).toBe(0);
    const b = await setup();
    await blockUser(b.d, "fan", "priv");
    expect(await followRequestCount(b.d, "priv")).toBe(0);
  });

  it("a request approved across a block makes no follow", async () => {
    const { db, d } = await setup();
    db.exec(`INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ('priv', 'fan', ${Date.now()})`); // block row, request left behind
    expect(await approveFollowRequest(d, "priv", "fan")).toBe(false);
    expect(follows(db)).toBe(0);
    expect(await followRequestCount(d, "priv")).toBe(0);
  });

  it("without a block, approval still makes the follow", async () => {
    const { db, d } = await setup();
    expect(await approveFollowRequest(d, "priv", "fan")).toBe(true);
    expect(follows(db)).toBe(1);
  });
});
