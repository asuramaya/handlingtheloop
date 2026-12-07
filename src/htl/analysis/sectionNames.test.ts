import { describe, expect, it } from "vitest";
import { nameSections } from "./sectionNames";
import type { BarFeatures } from "./structure";

// A track from sections of [bars, loudness (linear), low band (log1p level), rising?].
function track(sections: [number, number, number, boolean?][]): { f: BarFeatures; bounds: number[] } {
  const barStart: number[] = [];
  const energy: number[] = [];
  const bands: Float32Array[] = [];
  const bounds: number[] = [];
  let bar = 0;
  for (const [bars, loud, low, rising] of sections) {
    bounds.push(bar);
    for (let i = 0; i < bars; i++) {
      barStart.push(bar * 4);
      energy.push(rising ? loud * (0.25 + (1.5 * i) / bars) : loud);
      bands.push(Float32Array.from([low, low, 2, 2, 1, 1]));
      bar++;
    }
  }
  const z = (k: number) => Array.from({ length: bar }, () => new Float32Array(k));
  return { f: { barStart, energy: Float32Array.from(energy), chroma: z(12), bands, rhythm: z(16) }, bounds };
}

describe("nameSections", () => {
  it("a song: intro, verse, chorus (the loud letter that repeats), bridge, chorus, outro", () => {
    const { f, bounds } = track([
      [8, 0.1, 1],
      [16, 0.5, 3],
      [16, 1, 4],
      [16, 0.5, 3],
      [16, 1, 4],
      [8, 0.08, 0.5],
      [16, 1, 4],
      [8, 0.1, 1],
    ]);
    expect(nameSections(f, bounds, ["A", "B", "C", "B", "C", "D", "C", "E"])).toEqual(["Intro", "Verse", "Chorus", "Verse", "Chorus", "Bridge", "Chorus", "Outro"]);
  });
  it("a club track: its drop is the chorus; what climbs into it is the build; the bass-out middle the break", () => {
    const { f, bounds } = track([
      [16, 0.3, 2],
      [16, 0.4, 0.2, true],
      [32, 1, 4],
      [16, 0.2, 0.2],
      [16, 0.4, 0.2, true],
      [32, 1, 4],
      [16, 0.3, 2],
    ]);
    expect(nameSections(f, bounds, ["A", "B", "C", "D", "B", "C", "A"])).toEqual(["Intro", "Build", "Chorus", "Break", "Build", "Chorus", "Outro"]);
  });
  it("a flat track (no real level change) still gets names, from its place and its repeats", () => {
    const { f, bounds } = track([
      [16, 1, 3],
      [16, 1, 3],
      [16, 1, 3],
      [16, 1, 3],
    ]);
    const names = nameSections(f, bounds, ["A", "B", "A", "B"]);
    expect(names[0]).toBe("Intro");
    expect(names[3]).toBe("Outro");
    expect(names.slice(1, 3)).toContain("Chorus");
  });
});
