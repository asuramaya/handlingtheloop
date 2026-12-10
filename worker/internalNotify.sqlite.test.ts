import { describe, expect, it } from "vitest";
import { addUser, sqliteD1 } from "../server/testing/sqliteD1";
import { listNotifications } from "../server/db";
import worker from "./index";

// The room DO's bridge into the bell. `knock` / `stage_request` (2026-12-09) are addressed by the
// host's account id; `mention` stays addressed by handle. Only a caller with the internal secret.
async function notify(env: Record<string, unknown>, body: unknown, secret = "bridge") {
  const req = new Request("https://x/internal/notify", {
    method: "POST",
    headers: { "content-type": "application/json", "x-htl-internal": secret },
    body: JSON.stringify(body),
  });
  return (await worker.fetch(req, env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never)).status;
}

describe("/internal/notify: knock and stage_request reach the host's bell", () => {
  it("writes both kinds for the host, with the guest as actor when signed in", async () => {
    const db = sqliteD1();
    const env = { DB: db, INTERNAL_SECRET: "bridge" };
    addUser(db.raw, "u-host", { handle: "host", handle_folded: "host" });
    addUser(db.raw, "u-guest", { handle: "guest", handle_folded: "guest" });
    expect(await notify(env, { toUserId: "u-host", actorId: "u-guest", kind: "knock" })).toBe(200);
    expect(await notify(env, { toUserId: "u-host", kind: "stage_request" })).toBe(200); // anonymous
    const got = await listNotifications(db, "u-host");
    expect(got.map((n) => [n.kind, n.actor.handle])).toEqual([
      ["stage_request", null],
      ["knock", "guest"],
    ]);
  });

  it("refuses without the secret, and needs an addressee", async () => {
    const db = sqliteD1();
    const env = { DB: db, INTERNAL_SECRET: "bridge" };
    expect(await notify(env, { toUserId: "u-host", kind: "knock" }, "wrong")).toBe(403);
    expect(await notify(env, { toHandle: "host", kind: "knock" })).toBe(400); // a knock is addressed by id
  });
});
