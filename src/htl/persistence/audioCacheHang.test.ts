import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The track cache must not be able to hang a restore or stay broken for the life of the tab. Two
// WebKit behaviours, modelled with a hand-rolled IndexedDB (the module keeps its connection in module
// state, so each case imports it fresh):
//   1. open() that never fires success or error — getAudio() used to wait forever, and the boot
//      restore of a cached deck sat on "loading" with no status and no end;
//   2. a connection the browser closed — transaction() throws InvalidStateError, which was caught as
//      a miss and the dead connection kept, so every later read was a miss too.

type Req = { result?: unknown; error?: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void; onblocked?: () => void };

function fakeDb(opts: { dead?: () => boolean; store?: Map<string, unknown> } = {}) {
  const store = opts.store ?? new Map<string, unknown>();
  const db = {
    objectStoreNames: { contains: () => true },
    onclose: null as null | (() => void),
    onversionchange: null as null | (() => void),
    close: vi.fn(),
    transaction: vi.fn(() => {
      if (opts.dead?.()) throw Object.assign(new Error("Connection to Indexed Database server lost. Refresh the page to try again"), { name: "InvalidStateError" });
      const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: () => unknown } = {
        objectStore: () => ({
          get: (k: string) => {
            const r: Req = {};
            setTimeout(() => {
              r.result = store.get(k);
              r.onsuccess?.();
            }, 0);
            return r;
          },
          put: (v: unknown, k: string) => {
            store.set(k, v);
            setTimeout(() => tx.oncomplete?.(), 0);
            return {};
          },
          delete: (k: string) => {
            store.delete(k);
            setTimeout(() => tx.oncomplete?.(), 0);
            return {};
          },
        }),
      };
      return tx;
    }),
  };
  return db;
}

const g = globalThis as { indexedDB?: unknown };
let saved: unknown;
beforeEach(() => {
  saved = g.indexedDB;
  vi.resetModules();
});
afterEach(() => {
  g.indexedDB = saved;
  vi.useRealTimers();
});

describe("audioCache under a misbehaving IndexedDB", () => {
  it("an open() that never answers ends as a miss at the deadline, logs it, and the next call reopens", async () => {
    vi.useFakeTimers();
    let opens = 0;
    const good = fakeDb({ store: new Map([["vid", { bytes: new ArrayBuffer(8), contentType: "audio/mp4" }]]) });
    g.indexedDB = {
      open: () => {
        opens++;
        const r: Req = {};
        if (opens > 1)
          setTimeout(() => {
            r.result = good;
            r.onsuccess?.();
          }, 0);
        return r; // the first open never fires anything
      },
    };
    const m = await import("./audioCache");
    const log = vi.fn();
    m.setAudioCacheLog(log);
    const first = m.getAudio("vid");
    await vi.advanceTimersByTimeAsync(4000);
    expect(await first).toBeNull();
    expect(log).toHaveBeenCalledWith("idb.open-timeout", { ms: 4000 });
    const second = m.getAudio("vid");
    await vi.advanceTimersByTimeAsync(10);
    expect((await second)?.bytes.byteLength).toBe(8);
    expect(opens).toBe(2);
  });

  it("a connection the browser closed is forgotten, so the next read reopens instead of missing forever", async () => {
    let dead = false;
    let opens = 0;
    const store = new Map<string, unknown>([["vid", { bytes: new ArrayBuffer(4), contentType: "audio/mp4" }]]);
    g.indexedDB = {
      open: () => {
        opens++;
        const r: Req = {};
        const conn = fakeDb({ store, dead: () => dead && conn === firstConn });
        if (opens === 1) firstConn = conn;
        setTimeout(() => {
          r.result = conn;
          r.onsuccess?.();
        }, 0);
        return r;
      },
    };
    let firstConn: unknown = null;
    const m = await import("./audioCache");
    const log = vi.fn();
    m.setAudioCacheLog(log);
    expect((await m.getAudio("vid"))?.bytes.byteLength).toBe(4);
    dead = true; // iOS dropped the connection while the tab was in the background
    expect(await m.getAudio("vid")).toBeNull(); // this read pays for it…
    expect(log).toHaveBeenCalledWith("idb.reset", expect.objectContaining({ why: expect.stringContaining("getAudio") }));
    expect((await m.getAudio("vid"))?.bytes.byteLength).toBe(4); // …the next one reopens and hits
    expect(opens).toBe(2);
  });

  it("deleteAudio removes a record, and an empty record reads as a miss", async () => {
    const store = new Map<string, unknown>([
      ["bad", { bytes: new ArrayBuffer(0), contentType: "audio/mp4" }],
      ["gone", { bytes: new ArrayBuffer(2), contentType: "audio/mp4" }],
    ]);
    g.indexedDB = {
      open: () => {
        const r: Req = {};
        setTimeout(() => {
          r.result = fakeDb({ store });
          r.onsuccess?.();
        }, 0);
        return r;
      },
    };
    const m = await import("./audioCache");
    expect(await m.getAudio("bad")).toBeNull();
    await m.deleteAudio("gone");
    expect(store.has("gone")).toBe(false);
    expect(await m.getAudio("gone")).toBeNull();
  });
});
