// ONE PLACE THAT KNOWS WHAT "SAVE" MEANS ON EACH TAB.
//
// There is one save control, in the panel's header, and this is its switchboard: given the open tab it
// returns that tab's list, or null for a tab with nothing to save. Each list holds exactly what its tab
// shows (state/settingsProfiles.ts). Audio, Stems and Lyrics have none: what is there belongs to this
// machine, or is a switch or two.
import {
  type KeyBindings,
  type Settings,
  type SettingsPatch,
  type ColorSnapshot,
  CONTROLS_KEYS,
  FEEL_KEYS,
  LOOK_KEYS,
  createColorProfile,
  createFeelProfile,
  createKeyProfile,
  defaultsOf,
  duplicateColorProfile,
  duplicateFeelProfile,
  duplicateKeyProfile,
  exportColorProfile,
  exportFeelProfile,
  exportKeyProfile,
  holds,
  parseColorProfile,
  parseFeelProfile,
  parseKeyProfile,
  pick,
  sameValue,
} from "@htl";
import { createMap, duplicateMap, exportMap, parseMap, matchProfile, type UseMidi } from "@htl/midi";
import type { ProfileBarAdapter } from "../ProfileBar";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TabProfiles = ProfileBarAdapter<any, any>;

export function profilesForTab(tab: string, settings: Settings, onChange: (s: Settings) => void, midi?: UseMidi): TabProfiles | null {
  const set = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });

  if (tab === "interface") {
    return {
      family: "look",
      noun: "look",
      profiles: settings.colorProfiles ?? [],
      activeId: settings.activeColorProfileId ?? null,
      zeroLabel: "Default look",
      zeroPayload: () => defaultsOf(LOOK_KEYS),
      snapshotCurrent: () => pick(settings, LOOK_KEYS),
      isCurrent: (saved: SettingsPatch) => holds(settings, saved),
      payloadOf: (p) => pick(p.colors, LOOK_KEYS),
      buildNew: (name, look) => createColorProfile(name, look as ColorSnapshot),
      duplicate: duplicateColorProfile,
      updateProfile: (p, look) => ({ ...p, colors: look, updatedAt: Date.now() }),
      parseText: parseColorProfile,
      exportText: exportColorProfile,
      fileExt: "htltheme.json",
      onCommit: ({ profiles, activeId, payload }) => set({ ...payload, colorProfiles: profiles, activeColorProfileId: activeId }),
    };
  }

  if (tab === "turntable") {
    return {
      family: "feel",
      noun: "feel",
      profiles: settings.feelProfiles ?? [],
      activeId: settings.activeFeelProfileId ?? null,
      zeroLabel: "Default feel",
      zeroPayload: () => defaultsOf(FEEL_KEYS),
      snapshotCurrent: () => pick(settings, FEEL_KEYS),
      isCurrent: (saved: SettingsPatch) => holds(settings, saved),
      payloadOf: (p) => pick(p.setup, FEEL_KEYS),
      buildNew: createFeelProfile,
      duplicate: duplicateFeelProfile,
      updateProfile: (p, setup) => ({ ...p, setup: { ...p.setup, ...setup }, updatedAt: Date.now() }),
      parseText: parseFeelProfile,
      exportText: exportFeelProfile,
      fileExt: "htlturntable.json",
      onCommit: ({ profiles, activeId, payload }) => set({ ...payload, feelProfiles: profiles, activeFeelProfileId: activeId }),
    };
  }

  if (tab === "controls") {
    return {
      family: "keys",
      noun: "keys",
      profiles: settings.keyProfiles ?? [],
      activeId: settings.activeKeyProfileId ?? null,
      zeroLabel: "Default keys",
      zeroPayload: () => defaultsOf(CONTROLS_KEYS),
      snapshotCurrent: () => pick(settings, CONTROLS_KEYS),
      isCurrent: (saved: SettingsPatch) => holds(settings, saved),
      payloadOf: (p) => ({ ...p.controls, keyBindings: p.bindings }),
      buildNew: (name, s) => createKeyProfile(name, (s.keyBindings ?? {}) as KeyBindings, s),
      duplicate: duplicateKeyProfile,
      updateProfile: (p, { keyBindings, ...controls }) => ({ ...p, bindings: keyBindings ?? {}, controls, updatedAt: Date.now() }),
      parseText: parseKeyProfile,
      exportText: exportKeyProfile,
      fileExt: "htlkeys.json",
      onCommit: ({ profiles, activeId, payload }) => set({ ...payload, keyProfiles: profiles, activeKeyProfileId: activeId }),
    };
  }

  if (tab === "midi" && midi) {
    const s = midi.status;
    const device = s.state === "connected" ? s.device : null;
    const matched = matchProfile(device);
    return {
      family: "midi",
      noun: "map",
      profiles: settings.midiMaps,
      activeId: settings.activeMidiMapId,
      zeroLabel: matched ? `${matched.name}, built in` : "Built-in map",
      zeroPayload: () => ({}),
      snapshotCurrent: () => ({ ...settings.midiBindings }),
      isCurrent: (saved) => sameValue(settings.midiBindings, saved),
      payloadOf: (m) => ({ ...m.bindings }),
      buildNew: (name, b) => createMap(name, { device, basedOn: matched?.id ?? null, bindings: b }),
      duplicate: duplicateMap,
      updateProfile: (m, b) => ({ ...m, bindings: b, updatedAt: Date.now() }),
      parseText: parseMap,
      exportText: exportMap,
      optionSuffix: (m) => (m.device ? ` · ${m.device}` : ""),
      fileExt: "htlmidi.json",
      onCommit: ({ profiles, activeId, payload }) => set({ midiMaps: profiles, activeMidiMapId: activeId, ...(payload ? { midiBindings: payload } : {}) }),
    };
  }

  return null;
}
