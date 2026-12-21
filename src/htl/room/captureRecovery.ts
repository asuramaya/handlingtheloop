// A live set must survive the host's tab. The capture (setCapture.ts) is held in memory and posted
// when the host presses End, so a reload mid-set kept only what came after the reload, and a closed
// tab kept nothing (reproduced 2026-12-20: a reload 13 s into a set saved a 16 s set of the second
// half only). The operator's rule, 2026-12-17: "the existing set recording is supposed to be
// automatic for live sessions".
//
// So the recording so far is checkpointed to IndexedDB every few seconds while live, and on the
// next load one of three things happens to it (decideRecovery):
//   resume  — the host is back in the SAME live broadcast soon enough: the checkpoint goes in front
//             of the new capture (SetCapture.adopt) and the set stays one set;
//   upload  — the broadcast is over (End was pressed but the save didn't land, or the host never
//             came back): it is saved as a draft like any ended set;
//   wait    — too early to tell (a reload whose socket hasn't said "you're live" yet).
// A checkpoint belongs to the account that made it and is never saved to another.
import type { CapturedSet } from "./setCapture";

export interface CaptureCheckpoint extends CapturedSet {
  owner: string; // the account id that recorded it
  savedAt: number; // wall clock (ms) of this checkpoint
  ended: boolean; // End was pressed: this is a finished set awaiting a successful save
}

/** How long after the last checkpoint a returning host still continues the same set. */
export const RESUME_WINDOW_MS = 10 * 60_000;
/** How long a fresh load waits for its socket to report a live broadcast before calling the set over. */
export const RECOVERY_GRACE_MS = 20_000;
/** How often the recording is checkpointed while live. */
export const CHECKPOINT_EVERY_MS = 5_000;

export type Recovery = "resume" | "upload" | "wait" | "ignore";

export function decideRecovery(p: {
  cp: CaptureCheckpoint | null;
  me: string | null; // the signed-in account, null while unknown / signed out
  now: number;
  liveHost: boolean; // this device is hosting a public broadcast right now
  graceOver: boolean; // the page has been up long enough that "not live" means not live
}): Recovery {
  const { cp, me } = p;
  if (!cp || !me || cp.owner !== me) return "ignore"; // someone else's recording is not ours to save
  if (cp.ended) return "upload"; // a finished set whose save never landed
  if (p.now - cp.savedAt > RESUME_WINDOW_MS) return "upload"; // too long ago to be the same set
  if (p.liveHost) return "resume";
  return p.graceOver ? "upload" : "wait";
}

// ── The store: one record, key "current". Failures are swallowed: a checkpoint is a safety net,
// never a reason for the live set itself to fail.
const DB = "htl-capture";
const STORE = "checkpoint";
const KEY = "current";

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | null> {
  return open().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const tx = db.transaction(STORE, mode);
          const req = fn(tx.objectStore(STORE));
          tx.oncomplete = () => {
            db.close();
            resolve(req ? (req.result as T) : null);
          };
          tx.onerror = tx.onabort = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      }),
  );
}

export const captureStore = {
  load: () => run<CaptureCheckpoint | undefined>("readonly", (s) => s.get(KEY)).then((v) => v ?? null),
  save: (cp: CaptureCheckpoint) => run("readwrite", (s) => void s.put(cp, KEY)).then(() => undefined),
  clear: () => run("readwrite", (s) => void s.delete(KEY)).then(() => undefined),
};

/** The set a checkpoint holds, as saveSet takes it. */
export function checkpointSet(cp: CaptureCheckpoint): CapturedSet {
  return { engineVersion: cp.engineVersion, duration: cp.duration, log: cp.log, tracklist: cp.tracklist, coverVideo: cp.coverVideo };
}
