import { afterEach, describe, expect, it } from "vitest";
import { browseCueOn, noteBrowse, resetBrowseCue, setBrowseHardware } from "./browseCue";
import { isVirtualPort } from "../midi/MidiEngine";

// operator, 2026-11-24: "with no midi controller plugged, i still get the interface cues for a
// controller wheel".
describe("the library's browse cursor", () => {
  afterEach(() => resetBrowseCue());
  it("is hidden with no controller and no browsing", () => {
    expect(browseCueOn()).toBe(false);
  });
  it("shows while a real controller is connected, and goes when it is unplugged", () => {
    setBrowseHardware(true);
    expect(browseCueOn()).toBe(true);
    setBrowseHardware(false);
    expect(browseCueOn()).toBe(false);
  });
  it("shows once something browses (the arrows, a gamepad), and stays", () => {
    noteBrowse();
    setBrowseHardware(false);
    expect(browseCueOn()).toBe(true);
  });
  it("an OS virtual port is not a controller", () => {
    expect(isVirtualPort("Midi Through Port-0")).toBe(true);
    expect(isVirtualPort("DDJ-FLX4 MIDI 1")).toBe(false);
  });
});
