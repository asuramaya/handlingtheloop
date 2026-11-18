// Usage reporting: ships the meter's deltas (./meter) to the ledger at /api/usage.
//
// Batches go up once a minute and when the page is hidden (sendBeacon survives a closing tab).
// A signed-out device is identified by an opaque random id kept on this device; the server hashes
// it before storing, and it is never tied to an IP or an account.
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

/** Send deltas. `beacon` = the page is going away: hand them to the browser to deliver. */
export function sendUsage(deltas: UsageDeltaOut[], beacon = false): void {
  for (let i = 0; i < deltas.length; i += BATCH) {
    const body = JSON.stringify({ device: usageDeviceId(), events: deltas.slice(i, i + BATCH) });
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
      }).catch(() => {
        /* best effort: a lost minute is a lost minute, never a broken deck */
      });
    } catch {
      /* same */
    }
  }
}
