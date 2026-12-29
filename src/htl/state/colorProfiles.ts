// Named LOOKS (Interface's profiles; the stored field and file kind still say "colour"): a saved, shareable
// snapshot of everything on the Interface tab (settingsProfiles.ts, LOOK_KEYS). Kept in Settings, so it
// syncs with the account, and exported as JSON to share. One saved before 2026-12-29 holds colours only,
// and changes only those when loaded.
import { LOOK_KEYS, pick } from "./settingsProfiles";

export type ColorValue = string | number | boolean | string[];
export type ColorSnapshot = Record<string, ColorValue>;

export interface ColorProfile {
  id: string;
  name: string;
  colors: ColorSnapshot; // the captured colour-setting values (see COLOR_PROFILE_KEYS)
  updatedAt: number;
}

export const COLOR_PROFILE_KEYS = LOOK_KEYS;

import { uid, exportEnvelope, parseEnvelope } from "./profiles";

const EXPORT_KIND = "htl-color-profile";
const EXPORT_VERSION = 1;

// Pull the colour-profile keys out of a settings-like object into a flat snapshot.
export function snapshotColors(s: Record<string, ColorValue>): ColorSnapshot {
  return pick(s, LOOK_KEYS) as ColorSnapshot;
}

export function createColorProfile(name: string, colors: ColorSnapshot): ColorProfile {
  return { id: uid("c"), name: name.trim() || "Untitled look", colors: { ...colors }, updatedAt: Date.now() };
}

export function duplicateColorProfile(p: ColorProfile): ColorProfile {
  return { ...p, id: uid("c"), name: `${p.name} copy`, colors: { ...p.colors }, updatedAt: Date.now() };
}

// Pretty JSON for clipboard / file — what gets shared.
export function exportColorProfile(p: ColorProfile): string {
  return exportEnvelope(EXPORT_KIND, EXPORT_VERSION, "profile", p);
}

// Parse a shared profile (pasted text / file). Returns a FRESH-id copy so importing never
// collides with an existing one. Only known colour keys are kept (drops anything foreign).
export function parseColorProfile(text: string): ColorProfile | null {
  return parseEnvelope<ColorProfile>(EXPORT_KIND, "profile", text, (raw) => {
    const p = raw as Partial<ColorProfile>;
    if (!p || typeof p.colors !== "object" || p.colors == null) return null;
    const colors = snapshotColors(p.colors as ColorSnapshot);
    if (Object.keys(colors).length === 0) return null;
    return {
      id: uid("c"),
      name: typeof p.name === "string" && p.name.trim() ? p.name : "Imported look",
      colors,
      updatedAt: Date.now(),
    };
  });
}
