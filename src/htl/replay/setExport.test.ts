import { describe, expect, it } from "vitest";
import { exportFileName, patchWebmDuration, pickExportFormat } from "./setExport";

describe("pickExportFormat", () => {
  it("prefers Opus in WebM, then falls back to AAC where that is all there is (Safari)", () => {
    expect(pickExportFormat(() => true)).toEqual({ mime: "audio/webm;codecs=opus", ext: "webm" });
    expect(pickExportFormat((t) => t === "audio/mp4")).toEqual({ mime: "audio/mp4", ext: "m4a" });
  });
  it("is null with no recorder or no supported type, and treats a throw as no", () => {
    expect(pickExportFormat(undefined)).toBeNull();
    expect(pickExportFormat(() => false)).toBeNull();
    expect(
      pickExportFormat(() => {
        throw new Error("unknown");
      }),
    ).toBeNull();
  });
});

describe("exportFileName", () => {
  it("keeps the owner's title, drops what a filesystem refuses", () => {
    expect(exportFileName("Warehouse warmup", "webm")).toBe("Warehouse warmup.webm");
    expect(exportFileName('Set: 12/17 "late" *b2b*', "m4a")).toBe("Set 12 17 late b2b.m4a");
  });
  it("never produces an empty name", () => {
    expect(exportFileName("  /// ", "webm")).toBe("set.webm");
  });
});

describe("patchWebmDuration — a streamed WebM gets its length", () => {
  // EBML header (empty) · Segment (unknown size) · Info { TimecodeScale = 1 ms } · Cluster (empty)
  const file = (scale = [0x0f, 0x42, 0x40]) =>
    new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x80,
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0x15, 0x49, 0xa9, 0x66, 0x80 | (3 + 1 + scale.length), 0x2a, 0xd7, 0xb1, 0x80 | scale.length, ...scale,
      0x1f, 0x43, 0xb6, 0x75, 0x80,
    ]);
  const durationIn = (b: Uint8Array) => {
    for (let i = 0; i < b.length - 10; i++) if (b[i] === 0x44 && b[i + 1] === 0x89 && b[i + 2] === 0x88) return new DataView(b.buffer, b.byteOffset + i + 3, 8).getFloat64(0);
    return null;
  };

  it("adds Duration to Info in timecode units and resumes the file at the Cluster", () => {
    const f = file();
    const p = patchWebmDuration(f, 24_900)!;
    expect(durationIn(p.head)).toBe(24_900); // 1 ms units
    const whole = new Uint8Array([...p.head, ...f.subarray(p.resumeAt)]);
    expect([...whole.subarray(whole.length - 5)]).toEqual([0x1f, 0x43, 0xb6, 0x75, 0x80]);
    // Info's new size (8-byte vint) covers the old payload + the 11-byte Duration.
    expect(whole[21]).toBe(0x01);
    expect(whole[28]).toBe(7 + 11);
  });

  it("converts to the file's own timecode scale", () => {
    expect(durationIn(patchWebmDuration(file([0x1e, 0x84, 0x80]), 1000)!.head)).toBe(500); // 2 ms units
  });

  it("leaves a file that already has a duration, or isn't WebM, alone", () => {
    const f = file();
    const p = patchWebmDuration(f, 1000)!;
    expect(patchWebmDuration(new Uint8Array([...p.head, ...f.subarray(p.resumeAt)]), 5)).toBeNull();
    expect(patchWebmDuration(new Uint8Array([0, 1, 2, 3, 4, 5]), 5)).toBeNull();
  });
});
