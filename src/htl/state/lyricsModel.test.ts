// Settings.lyricsModel has one value since YouTube captions were removed as a lyrics source
// (operator, 2026-11-19: "clear them out and take out youtube lyrics"). A stored or synced
// "youtube" (or a Whisper-era id) reads as LRCLIB.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, migrateSettings, type Settings } from "@htl/state/settings";

describe("lyricsModel migration", () => {
  it("youtube → lrclib", () => {
    expect(migrateSettings({ lyricsModel: "youtube" } as unknown as Partial<Settings>).lyricsModel).toBe("lrclib");
  });
  it("Whisper ids and garbage → lrclib; lrclib stays", () => {
    for (const v of ["base", "small", "turbo", "", 7]) expect(migrateSettings({ lyricsModel: v } as unknown as Partial<Settings>).lyricsModel).toBe("lrclib");
    expect(migrateSettings({ lyricsModel: "lrclib" } as Partial<Settings>).lyricsModel).toBe("lrclib");
  });
  it("a synced blob merged over the defaults (settingsSync's path) migrates too", () => {
    expect(migrateSettings({ ...DEFAULT_SETTINGS, ...({ lyricsModel: "youtube" } as object) }).lyricsModel).toBe("lrclib");
  });
  it("a blob without the key is left alone (partial patches don't grow keys)", () => {
    expect("lyricsModel" in migrateSettings({} as Partial<Settings>)).toBe(false);
  });
});

// The whole captions path is gone from the code, not just unreachable: no client call, no route.
describe("no YouTube-captions lyrics path left in the code", () => {
  const root = join(__dirname, "../../..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f)) files.push(p);
    }
  };
  for (const d of ["src", "server", "worker"]) walk(join(root, d));

  it("nothing fetches or serves /api/captions, and nothing calls fetchCaptions", () => {
    const hits = files.filter((f) => /["'`]\/api\/captions|fetchCaptions\s*\(/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
  it("nothing hands the ribbon a 'youtube' lyrics source", () => {
    const hits = files.filter((f) => /onCues\([^)]*["']youtube["']|source:\s*["']youtube["'][^\n]*lines|model:\s*["']youtube["']/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});
