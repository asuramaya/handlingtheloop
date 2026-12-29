// WHAT A SAVED PROFILE HOLDS: exactly what its Settings tab shows (operator, 2026-12-29: one list per tab,
// "each saves exactly what its tab shows"; a look saves "everything on the tab").
//
//   Interface  LOOK_KEYS      colours, waveform, markers, contrast, panel placement
//   Controls   CONTROLS_KEYS  the key map, and the wheel / AUTO settings beside it
//   Turntable  FEEL_KEYS      platter, jog, grid lock, tempo engine
//   MIDI       its learned bindings (midi/maps.ts), which belong to a device
//
// ★ THE LISTS ARE HELD TO THE TABS BY A TEST (settingsProfiles.test.ts against SECTION_KEYS). The lists used
// to be kept by hand: a look forgot "Colour by" and came back different, and an Audio profile saved eight
// settings that had moved to other tabs and none of the two that had arrived.
// Audio has no profile: what is left there is the devices of one machine.
import { DEFAULT_SETTINGS, type Settings } from "./settings";
import { exportEnvelope, parseEnvelope, uid } from "./profiles";

export type SettingsPatch = Partial<Settings>;

export const LOOK_KEYS = [
  "accentA", "accentB", "bgColor", "textColor", "borderColor", "selectorColor", "loopColor", "markerColor", "shiftColor", "slipMoveColor",
  "stripColor", "stemDrumsColor", "stemBassColor", "stemVocalsColor", "stemOtherColor", "freqLowColor", "freqMidColor",
  "freqHighColor", "glow", "freqColors", "freqVividness", "bandLayers", "bandFromDeck", "stemsFollowDeck", "stemsOneLane", "waveformDebrick",
  "markerThickness", "playheadWidth", "gridWeight", "markerOutline", "overviewMarkerScale", "lanesMeet", "uiContrast", "inheritRoomColor", "deckArtAccent",
  "libraryDock", "settingsDock", "peopleDock", "sessionDock", "panelOrder", "panelDim",
] as const satisfies readonly (keyof Settings)[];

export const FEEL_KEYS = [
  "jogWeight", "jogSensitivity", "jogBendStrength", "quantizeMode", "gridLockCues", "vinylBrakeTime", "vinylStartTime", "backSpinLength", "slip",
  "stretchEngine", "stretchQuality", "stretchTransient", "stretchAa", "stretchTThresh", "syncPhaseGain",
] as const satisfies readonly (keyof Settings)[];

export const CONTROLS_KEYS = ["wheelSeeks", "keyHints", "keyBindings", "autoPerformance", "beatlockRangePct"] as const satisfies readonly (keyof Settings)[];

const DOCKS = ["left", "right", "center", "bottom"];
const PANELS = ["library", "settings", "people", "session"];
const ONE_OF: Partial<Record<keyof Settings, readonly string[]>> = {
  libraryDock: DOCKS, settingsDock: DOCKS, peopleDock: DOCKS, sessionDock: DOCKS,
  quantizeMode: ["jump", "wait"],
  stretchEngine: ["wsola", "pv"],
  stretchQuality: ["fast", "balanced", "hifi"],
  autoPerformance: ["subtle", "standard", "showy"],
};

/** May `v` be put into setting `k`? A profile is shared text, so its values are checked, not trusted. */
export function validSetting(k: keyof Settings, v: unknown): boolean {
  if (k in ONE_OF) return ONE_OF[k]!.includes(v as string);
  if (k === "panelOrder") return Array.isArray(v) && v.every((x) => PANELS.includes(x as string));
  if (/Color$|^accent/.test(k) && typeof DEFAULT_SETTINGS[k] === "string") return typeof v === "string" && /^(#[0-9a-f]{3,8})?$/i.test(v);
  if (typeof v === "number" && !Number.isFinite(v)) return false;
  return v !== null && typeof v === typeof DEFAULT_SETTINGS[k] && Array.isArray(v) === Array.isArray(DEFAULT_SETTINGS[k]);
}

/** The listed settings out of `s`, valid ones only. */
export function pick(s: Record<string, unknown> | SettingsPatch, keys: readonly (keyof Settings)[]): SettingsPatch {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = (s as Record<string, unknown>)[k];
    if (v !== undefined && validSetting(k, v)) out[k] = v;
  }
  return out as SettingsPatch;
}

export const defaultsOf = (keys: readonly (keyof Settings)[]): SettingsPatch => structuredClone(pick(DEFAULT_SETTINGS, keys));

/** The same value, whatever order its keys were written in (a synced or imported object is reordered). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Does `live` still have every setting `saved` holds? One it never held (saved before the setting
 *  existed) is not a change: an old look is not "changed" the moment it is loaded. */
export const holds = (live: SettingsPatch, saved: SettingsPatch): boolean =>
  (Object.keys(saved) as (keyof Settings)[]).every((k) => sameValue(live[k], saved[k]));

// ── FEEL: the Turntable's profiles. They replace the Audio "setups", whose tempo-engine settings live
//    there now; migrateSettings (settings.ts) moves the saved ones over, whole.
export interface FeelProfile {
  id: string;
  name: string;
  /** Turntable settings. One moved from Audio also still carries its stem settings; they are kept, not applied. */
  setup: Record<string, unknown>;
  updatedAt: number;
}

const KIND = "htl-turntable-profile";
const OLD_KIND = "htl-audio-profile";

export const createFeelProfile = (name: string, setup: SettingsPatch): FeelProfile => ({
  id: uid("t"),
  name: name.trim() || "Untitled feel",
  setup: { ...setup },
  updatedAt: Date.now(),
});
export const duplicateFeelProfile = (p: FeelProfile): FeelProfile => ({ ...p, id: uid("t"), name: `${p.name} copy`, setup: { ...p.setup }, updatedAt: Date.now() });
export const exportFeelProfile = (p: FeelProfile): string => exportEnvelope(KIND, 1, "profile", p);

/** A shared Turntable profile, or an Audio one from before it. A fresh id, and only valid settings. */
export function parseFeelProfile(text: string): FeelProfile | null {
  const read = (raw: unknown): FeelProfile | null => {
    const p = raw as Partial<FeelProfile> | null;
    if (!p || typeof p.setup !== "object" || !p.setup) return null;
    const setup = pick(p.setup, FEEL_KEYS);
    if (!Object.keys(setup).length) return null;
    return { ...createFeelProfile("", setup), name: typeof p.name === "string" && p.name.trim() ? p.name : "Imported feel" };
  };
  return parseEnvelope(KIND, "profile", text, read) ?? parseEnvelope(OLD_KIND, "profile", text, read);
}

// ── UNSAVED: what was in use before another profile was loaded, or before Revert. One per tab, on this
//    device, so trying a profile never costs the settings you had.
export interface Unsaved<P = unknown> {
  name: string;
  /** The profile it was a changed version of, if any. */
  fromId: string | null;
  payload: P;
}
const unsavedKey = (family: string) => `htl:unsaved:${family}`;

export function loadUnsaved<P>(family: string): Unsaved<P> | null {
  try {
    const u = JSON.parse(localStorage.getItem(unsavedKey(family)) ?? "null") as Unsaved<P> | null;
    return u && typeof u.name === "string" && u.payload && typeof u.payload === "object" ? u : null;
  } catch {
    return null;
  }
}
export function saveUnsaved(family: string, u: Unsaved | null): void {
  try {
    if (u) localStorage.setItem(unsavedKey(family), JSON.stringify(u));
    else localStorage.removeItem(unsavedKey(family));
  } catch {
    /* private mode: just not remembered */
  }
}
