import { describe, expect, it } from "vitest";
import { userByHandle } from "./identity";
import { addUser, sqliteD1 } from "../testing/sqliteD1";

describe("userByHandle carries the privacy fields every handle-keyed gate reads", () => {
  it("a private, presence-hidden, suspended account reads as such (not undefined = public)", async () => {
    const d1 = sqliteD1();
    const db = d1.raw;
    addUser(db, "u1", { handle: "Quiet", handle_folded: "quiet", private: 1, hide_presence: 1, status: "suspended" });
    addUser(db, "u2", { handle: "Loud", handle_folded: "loud" });
    const q = await userByHandle(d1, "quiet");
    expect(q).toMatchObject({ id: "u1", private: 1, hide_presence: 1, status: "suspended" });
    expect(await userByHandle(d1, "loud")).toMatchObject({ id: "u2", private: 0, hide_presence: 0, status: "active" });
  });
});
