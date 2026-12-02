// THE SOUND LIBRARY, client side (server/library.ts): an account's sounds as REFERENCES — a hit or a
// loop of some track, its stems, its tempo, a name. Kept on the account, so they follow you to every
// device and play in a room the way song clips do (each device derives the audio from the track).

import type { SourceRef } from "./source";

export interface LibrarySound {
  id: string;
  name: string;
  source: SourceRef;
  srcBpm?: number;
  tags: string[];
  createdAt: number;
}

async function call<T>(method: string, path = "", body?: unknown): Promise<T | null> {
  try {
    const r = await fetch(`/api/library${path}`, {
      method,
      credentials: "same-origin",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

/** This account's sounds (null: signed out / offline). */
export const listLibrary = async () => (await call<{ sounds: LibrarySound[] }>("GET"))?.sounds ?? null;
export const addToLibrary = async (s: { name: string; source: SourceRef; srcBpm?: number; tags?: string[] }) => (await call<{ sound: LibrarySound }>("POST", "", s))?.sound ?? null;
export const renameSound = async (id: string, name: string) => (await call<{ sound: LibrarySound }>("PATCH", `/${encodeURIComponent(id)}`, { name }))?.sound ?? null;
export const removeSound = async (id: string) => !!(await call<{ ok: boolean }>("DELETE", `/${encodeURIComponent(id)}`));

/** A library sound matches a search: its name, its tags. */
export const soundMatches = (s: Pick<LibrarySound, "name" | "tags">, q: string) => {
  const t = q.trim().toLowerCase();
  return !t || s.name.toLowerCase().includes(t) || s.tags.some((x) => x.includes(t));
};
