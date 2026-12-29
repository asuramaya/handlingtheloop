import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, exportFeelProfile, holds, loadUnsaved, parseColorProfile, parseFeelProfile, sameValue, saveUnsaved, type Settings } from "@htl";
import { migrateSettings } from "../../htl/state/settings";
import { profilesForTab } from "./profileAdapters";
import { changedKeys, SECTION_KEYS } from "./settingsSections";

const S = (o: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), ...o });
/** A tab's list over settings that really change. */
function bar(tab: string, start: Settings) {
  const st = { s: start };
  return { st, get a() { return profilesForTab(tab, st.s, (n) => (st.s = n))!; } };
}

describe("a profile saves exactly what its tab shows (operator, 2026-12-29)", () => {
  it.each(["interface", "turntable", "controls"] as const)("%s: every setting on the tab comes back, and nothing else moves", (tab) => {
    const moved = S();
    for (const k of SECTION_KEYS[tab]) {
      const v = moved[k] as unknown;
      const alt: Record<string, unknown> = { quantizeMode: "wait", stretchEngine: moved.stretchEngine === "pv" ? "wsola" : "pv", stretchQuality: "hifi", autoPerformance: "showy", panelOrder: ["session", "people", "settings", "library"], keyBindings: { play: { primary: "KeyP", secondary: "" } } };
      (moved as unknown as Record<string, unknown>)[k] = k in alt ? alt[k] : /Dock$/.test(k) ? "left" : typeof v === "boolean" ? !v : typeof v === "number" ? v + 0.5 : "#123456";
    }
    expect(changedKeys(moved, tab)).toHaveLength(SECTION_KEYS[tab].length);
    const b = bar(tab, moved);
    const p = b.a.buildNew("Mine", b.a.snapshotCurrent());
    const read = b.a.parseText(b.a.exportText(p)); // through a shared file too
    b.st.s = S({ tempoRange: 50 });
    b.a.onCommit({ profiles: [read], activeId: read.id, payload: b.a.payloadOf(read) });
    for (const k of SECTION_KEYS[tab]) expect(b.st.s[k], k).toEqual(moved[k]);
    expect(b.st.s.tempoRange).toBe(50);
    expect(b.a.isCurrent(b.a.payloadOf(read))).toBe(true);
  });
  it("Audio, Stems and Lyrics have none", () => {
    for (const t of ["audio", "stems", "lyrics", "debug", "about"]) expect(profilesForTab(t, S(), () => {})).toBeNull();
  });
});

describe("changed or not", () => {
  it("a look saved with colours only is not 'changed' when loaded, and leaves the rest alone", () => {
    const old = parseColorProfile(JSON.stringify({ name: "Old", colors: { accentA: "#ff0000", glow: false } }))!;
    const b = bar("interface", S({ playheadWidth: 6 }));
    b.a.onCommit({ profiles: [old], activeId: old.id, payload: b.a.payloadOf(old) });
    expect(b.st.s.playheadWidth).toBe(6);
    expect(b.a.isCurrent(b.a.payloadOf(old))).toBe(true);
    b.st.s = { ...b.st.s, glow: true };
    expect(b.a.isCurrent(b.a.payloadOf(old))).toBe(false);
  });
  it("the order keys were written in is not a change", () => {
    expect(sameValue({ a: { x: 1, y: [1, 2] }, b: 2 }, { b: 2, a: { y: [1, 2], x: 1 } })).toBe(true);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(holds({ glow: true, slip: true }, { glow: true })).toBe(true);
  });
  it("the default entry really puts the defaults back", () => {
    const b = bar("interface", S({ accentA: "#ff0000", gridWeight: 2 }));
    b.a.onCommit({ profiles: [], activeId: null, payload: b.a.zeroPayload() });
    expect(changedKeys(b.st.s, "interface")).toEqual([]);
  });
});

describe("Audio setups become Turntable profiles", () => {
  const setup = { stretchEngine: "pv", stretchQuality: "hifi", stemQuality: "hifi", wirelessOutput: true };
  const old = () => S({ audioProfiles: [{ id: "a1", name: "Club", setup, updatedAt: 1 }], activeAudioProfileId: "a1" });
  it("moved once, whole, with the active one still active", () => {
    const s = migrateSettings(old());
    expect(s.feelProfiles).toEqual([{ id: "a1", name: "Club", setup, updatedAt: 1 }]);
    expect(s.activeFeelProfileId).toBe("a1");
    expect(s.audioProfiles).toEqual([]);
    expect(migrateSettings(structuredClone(s))).toEqual(s);
    // An older app on another device sends its list again: no second copy.
    expect(migrateSettings({ ...s, audioProfiles: old().audioProfiles }).feelProfiles).toHaveLength(1);
  });
  it("loading one sets the tempo engine and does not touch Stems or Audio", () => {
    const b = bar("turntable", migrateSettings(old()));
    expect(b.a.payloadOf(b.st.s.feelProfiles[0])).toEqual({ stretchEngine: "pv", stretchQuality: "hifi" });
  });
  it("an Audio file shared before still imports; nonsense values do not", () => {
    const f = parseFeelProfile(JSON.stringify({ kind: "htl-audio-profile", version: 1, profile: { name: "Club", setup: { ...setup, stretchTThresh: "loud", audioOutputId: "x" } } }))!;
    expect(f.setup).toEqual({ stretchEngine: "pv", stretchQuality: "hifi" });
    expect(parseFeelProfile(exportFeelProfile(f))?.setup).toEqual(f.setup);
    expect(parseFeelProfile("{}")).toBeNull();
  });
});

describe("changes put aside", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) });
  });
  it("one per tab, kept on this device", () => {
    saveUnsaved("look", { name: "Night", fromId: "c1", payload: { glow: false } });
    expect(loadUnsaved("look")).toEqual({ name: "Night", fromId: "c1", payload: { glow: false } });
    expect(loadUnsaved("feel")).toBeNull();
    saveUnsaved("look", null);
    expect(loadUnsaved("look")).toBeNull();
  });
});
