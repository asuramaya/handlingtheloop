// The Bugs tab end to end: reports written through the PUBLIC route (worker/routes/report.ts), read,
// filtered, paged, grouped and resolved through the real admin handler, against SQLite with every
// migration applied.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryR2, sqliteD1 } from "./testing/sqliteD1";
import { SIGNATURE_DAY_CAP } from "./db/bugReports";

vi.mock("./access", () => ({ verifyAccess: async () => ({ ok: true, email: "admin@example.test" }) }));
const { handleAdmin } = await import("./admin");
const { handleReportRoutes, scrubAuto } = await import("../worker/routes/report");

let db: ReturnType<typeof sqliteD1>;
const call = async (method: string, path: string, body?: unknown) => {
  const res = await handleAdmin(
    new Request(`https://admin.example.test${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }),
    { DB: db, AUDIO: memoryR2() } as never,
    { waitUntil() {} },
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const send = async (body: Record<string, unknown>) => {
  const res = await handleReportRoutes(
    new URL("https://htl.example.test/api/bug-report"),
    new Request("https://htl.example.test/api/bug-report", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    { DB: db } as never,
  );
  return { status: res!.status, body: (await res!.json()) as Record<string, any> };
};
const base = (over: Record<string, unknown> = {}) => ({
  version: "abc1234",
  platform: { ua: "Mozilla/5.0 (iPhone)", mobile: true },
  description: "the deck went silent",
  sections: [{ title: "Engine", rows: [["ctx", "running"]] }],
  events: [{ t: 10, ch: "room.snapshot", applied: true }],
  url: "/",
  ...over,
});

beforeEach(() => {
  db = sqliteD1();
});

describe("public bug-report route", () => {
  it("stores a user report as kind user, and a crash with its signature", async () => {
    expect((await send(base({ id: "u1" }))).body).toMatchObject({ ok: true, id: "u1", stored: true });
    expect((await send(base({ id: "c1", kind: "crash", signature: "e:deadbeef", platform: { mobile: false } }))).body.stored).toBe(true);
    const row = db.raw.prepare("SELECT kind, signature FROM bug_reports ORDER BY id").all();
    expect(row.map((r) => ({ ...r }))).toEqual([
      { kind: "crash", signature: "e:deadbeef" },
      { kind: "user", signature: null },
    ]);
  });

  it("refuses a crash with no signature and treats an unknown kind as a user report", async () => {
    expect((await send(base({ id: "c", kind: "crash" }))).status).toBe(400);
    await send(base({ id: "x", kind: "nonsense" }));
    expect(db.raw.prepare("SELECT kind FROM bug_reports").get()).toMatchObject({ kind: "user" });
  });

  it("caps one crash signature per day and drops the rest without an error", async () => {
    for (let i = 0; i < SIGNATURE_DAY_CAP; i++) await send(base({ id: `c${i}`, kind: "crash", signature: "e:same" }));
    const over = await send(base({ id: "over", kind: "crash", signature: "e:same" }));
    expect(over.body).toMatchObject({ ok: true, stored: false });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM bug_reports").get()).toMatchObject({ n: SIGNATURE_DAY_CAP });
    // a user report is never capped this way
    expect((await send(base({ id: "u", signature: "e:same" }))).body.stored).toBe(true);
  });

  it("scrubs automatic reports of emails, query strings and long tokens", async () => {
    await send(base({ id: "c", kind: "crash", signature: "e:1", description: "fetch failed for a@b.co at /api/x?token=s3cret", url: "/room?invite=abc" }));
    const r = db.raw.prepare("SELECT description, url FROM bug_reports").get() as { description: string; url: string };
    expect(r.description).toBe("fetch failed for <email> at /api/x?…");
    expect(r.url).toBe("/room");
    expect(scrubAuto('{"m":"x?a=\\"q\\""}')).toBe('{"m":"x?…\\"q\\""}'); // stops at an escape: JSON stays JSON
    expect(scrubAuto("k " + "a".repeat(40))).toBe("k <token>");
  });
});

describe("admin Bugs tab", () => {
  beforeEach(async () => {
    await send(base({ id: "u-old", description: "old one" }));
    db.raw.prepare("UPDATE bug_reports SET created_at = created_at - 5000 WHERE id = 'u-old'").run();
    await send(base({ id: "u-new", version: "def5678", platform: { mobile: false } }));
    await send(base({ id: "c-1", kind: "crash", signature: "e:aaaa", description: "TypeError: x is undefined" }));
    await send(base({ id: "c-2", kind: "crash", signature: "e:aaaa", version: "def5678" }));
    await send(base({ id: "j-1", kind: "join-health", signature: "join:no-snapshot" }));
  });

  it("lists open reports newest first and filters by kind, build and platform", async () => {
    const all = (await call("GET", "/api/bugs")).body;
    expect(all.reports).toHaveLength(5);
    expect(all.reports[all.reports.length - 1].id).toBe("u-old");
    expect((await call("GET", "/api/bugs?kind=crash")).body.reports.map((r: { id: string }) => r.id).sort()).toEqual(["c-1", "c-2"]);
    expect((await call("GET", "/api/bugs?version=def5678")).body.reports.map((r: { id: string }) => r.id).sort()).toEqual(["c-2", "u-new"]);
    expect((await call("GET", "/api/bugs?platform=desktop")).body.reports.map((r: { id: string }) => r.id)).toEqual(["u-new"]);
    expect((await call("GET", "/api/bugs?account=with")).body.reports).toEqual([]);
  });

  it("pages with a cursor and never repeats or skips a row", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { reports: { id: string }[]; next: string | null } = (await call("GET", `/api/bugs?limit=2${cursor ? `&cursor=${cursor}` : ""}`)).body as never;
      seen.push(...page.reports.map((r) => r.id));
      cursor = page.next;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("returns the full report for the detail view", async () => {
    const r = (await call("GET", "/api/bugs/one?id=u-new")).body.report;
    expect(JSON.parse(r.snapshot)).toEqual([{ title: "Engine", rows: [["ctx", "running"]] }]);
    expect(JSON.parse(r.events)[0].ch).toBe("room.snapshot");
    expect((await call("GET", "/api/bugs/one?id=nope")).status).toBe(404);
  });

  it("resolves and reopens with a note, audit-logged", async () => {
    expect((await call("POST", "/api/bugs/resolve", { id: "u-new", note: "fixed in def5679" })).body).toEqual({ ok: true, changed: true });
    expect((await call("GET", "/api/bugs")).body.reports).toHaveLength(4);
    const resolved = (await call("GET", "/api/bugs?state=resolved")).body.reports;
    expect(resolved[0]).toMatchObject({ id: "u-new", resolved: 1, resolved_by: "admin@example.test", resolve_note: "fixed in def5679" });
    expect((await call("POST", "/api/bugs/resolve", { id: "u-new", resolved: false, note: "came back" })).body.changed).toBe(true);
    const audit = (await call("GET", "/api/audit")).body.actions;
    expect(audit.map((a: { action: string; target: string }) => [a.action, a.target])).toEqual([
      ["bug.reopen", "u-new"],
      ["bug.resolve", "u-new"],
    ]);
  });

  it("groups crashes by signature with counts, first/last seen and builds", async () => {
    const { crashes } = (await call("GET", "/api/bugs/crashes")).body;
    expect(crashes).toHaveLength(1);
    expect(crashes[0]).toMatchObject({ signature: "e:aaaa", n: 2, open: 2, builds: 2 });
    expect(crashes[0].versions.split(",").sort()).toEqual(["abc1234", "def5678"]);
    const r = await call("POST", "/api/bugs/resolve-signature", { signature: "e:aaaa", note: "shipped" });
    expect(r.body.resolved).toBe(2);
    expect((await call("GET", "/api/bugs/crashes")).body.crashes[0].open).toBe(0);
  });

  it("groups by build so a bad deploy shows as a spike", async () => {
    const { builds, daily } = (await call("GET", "/api/bugs/builds")).body;
    const by = Object.fromEntries(builds.map((b: { version: string }) => [b.version, b]));
    expect(by.abc1234).toMatchObject({ n: 3, user: 1, crash: 1, join_health: 1 });
    expect(by.def5678).toMatchObject({ n: 2, user: 1, crash: 1, join_health: 0 });
    expect(daily.reduce((s: number, d: { n: number }) => s + d.n, 0)).toBe(5);
  });

  it("puts the open count, new crash signatures and join-health failures on the Health tab", async () => {
    const h = (await call("GET", "/api/health")).body;
    expect(h.bugs).toMatchObject({ open: 5, crashes24h: 2, newCrashSignatures24h: 1, joinHealth24h: 1, users24h: 2 });
    expect(h.bugs.openByKind).toEqual({ user: 2, crash: 2, "join-health": 1 });
  });
});
