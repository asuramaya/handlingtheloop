import { describe, expect, it } from "vitest";
import { LISTENER_DAY_CAP_SECONDS, PLAY_CAP_SECONDS, admitDeltas, parseUsageBatch, type UsageDelta } from "./db/usage";
import { listenerKey, playToken, utcDay, verifyPlayToken } from "./usageToken";

const d = (o: Partial<UsageDelta>): UsageDelta => ({ playId: "play-0001", videoId: "aaaaaaaaaaa", seconds: 60, role: "solo", ...o });

describe("play tokens", () => {
  const secret = "s3cret";
  it("verifies for the same listener, video and day, and nothing else", async () => {
    const now = Date.UTC(2026, 10, 17, 12);
    const t = await playToken(secret, "u1", "aaaaaaaaaaa", utcDay(now));
    expect(t).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await verifyPlayToken(secret, "u1", "aaaaaaaaaaa", t, now)).toBe(true);
    expect(await verifyPlayToken(secret, "u2", "aaaaaaaaaaa", t, now)).toBe(false);
    expect(await verifyPlayToken(secret, "u1", "bbbbbbbbbbb", t, now)).toBe(false);
    expect(await verifyPlayToken("other", "u1", "aaaaaaaaaaa", t, now)).toBe(false);
    expect(await verifyPlayToken(secret, "u1", "aaaaaaaaaaa", undefined, now)).toBe(false);
  });
  it("still holds the morning after (a set across midnight), not two days later", async () => {
    const t = await playToken(secret, "u1", "aaaaaaaaaaa", "2026-11-17");
    expect(await verifyPlayToken(secret, "u1", "aaaaaaaaaaa", t, Date.UTC(2026, 10, 18, 1))).toBe(true);
    expect(await verifyPlayToken(secret, "u1", "aaaaaaaaaaa", t, Date.UTC(2026, 10, 19, 1))).toBe(false);
  });
  it("keys a signed-out device by a hash, never the raw id", async () => {
    const k = await listenerKey(null, "abcdefghijklmnop1234");
    expect(k).toMatch(/^dev:[0-9a-f]{24}$/);
    expect(k).not.toContain("abcdefghijklmnop1234");
    expect(await listenerKey("user-1", "whatever")).toBe("user-1");
    expect(await listenerKey(null, "short")).toBeNull();
  });
  it("parses a token off a delta only when well formed", () => {
    const [a, b] = parseUsageBatch({ events: [{ ...d({}), token: "A".repeat(22) }, { ...d({}), token: "<x>" }] });
    expect(a.token).toBe("A".repeat(22));
    expect(b.token).toBeUndefined();
  });
});

describe("admitDeltas", () => {
  it("drops deltas whose token failed", () => {
    const r = admitDeltas("u1", [d({}), d({ playId: "play-0002" })], [false, true], new Map(), 0);
    expect(r.accepted.map((x) => x.playId)).toEqual(["play-0002"]);
    expect(r.rejected).toEqual({ token: 1 });
  });
  it("caps one play's total, counting what the ledger already holds", () => {
    const held = new Map([["play-0001", { seconds: PLAY_CAP_SECONDS - 30, listener: "u1", videoId: "aaaaaaaaaaa" }]]);
    const r = admitDeltas("u1", [d({ seconds: 20 }), d({ seconds: 20 })], [true, true], held, 0);
    expect(r.accepted).toHaveLength(1);
    expect(r.rejected).toEqual({ play_cap: 1 });
  });
  it("caps a listener's day", () => {
    const r = admitDeltas("u1", [d({ seconds: 100 }), d({ playId: "play-0002", seconds: 100 })], [true, true], new Map(), LISTENER_DAY_CAP_SECONDS - 150);
    expect(r.accepted).toHaveLength(1);
    expect(r.rejected).toEqual({ day_cap: 1 });
  });
  it("refuses a play id that belongs to another listener or another track", () => {
    const held = new Map([["play-0001", { seconds: 10, listener: "someone-else", videoId: "aaaaaaaaaaa" }]]);
    expect(admitDeltas("u1", [d({})], [true], held, 0).rejected).toEqual({ play_reuse: 1 });
    const held2 = new Map([["play-0001", { seconds: 10, listener: "u1", videoId: "zzzzzzzzzzz" }]]);
    expect(admitDeltas("u1", [d({})], [true], held2, 0).rejected).toEqual({ play_reuse: 1 });
  });
  it("accepts an honest minute", () => {
    expect(admitDeltas("u1", [d({})], [true], new Map(), 0)).toEqual({ accepted: [d({})], rejected: {} });
  });
});
