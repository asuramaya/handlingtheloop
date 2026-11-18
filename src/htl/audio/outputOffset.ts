// THE OUTPUT DELAY A DEVICE DOES NOT REPORT (operator, 2026-11-18: yes to a per-device manual offset
// for Bluetooth outputs that report 0 latency).
//
// A session lines devices up by what they PLAY OUT: the anchor's tick sends its playhead minus its
// audible latency, and a guest subtracts its own (AudioEngine.audibleLatency, 62a3e2d). That latency
// is read from the AudioContext (baseLatency + outputLatency), and Bluetooth often reports
// outputLatency = 0 (iOS and CarPlay always do) while its real delay is 150-250 ms. Such a device
// sounds that far behind everyone else and nothing can see it. This is the number a person enters
// for it, by ear.
//
// Stored HERE, in this browser's localStorage, keyed by output device: it belongs to this machine and
// that speaker, not to the profile (a profile follows the DJ to other hardware, where the number is
// wrong). Every read and write is wrapped: private windows and blocked storage throw, and then the
// offset is simply 0.

export const OUTPUT_OFFSET_MIN_MS = 0;
export const OUTPUT_OFFSET_MAX_MS = 500;
const PREFIX = "htl.outputOffsetMs.";

/** The storage key for an output device id ("" = the system default output). */
export function outputOffsetKey(sinkId: string): string {
  return PREFIX + (sinkId || "default");
}

export function clampOutputOffsetMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.max(OUTPUT_OFFSET_MIN_MS, Math.min(OUTPUT_OFFSET_MAX_MS, Math.round(ms)));
}

interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}
function store(): KV | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

// What this session set, for when storage is unavailable (the value still applies until reload).
const mem = new Map<string, number>();

/** The stored offset for this output, ms (0 when unset). */
export function loadOutputOffsetMs(sinkId: string, kv: KV | null = store()): number {
  const k = outputOffsetKey(sinkId);
  try {
    if (!kv) return mem.get(k) ?? 0;
    const v = kv.getItem(k);
    return v == null ? (mem.get(k) ?? 0) : clampOutputOffsetMs(Number(v));
  } catch {
    return mem.get(k) ?? 0;
  }
}

const listeners = new Set<() => void>();
/** Called after any save, so the engine can pick the new value up. Returns the unsubscribe. */
export function onOutputOffsetChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Store the offset for this output (0 removes it). Returns the value actually stored. */
export function saveOutputOffsetMs(sinkId: string, ms: number, kv: KV | null = store()): number {
  const v = clampOutputOffsetMs(ms);
  mem.set(outputOffsetKey(sinkId), v);
  try {
    if (v === 0) kv?.removeItem(outputOffsetKey(sinkId));
    else kv?.setItem(outputOffsetKey(sinkId), String(v));
  } catch {
    /* storage blocked: the value still applies for this session */
  }
  for (const cb of listeners) cb();
  return v;
}
