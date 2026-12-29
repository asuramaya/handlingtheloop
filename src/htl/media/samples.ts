// Client wrappers for the sampler GLOBAL-pad files (account-gated; bytes in R2, index
// in D1 — see server/samples.ts). Deck-region pads never hit the network. Upload sends
// the raw audio bytes as the request body with metadata in the query (no base64 bloat).

export interface SampleDto {
  id: string;
  pad: string; // "g0".."g3"
  name: string;
  durationMs: number | null;
  bytes: number | null;
  createdAt: number;
}

export const MAX_SAMPLE_BYTES = 12 * 1024 * 1024;
export const MAX_SAMPLE_MS = 30_000;

/** Upload (or replace) the clip on a global pad. `bytes` is the original encoded file. */
export async function uploadSample(
  pad: string,
  name: string,
  durationMs: number,
  bytes: ArrayBuffer,
  contentType: string,
): Promise<SampleDto> {
  const q = new URLSearchParams({ pad, name, durationMs: String(Math.round(durationMs)) });
  const res = await fetch(`/api/samples?${q.toString()}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": contentType || "audio/wav" },
    body: bytes,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j as { error?: string }).error || `HTTP ${res.status}`);
  return j as SampleDto;
}

export async function listSamples(): Promise<SampleDto[]> {
  const res = await fetch("/api/samples", { credentials: "same-origin" });
  if (!res.ok) return [];
  const j = (await res.json().catch(() => ({ samples: [] }))) as { samples: SampleDto[] };
  return j.samples ?? [];
}

export async function deleteSample(id: string): Promise<void> {
  await fetch(`/api/samples/${id}`, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
}

/** URL to fetch a clip's bytes for decoding (owner-only on the server). */
export const sampleAudioUrl = (id: string): string => `/api/samples/${id}/audio`;

// ★ THE ROOM A CLIP IS FETCHED FOR. A kit pad's clip may be ANY member's; the server lets a member read it
// when both are in the room the request names, by the same selector the room socket used (useRoom sets it).
let clipScope = "";
// …or the recorded SET being watched: its pads' clips are readable by whoever can watch it. It comes first:
// a set is only ever watched from home.
let clipSet = "";
export function setClipSet(id: string | null): void {
  clipSet = id ? `set=${encodeURIComponent(id)}` : "";
}
export function setClipScope(q: { jam?: string | null; join?: string | null; room?: string | null } | null): void {
  clipScope = q?.room ? `room=${encodeURIComponent(q.room)}` : q?.jam ? `jam=${encodeURIComponent(q.jam)}` : q?.join ? `join=${encodeURIComponent(q.join)}` : "";
}
export const clipAudioUrl = (id: string): string => `/api/samples/${encodeURIComponent(id)}/audio${clipSet || clipScope ? `?${clipSet || clipScope}` : ""}`;

/** Upload a LIBRARY clip (a recording or an imported file for a kit pad): not tied to a pad slot. */
export async function uploadClip(name: string, durationMs: number, bytes: ArrayBuffer, contentType: string): Promise<SampleDto> {
  const q = new URLSearchParams({ clip: "1", name, durationMs: String(Math.round(durationMs)) });
  const res = await fetch(`/api/samples?${q.toString()}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": contentType || "audio/wav" },
    body: bytes,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j as { error?: string }).error || `HTTP ${res.status}`);
  return j as SampleDto;
}

/** A GLBL slot's clip becomes a library clip (it now lives on a kit pad). */
export async function adoptClip(id: string): Promise<boolean> {
  const res = await fetch(`/api/samples/${encodeURIComponent(id)}`, { method: "PATCH", credentials: "same-origin" }).catch(() => null);
  return !!res?.ok;
}

/** A clip's bytes, or null (not signed in, not in its room, gone). */
export async function fetchClip(id: string): Promise<ArrayBuffer | null> {
  const res = await fetch(clipAudioUrl(id), { credentials: "same-origin" }).catch(() => null);
  return res && res.ok ? res.arrayBuffer() : null;
}
