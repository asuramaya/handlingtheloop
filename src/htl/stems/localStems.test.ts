import { beforeEach, describe, expect, it, vi } from "vitest";

// A phone's refresh reads its OWN saved stems (loadStemsLocalPacked) instead of re-downloading them,
// and a saved set that cannot be read is evicted with a ring line instead of being retried, failed and
// ignored on every refresh.

const blobs = new Map<string, ArrayBuffer[]>();
const deleted: string[] = [];
vi.mock("../persistence", () => ({
  getStemBlobs: async (k: string) => blobs.get(k) ?? null,
  putStemBlobs: async () => {},
  hasStemBlobs: async (k: string) => blobs.has(k),
  deleteStemBlobs: async (k: string) => {
    deleted.push(k);
    blobs.delete(k);
  },
}));

const { loadStemsLocal, loadStemsLocalPacked, setStemCacheLog } = await import("./index");

// A context whose decoder rejects everything — a blob that no longer decodes.
const brokenCtx = { decodeAudioData: () => Promise.reject(Object.assign(new Error("Decoding failed"), { name: "EncodingError" })), sampleRate: 48000 } as unknown as BaseAudioContext;

describe("local stem cache", () => {
  beforeEach(() => {
    blobs.clear();
    deleted.length = 0;
  });

  it("a miss is a quiet null (nothing to evict)", async () => {
    const log = vi.fn();
    setStemCacheLog(log);
    expect(await loadStemsLocalPacked(brokenCtx, "v", "htdemucs")).toBeNull();
    expect(deleted).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it("a partial set (a put cut short) is evicted and logged — both readers", async () => {
    const log = vi.fn();
    setStemCacheLog(log);
    blobs.set("v:htdemucs", [new ArrayBuffer(4), new ArrayBuffer(4)]);
    expect(await loadStemsLocalPacked(brokenCtx, "v", "htdemucs")).toBeNull();
    expect(deleted).toEqual(["v:htdemucs"]);
    expect(log).toHaveBeenCalledWith("stems.local-evict", { vid: "v", model: "htdemucs", why: "partial", blobs: 2 });
    blobs.set("w:htdemucs", [new ArrayBuffer(4)]);
    expect(await loadStemsLocal(brokenCtx, "w", "htdemucs")).toBeNull();
    expect(deleted).toEqual(["v:htdemucs", "w:htdemucs"]);
  });

  it("a set that no longer decodes is evicted, so the next refresh goes to the network once, not forever", async () => {
    const log = vi.fn();
    setStemCacheLog(log);
    blobs.set("v:htdemucs", [1, 2, 3, 4].map(() => new ArrayBuffer(16)));
    expect(await loadStemsLocal(brokenCtx, "v", "htdemucs")).toBeNull();
    expect(deleted).toEqual(["v:htdemucs"]);
    expect(log).toHaveBeenCalledWith("stems.local-evict", expect.objectContaining({ vid: "v", why: expect.stringContaining("decode") }));
  });
});
