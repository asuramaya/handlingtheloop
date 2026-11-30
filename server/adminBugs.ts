// Admin Bugs tab routes (operator, 2026-11-18: "integrate bug reports into admin panel and make the
// flows and crash logs more accessible and part of the flow and routine of operation"). Reads the
// bug_reports table the public worker writes: user reports, crash logs and join-health reports.
// Resolving and reopening are audit-logged like every other admin write.
import {
  type D1Database,
  type BugFilter,
  buildGroups,
  crashGroups,
  getBugReport,
  isBugKind,
  listBugReports,
  logAdminAction,
  resolveSignature,
  setBugResolved,
} from "./db";
import { json } from "./http";

const note = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : null);

export async function handleBugRoutes(req: Request, url: URL, db: D1Database, email: string): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/bugs")) return null;
  const q = url.searchParams;

  if (req.method === "GET" && p === "/api/bugs") {
    const state = q.get("state");
    const platform = q.get("platform");
    const account = q.get("account");
    const f: BugFilter = {
      state: state === "resolved" || state === "all" ? state : "open",
      kind: isBugKind(q.get("kind")) ? (q.get("kind") as BugFilter["kind"]) : null,
      version: (q.get("version") || "").trim().slice(0, 40) || null,
      signature: (q.get("signature") || "").trim().slice(0, 64) || null,
      platform: platform === "mobile" || platform === "desktop" ? platform : null,
      account: account === "with" || account === "without" ? account : null,
    };
    const limit = Number(q.get("limit")) || 100;
    return json(200, await listBugReports(db, f, limit, q.get("cursor")));
  }
  if (req.method === "GET" && p === "/api/bugs/one") {
    const id = q.get("id");
    if (!id) return json(400, { error: "missing id" });
    const r = await getBugReport(db, id);
    return r ? json(200, { report: r }) : json(404, { error: "not found" });
  }
  if (req.method === "GET" && p === "/api/bugs/crashes") {
    const days = Math.max(1, Math.min(Number(q.get("days")) || 30, 365));
    return json(200, { crashes: await crashGroups(db, days) });
  }
  if (req.method === "GET" && p === "/api/bugs/builds") {
    const days = Math.max(1, Math.min(Number(q.get("days")) || 14, 90));
    return json(200, await buildGroups(db, days));
  }
  if (req.method === "POST" && p === "/api/bugs/resolve") {
    const b = (await req.json().catch(() => ({}))) as { id?: string; resolved?: boolean; note?: string };
    if (!b.id || typeof b.id !== "string") return json(400, { error: "missing id" });
    const resolved = b.resolved !== false;
    const changed = await setBugResolved(db, b.id, resolved, email, note(b.note));
    if (changed) await logAdminAction(db, email, resolved ? "bug.resolve" : "bug.reopen", b.id, { note: note(b.note) });
    return json(200, { ok: true, changed });
  }
  if (req.method === "POST" && p === "/api/bugs/resolve-signature") {
    const b = (await req.json().catch(() => ({}))) as { signature?: string; note?: string };
    if (!b.signature || !/^[\w:.-]{1,64}$/.test(b.signature)) return json(400, { error: "bad signature" });
    const n = await resolveSignature(db, b.signature, email, note(b.note));
    await logAdminAction(db, email, "bug.resolve-signature", b.signature, { resolved: n, note: note(b.note) });
    return json(200, { ok: true, resolved: n });
  }
  return null;
}
