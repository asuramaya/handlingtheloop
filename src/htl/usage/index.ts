// Usage reporting: ships the meter's deltas (./meter) to the ledger at /api/usage.
//
// Batches go up once a minute and when the page is hidden (sendBeacon survives a closing tab).
// Each delta carries the PLAY TOKEN the server minted for this listener, this track and today
// (server/usageToken.ts); it is fetched when a deck loads the track, so it is in hand by the
// first flush.
//
// A signed-out device is identified by an opaque random id kept on this device; the server hashes
// it before storing, and it is never tied to an IP or an account. With Global Privacy Control on,
// the id is NOT stored: it lives for this page only, so nothing persists on the device (the
// listener then counts as new on every visit, which only inflates the unique-listener figure).
export * from "./meter";
import type { UsageDeltaOut } from "./meter";

const DEVICE_KEY = "htl_usage_device";
const BATCH = 40; // server/db/usage.ts MAX_DELTAS_PER_BATCH

function randomId(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, bytes * 2);
}

/** A fresh play id (the ledger's per-play key). */
export const newPlayId = (): string => randomId(10);

let device: string | null = null;
export function usageDeviceId(): string {
  if (device) return device;
  const gpc = typeof navigator !== "undefined" && (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
  if (gpc) return (device = randomId(16));
  try {
    device = localStorage.getItem(DEVICE_KEY);
    if (!device || !/^[A-Za-z0-9_-]{16,64}$/.test(device)) {
      device = randomId(16);
      localStorage.setItem(DEVICE_KEY, device);
    }
  } catch {
    device ??= randomId(16); // storage blocked: one id for this page's life
  }
  return device;
}

// --- play tokens --------------------------------------------------------------------------------

const utcDay = () => new Date().toISOString().slice(0, 10);
const tokens = new Map<string, string | null>(); // `${videoId}|${day}` → token (null = not required)
const pending = new Map<string, Promise<void>>();
const failures = new Map<string, number>(); // key → when the last fetch failed

/** Make sure a token for this track today is held or on its way. Cheap to call every tick. */
export function prefetchPlayToken(videoId: string | null): Promise<void> {
  if (!videoId || !/^[\w-]{11}$/.test(videoId)) return Promise.resolve();
  const key = `${videoId}|${utcDay()}`;
  if (tokens.has(key)) return Promise.resolve();
  const inflight = pending.get(key);
  if (inflight) return inflight;
  const failedAt = failures.get(key);
  if (failedAt && Date.now() - failedAt < 30_000) return Promise.resolve(); // back off, don't hammer
  const p = fetch("/api/usage/token", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ videoId, device: usageDeviceId() }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { token?: string | null; required?: boolean } | null) => {
      if (j && (j.token || j.required === false)) tokens.set(key, j.token ?? null);
      else failures.set(key, Date.now());
    })
    .catch(() => {
      failures.set(key, Date.now()); // retried after the back-off
    })
    .finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

/** Forget every held token (the server says the listener changed). Exported for tests. */
export function forgetPlayTokens(): void {
  tokens.clear();
  failures.clear();
}

function tokenFor(videoId: string): string | undefined {
  // Today's token, else yesterday's (a play that started before midnight UTC).
  for (const day of [utcDay(), new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)]) {
    const t = tokens.get(`${videoId}|${day}`);
    if (t) return t;
  }
  return undefined;
}

// --- sending ------------------------------------------------------------------------------------

function post(deltas: UsageDeltaOut[], beacon: boolean): void {
  for (let i = 0; i < deltas.length; i += BATCH) {
    const events = deltas.slice(i, i + BATCH).map((d) => {
      const token = tokenFor(d.videoId);
      return token ? { ...d, token } : d;
    });
    const body = JSON.stringify({ device: usageDeviceId(), events });
    try {
      if (beacon && typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon("/api/usage", new Blob([body], { type: "text/plain" }));
        continue;
      }
      void fetch("/api/usage", {
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: { "content-type": "text/plain" },
        body,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { rejected?: Record<string, number> } | null) => {
          // ★ A REJECTED TOKEN MEANS THE LISTENER CHANGED (2026-12-08). Tokens are per listener, and
          // the cache is not: another tab signing in or out switches the cookie under this one, and
          // every delta then failed as `token` until the next UTC day. Drop them; the next flush
          // fetches tokens for whoever is listening now.
          if (j?.rejected?.token) forgetPlayTokens();
        })
        .catch(() => {
        /* best effort: a lost minute is a lost minute, never a broken deck */
      });
    } catch {
      /* same */
    }
  }
}

/** Send deltas. `beacon` = the page is going away: hand them to the browser now, with whatever
 *  tokens are already held. Otherwise wait (briefly) for any token still being fetched. */
export function sendUsage(deltas: UsageDeltaOut[], beacon = false): void {
  if (!deltas.length) return;
  if (beacon) return post(deltas, true);
  const waits = deltas.filter((d) => !tokenFor(d.videoId)).map((d) => prefetchPlayToken(d.videoId));
  if (!waits.length) return post(deltas, false);
  void Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 5000))]).then(() => post(deltas, false));
}
