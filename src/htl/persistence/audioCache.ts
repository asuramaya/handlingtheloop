// Durable audio-bytes cache in IndexedDB, keyed by videoId. Lets a refreshed
// deck re-hydrate instantly (and offline) instead of re-hitting the resolver.
// Stores the raw encoded bytes (audio/mp4 etc.), not the decoded PCM — far
// smaller, and decode is cheap browser-side. All ops fail soft (resolve to
// null / no-op) so the app works even where IndexedDB is unavailable.

const DB_NAME = "htl";
const STORE = "audio";
const STEM_STORE = "stems"; // separated stems (WAV bytes) keyed by `${videoId}:${modelId}`
const LYRICS_STORE = "lyrics"; // Whisper transcripts (JSON) keyed by videoId — never re-decode
const DB_VERSION = 3;

let dbPromise: Promise<IDBDatabase | null> | null = null;

// ★ THE CACHE MUST NOT HANG A LOAD, AND MUST NOT STAY BROKEN. "Fail soft" above covered errors, not
// silence: WebKit has shipped IndexedDB bugs where open() never fires success or error on a fresh
// page load, and where a backgrounded tab's connection is dropped ("Connection to Indexed Database
// server lost"). The first left every getAudio() pending forever, so the boot restore of a cached
// track sat on "loading" with no status and no end. The second was worse in the other direction:
// the dead connection was cached in dbPromise, so every later read threw InvalidStateError, was
// caught as a miss, and the device re-downloaded (or, offline, failed) every cached track for the
// rest of the tab's life. Both now end: open() and each request have a deadline, and a failed or
// closed connection is forgotten so the next call reopens. Each is written to the flight recorder.
const OPEN_DEADLINE_MS = 4000;
const OP_DEADLINE_MS = 8000;
type CacheLog = (ch: string, data: Record<string, unknown>) => void;
let log: CacheLog = () => {};
/** Wire the flight recorder (kept as an injected hook so this module stays dependency-free). */
export function setAudioCacheLog(fn: CacheLog): void {
  log = fn;
}

function forgetDb(why: string, db?: IDBDatabase | null): void {
  log("idb.reset", { why });
  dbPromise = null;
  try {
    db?.close();
  } catch {
    /* already gone */
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const p = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const done = (db: IDBDatabase | null) => {
      if (settled) {
        // open() answered after we gave up on it: keep it if nothing newer took its place.
        if (db && dbPromise === null) dbPromise = Promise.resolve(db);
        return;
      }
      settled = true;
      resolve(db);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      log("idb.open-timeout", { ms: OPEN_DEADLINE_MS });
      if (dbPromise === p) dbPromise = null; // the next call tries a fresh open
      done(null);
    }, OPEN_DEADLINE_MS);
    try {
      if (typeof indexedDB === "undefined") {
        clearTimeout(timer);
        return done(null);
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        if (!db.objectStoreNames.contains(STEM_STORE)) db.createObjectStore(STEM_STORE);
        if (!db.objectStoreNames.contains(LYRICS_STORE)) db.createObjectStore(LYRICS_STORE);
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        const db = req.result;
        // The browser closed it under us (storage pressure, a backgrounded iOS tab): reopen next time.
        db.onclose = () => {
          if (dbPromise && settled) forgetDb("closed");
        };
        db.onversionchange = () => forgetDb("versionchange", db);
        done(db);
      };
      req.onerror = () => {
        clearTimeout(timer);
        log("idb.open-error", { err: String(req.error?.message ?? req.error ?? "") });
        if (dbPromise === p) dbPromise = null;
        done(null);
      };
      req.onblocked = () => log("idb.open-blocked", {});
    } catch (e) {
      clearTimeout(timer);
      log("idb.open-error", { err: String((e as Error)?.message ?? e) });
      if (dbPromise === p) dbPromise = null;
      done(null);
    }
  });
  dbPromise = p;
  return p;
}

/** One request against an open db, with a deadline. A thrown transaction() (InvalidStateError on a
 *  connection the browser closed) forgets the connection so the next call reopens. */
function request<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, op: string, run: (s: IDBObjectStore) => IDBRequest, map: (r: unknown) => T, miss: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const done = (v: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      log("idb.op-timeout", { op, ms: OP_DEADLINE_MS });
      done(miss);
    }, OP_DEADLINE_MS);
    try {
      const tx = db.transaction(store, mode);
      const req = run(tx.objectStore(store));
      if (mode === "readonly") {
        req.onsuccess = () => done(map(req.result));
        req.onerror = () => done(miss);
      } else {
        tx.oncomplete = () => done(map(undefined));
        tx.onerror = () => done(miss);
        tx.onabort = () => done(miss);
      }
    } catch (e) {
      if ((e as { name?: string })?.name === "InvalidStateError") forgetDb(`${op}: ${String((e as Error).message ?? e).slice(0, 80)}`, db);
      done(miss);
    }
  });
}

/** Remove one cached track — a record that is present but cannot be decoded must not be served
 *  again on every refresh. */
export async function deleteAudio(videoId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await request(db, STORE, "readwrite", "deleteAudio", (s) => s.delete(videoId), () => undefined, undefined);
}

interface AudioRecord {
  bytes: ArrayBuffer;
  contentType: string;
  savedAt: number;
}

export async function getAudio(videoId: string): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
  const db = await openDb();
  if (!db) return null;
  return request(
    db,
    STORE,
    "readonly",
    "getAudio",
    (s) => s.get(videoId),
    (r) => {
      const rec = r as AudioRecord | undefined;
      // A record without bytes (a half-written put, an old shape) is a miss, not a crash downstream.
      return rec && rec.bytes && rec.bytes.byteLength > 0 ? { bytes: rec.bytes, contentType: rec.contentType } : null;
    },
    null,
  );
}

export async function putAudio(videoId: string, bytes: ArrayBuffer, contentType = "audio/mp4"): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const rec: AudioRecord = { bytes, contentType, savedAt: Date.now() };
  await request(db, STORE, "readwrite", "putAudio", (s) => s.put(rec, videoId), () => undefined, undefined);
}

export async function hasAudio(videoId: string): Promise<boolean> {
  return (await getAudio(videoId)) != null;
}

// --- separated-stem cache (so a refresh re-applies stems instantly instead of
// re-downloading from R2 or re-separating). Stores the four WAV byte buffers. ---
interface StemRecord {
  blobs: ArrayBuffer[];
  savedAt: number;
}

export async function getStemBlobs(key: string): Promise<ArrayBuffer[] | null> {
  const db = await openDb();
  if (!db) return null;
  return request(
    db,
    STEM_STORE,
    "readonly",
    "getStemBlobs",
    (s) => s.get(key),
    (r) => {
      const rec = r as StemRecord | undefined;
      return rec?.blobs && rec.blobs.length ? rec.blobs : null;
    },
    null,
  );
}

export async function putStemBlobs(key: string, blobs: ArrayBuffer[]): Promise<void> {
  const db = await openDb();
  if (!db) return;
  // fail soft (quota, etc.) — R2 remains the fallback
  await request(db, STEM_STORE, "readwrite", "putStemBlobs", (s) => s.put({ blobs, savedAt: Date.now() } as StemRecord, key), () => undefined, undefined);
}

// --- lyric-transcript cache. A Whisper decode is expensive (GPU + model download), so its
// JSON result is persisted by videoId and re-used forever: a track is transcribed ONCE,
// then every later load reads it straight from here (no re-decode, no spinner). ---
export interface LyricsCacheRecord {
  lines: unknown[]; // LyricsLine[] (kept untyped here to avoid a layer dep)
  model: string;
  ver?: number; // transcript-format version — bumped by the client to invalidate stale shapes
  savedAt: number;
}
export async function getLyricsLocal(videoId: string): Promise<LyricsCacheRecord | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(LYRICS_STORE, "readonly");
      const req = tx.objectStore(LYRICS_STORE).get(videoId);
      req.onsuccess = () => {
        const rec = req.result as LyricsCacheRecord | undefined;
        resolve(rec?.lines?.length ? rec : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
export async function putLyricsLocal(videoId: string, rec: { lines: unknown[]; model: string; ver?: number }): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(LYRICS_STORE, "readwrite");
      tx.objectStore(LYRICS_STORE).put({ ...rec, savedAt: Date.now() } as LyricsCacheRecord, videoId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
// Drop a cached transcript so a forced re-transcribe (user "reprocess lyrics") can't be
// short-circuited by the stale local record.
export async function deleteLyricsLocal(videoId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(LYRICS_STORE, "readwrite");
      tx.objectStore(LYRICS_STORE).delete(videoId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

// Cheap existence check — does NOT load the (possibly 100s-of-MB) blobs into RAM.
export async function hasStemBlobs(key: string): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STEM_STORE, "readonly");
      const req = tx.objectStore(STEM_STORE).getKey(key);
      req.onsuccess = () => resolve(req.result != null);
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function deleteStemBlobs(key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STEM_STORE, "readwrite");
      tx.objectStore(STEM_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

// Delete every stem key beginning with `prefix` (used to GC leftover windowed-
// separation temp blobs from a crashed/aborted run).
export async function clearStemBlobsByPrefix(prefix: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STEM_STORE, "readwrite");
      const store = tx.objectStore(STEM_STORE);
      const range = IDBKeyRange.bound(prefix, prefix + "￿");
      const req = store.openKeyCursor(range);
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) {
          store.delete(cur.key);
          cur.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
