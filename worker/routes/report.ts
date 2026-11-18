import { type Env, json, sessionUser } from "../shared";
import { allow, clientIp } from "../../server/security";
import { insertBugReport, isBugKind } from "../../server/db/bugReports";

interface BugReportBody {
  id?: string;
  version?: string;
  platform?: unknown;
  description?: string;
  sections?: unknown;
  events?: unknown;
  stemTrace?: string;
  url?: string;
  kind?: string;
  signature?: string;
}

/** Automatic reports carry no free text the user typed, but an error message can quote anything
 *  (a URL with a token, an email in a failed fetch). Scrubbed on the device first; again here, since
 *  the server never trusts a client to have done it. */
export function scrubAuto(s: string): string {
  return s
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/([?#])[^\s"'\\)]*/g, "$1…") // never past a quote or an escape: the input may be JSON
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<token>");
}

// Bug reports (Settings ▸ Debug → one click). Anonymous is allowed — a bug can hit a signed-out
// user; if signed in we stamp the account so it's traceable. ONE bounded row: every field is capped
// server-side (never trust client sizes), and it's per-IP rate-limited so the table can't be spammed.
// Read side is admin-only (the Access-gated admin worker), never exposed here.
export async function handleReportRoutes(url: URL, req: Request, env: Env): Promise<Response | null> {
  if (url.pathname !== "/api/bug-report") return null;
  if (req.method !== "POST") return json(405, { error: "POST only" });
  if (!env.DB) return json(503, { error: "no store" });
  if (!(await allow(env.RL_WRITE, clientIp(req)))) return json(429, { error: "rate limited" });

  const b = (await req.json().catch(() => null)) as BugReportBody | null;
  if (!b || typeof b !== "object") return json(400, { error: "bad body" });
  const kind = isBugKind(b.kind) ? b.kind : "user";
  const auto = kind !== "user";
  // An automatic report never carries the account: it was not the user's choice to send it, and a
  // crash is about the build and the device, not the person (operator, 2026-11-18).
  const user = auto ? null : await sessionUser(req, env).catch(() => null);

  const cap = (s: unknown, n: number) => (typeof s === "string" ? s.slice(0, n) : "");
  const id = cap(b.id, 64) || crypto.randomUUID();
  const version = cap(b.version, 40) || "unknown";
  const platform = JSON.stringify(b.platform ?? {}).slice(0, 2000);
  const scrub = auto ? scrubAuto : (s: string) => s;
  const description = scrub(cap(b.description, 2000));
  // Automatic reports are smaller: the last moments matter, not the whole ring.
  const snapshot = scrub(JSON.stringify(b.sections ?? []).slice(0, auto ? 12000 : 40000));
  const events = scrub(JSON.stringify(b.events ?? []).slice(0, auto ? 16000 : 40000));
  const stemTrace = cap(b.stemTrace, 8000) || null;
  const routeUrl = cap(b.url, 300).replace(/[?#].*$/, auto ? "" : "$&");
  const signature = typeof b.signature === "string" && /^[\w:.-]{1,64}$/.test(b.signature) ? b.signature : null;
  if (kind === "crash" && !signature) return json(400, { error: "crash needs a signature" });

  const r = await insertBugReport(env.DB, {
    id,
    kind,
    signature,
    accountId: user?.id ?? null,
    version,
    platform,
    description,
    snapshot,
    events,
    stemTrace,
    url: routeUrl,
  });
  return json(200, { ok: true, id, stored: r.stored });
}
