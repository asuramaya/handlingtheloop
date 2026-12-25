import { describe, expect, test } from "vitest";
import { CUE_NONE, jackId, jacksOf, planCue, type CueWorld, type OutputInfo } from "./cueJack";

const dev = (deviceId: string, label: string, groupId = deviceId): OutputInfo => ({ deviceId, label, groupId });
const speaker = dev("spk", "Built-in Speaker");
const flxLinux = dev("flx", "DDJ-FLX4 Analog Surround 4.0");
const flx = dev("flx", "DDJ-FLX4");
const linux = (o: Partial<CueWorld> = {}): CueWorld => ({ outs: [dev("default", "Default"), speaker, flxLinux], mainId: "", mainChannels: 2, linux: true, ...o });
const mac = (o: Partial<CueWorld> = {}): CueWorld => ({ outs: [dev("default", "Default - DDJ-FLX4", "flx"), speaker, flx], mainId: "", mainChannels: 4, linux: false, ...o });

describe("the controller's own headphone jack", () => {
  test("Linux: a DDJ-FLX4 is used unasked, whatever the main output is", () => {
    for (const mainId of ["", "spk", "flx"]) expect(planCue("", linux({ mainId }))).toEqual({ kind: "jack", via: "stream", deviceId: "flx", ownMixer: true });
  });
  test("four channels on the main output: straight to 3-4, by id or as the system default", () => {
    for (const mainId of ["", "flx"]) expect(planCue("", mac({ mainId }))).toEqual({ kind: "jack", via: "native", deviceId: "flx", ownMixer: true });
  });
  test("never on a device not known to have four channels: 3-4 would fold into the speakers", () => {
    expect(planCue("", mac({ mainChannels: 2 }))).toEqual({ kind: "none" });
    expect(planCue(jackId("flx"), mac({ mainChannels: 2 }))).toEqual({ kind: "none" });
    expect(planCue("", linux({ outs: [flx] }))).toEqual({ kind: "none" }); // Linux opened it as stereo
    expect(planCue("", mac({ mainId: "spk" }))).toEqual({ kind: "none" }); // the four channels are not the FLX4's
  });
  test("another four-channel device is offered, never taken unasked", () => {
    const w = linux({ outs: [speaker, dev("x", "Other Card Analog Surround 4.0")] });
    expect(jacksOf(w).map((d) => d.deviceId)).toEqual(["x"]);
    expect(planCue("", w)).toEqual({ kind: "none" });
    expect(planCue(jackId("x"), w)).toEqual({ kind: "jack", via: "stream", deviceId: "x", ownMixer: false });
  });
  test("None is off, a second device is itself, and an unplugged jack is silence", () => {
    expect(planCue(CUE_NONE, linux())).toEqual({ kind: "none" });
    expect(planCue("spk", linux())).toEqual({ kind: "device", deviceId: "spk" });
    expect(planCue(jackId("flx"), linux({ outs: [speaker] }))).toEqual({ kind: "none" });
  });
});
