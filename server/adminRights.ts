// Admin rights workflow (the Takedowns tab): notices, counter-notices and restores, and the
// repeat-offender view. A notice records who complained and about what; actioning it runs the
// existing takedown (by ISRC or by upload) and ties those takedown rows to it, so a restore lifts
// exactly them. Every step is audit-logged.
import {
  type D1Database,
  NOTICE_STATUSES,
  type NoticeStatus,
  RESTORE_AFTER_MS,
  createNotice,
  getNotice,
  linkTakedowns,
  liftTakedowns,
  listNotices,
  logAdminAction,
  repeatOffenders,
  setNoticeStatus,
} from "./db";
import { cleanIsrcCode } from "./identify/consensus";
import { json } from "./http";

/** The takedown the existing /api/takedown route performs, injected so this module stays testable. */
export type TakedownFn = (t: { videoId?: string; isrc?: string; reason: string; purge: boolean }) => Promise<{ videos: string[] }>;

const VIDEO = /^[\w-]{11}$/;
const clip = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");

function videoIdsFrom(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\s,]+/) : [];
  const out = new Set<string>();
  for (const x of raw) {
    const s = String(x).trim();
    if (VIDEO.test(s)) out.add(s);
    else {
      try {
        const u = new URL(s);
        const v = u.hostname === "youtu.be" ? u.pathname.slice(1, 12) : (u.searchParams.get("v") ?? u.pathname.match(/\/(?:shorts|embed|v|live)\/([\w-]{11})/)?.[1]);
        if (v && VIDEO.test(v)) out.add(v);
      } catch {
        /* not a URL */
      }
    }
  }
  return [...out].slice(0, 50);
}

export async function handleRightsRoutes(req: Request, url: URL, db: D1Database, email: string, takedown: TakedownFn): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/notices") && p !== "/api/offenders") return null;

  if (req.method === "GET" && p === "/api/notices") {
    const s = url.searchParams.get("status");
    const status = (NOTICE_STATUSES as readonly string[]).includes(s ?? "") ? (s as NoticeStatus) : null;
    return json(200, { notices: await listNotices(db, status) });
  }
  if (req.method === "GET" && p === "/api/offenders") {
    return json(200, { offenders: await repeatOffenders(db) });
  }

  if (req.method === "POST" && p === "/api/notices") {
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const claimant = clip(b.claimant, 200);
    const work = clip(b.work, 500);
    if (!claimant || !work) return json(400, { error: "claimant and work are required" });
    const isrc = cleanIsrcCode(clip(b.isrc, 20));
    const videoIds = videoIdsFrom(b.videos);
    if (!isrc && !videoIds.length) return json(400, { error: "name an ISRC or at least one upload" });
    const id = await createNotice(db, {
      claimant,
      contact: clip(b.contact, 300) || null,
      work,
      isrc,
      videoIds,
      url: clip(b.url, 500) || null,
      notes: clip(b.notes, 1000) || null,
      byEmail: email,
    });
    await logAdminAction(db, email, "notice.create", String(id), { claimant, work, isrc, videoIds });
    if (b.action === true) return actionNotice(db, id, email, takedown);
    return json(200, { ok: true, id });
  }

  const m = p.match(/^\/api\/notices\/(\d+)\/(action|counter|restore|reject)$/);
  if (req.method === "POST" && m) {
    const id = Number(m[1]);
    const n = await getNotice(db, id);
    if (!n) return json(404, { error: "no such notice" });
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (m[2] === "action") {
      if (n.status !== "open") return json(400, { error: `notice is ${n.status}` });
      return actionNotice(db, id, email, takedown);
    }
    if (m[2] === "counter") {
      if (n.status !== "actioned") return json(400, { error: "only an actioned notice can be countered" });
      const t = Date.now();
      await setNoticeStatus(db, id, "countered", {
        counter_at: t,
        counter_contact: clip(b.contact, 300) || null,
        counter_text: clip(b.text, 2000) || null,
        restore_after: t + RESTORE_AFTER_MS,
      });
      await logAdminAction(db, email, "notice.counter", String(id), { contact: clip(b.contact, 300) });
      return json(200, { ok: true, restoreAfter: t + RESTORE_AFTER_MS });
    }
    if (m[2] === "restore") {
      if (n.status !== "countered" && n.status !== "actioned") return json(400, { error: `notice is ${n.status}` });
      const lifted = await liftTakedowns(db, id);
      await setNoticeStatus(db, id, "restored", { restored_at: Date.now() });
      await logAdminAction(db, email, "notice.restore", String(id), { lifted, early: !!n.restore_after && Date.now() < n.restore_after });
      return json(200, { ok: true, lifted });
    }
    if (m[2] === "reject") {
      if (n.status !== "open") return json(400, { error: "only an open notice can be rejected" });
      await setNoticeStatus(db, id, "rejected", { notes: [n.notes, clip(b.reason, 500)].filter(Boolean).join(" · ") || null });
      await logAdminAction(db, email, "notice.reject", String(id), { reason: clip(b.reason, 500) });
      return json(200, { ok: true });
    }
  }
  return json(404, { error: "not found" });
}

async function actionNotice(db: D1Database, id: number, email: string, takedown: TakedownFn): Promise<Response> {
  const n = await getNotice(db, id);
  if (!n) return json(404, { error: "no such notice" });
  const since = Date.now() - 1;
  const reason = `notice #${id} (${n.claimant}): ${n.work}`.slice(0, 500);
  const removed = new Set<string>();
  if (n.isrc) for (const v of (await takedown({ isrc: n.isrc, reason, purge: true })).videos) removed.add(v);
  for (const v of JSON.parse(n.video_ids || "[]") as string[]) {
    for (const x of (await takedown({ videoId: v, reason, purge: true })).videos) removed.add(x);
  }
  await linkTakedowns(db, id, since);
  await setNoticeStatus(db, id, "actioned", { actioned_at: Date.now() });
  await logAdminAction(db, email, "notice.action", String(id), { removed: [...removed] });
  return json(200, { ok: true, id, removed: [...removed] });
}
