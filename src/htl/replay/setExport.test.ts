import { describe, expect, it } from "vitest";
import { exportFileName, pickExportFormat } from "./setExport";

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
