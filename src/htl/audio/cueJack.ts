// THE HEADPHONE JACK ON THE CONTROLLER ITSELF (operator, 2026-12-22: "getting the flx headphone jack to
// work", "how to get the app to do it").
//
// A DJ controller with its own sound card is ONE output device with four channels: the speakers on 1-2,
// the headphones on 3-4. A cue that wants "another device" therefore can never reach that jack. Two ways
// in, and which one works depends on the browser and the system:
//
//   native  the page's own output offers four channels (destination.maxChannelCount >= 4): the cue goes
//           straight to channels 3-4 of the same context, with no added delay. It needs the MAIN output to
//           be the controller.
//   stream  Linux: Chrome reports the sound server's general channel count (2) for every device, but a
//           media element keeps its own layout, so a 4-channel stream with 1-2 empty and the cue on 3-4
//           arrives as it is (measured: steady, no gaps, about 60 ms behind the speakers). Only where the
//           device NAME says it has four channels: a stereo device would fold 3-4 into the speakers, and
//           the room would hear the cue.

/** `audioCueOutputId` when headphones are switched off by hand. "" means automatic. */
export const CUE_NONE = "none";
const JACK = "#3-4";

/** The setting value for "the headphone jack of this device". */
export const jackId = (deviceId: string): string => deviceId + JACK;

export interface OutputInfo {
  deviceId: string;
  label: string;
  groupId: string;
}

export type CuePlan =
  | { kind: "none" }
  | { kind: "device"; deviceId: string } // a second device, stereo
  // ownMixer: the board blends cue with master, and sets the level, on its own knobs (after 3-4), so the
  // app sends the plain cue there. Blending here too applied the knob twice: at full MST the board
  // ignores 3-4, and what the app had put there was never heard (operator, 2026-12-24, on the FLX4).
  | { kind: "jack"; via: "native" | "stream"; deviceId: string; ownMixer: boolean };

/** What the board and Settings need to know: where they go, and the jacks that could be chosen. */
export interface CueRoute {
  plan: CuePlan;
  jacks: OutputInfo[];
}

export interface CueWorld {
  outs: readonly OutputInfo[];
  mainId: string; // the chosen main output, "" = system default
  mainChannels: number; // what the running context offers on it (destination.maxChannelCount)
  linux: boolean;
}

/** Controllers whose headphones are known to be on 3-4, so the cue may go there unasked, and whose own
 *  MIX, LEVEL and MASTER CUE work the headphones inside the board. */
const KNOWN = /\bDDJ-FLX4\b/i;
/** How Linux names a device it opened with four channels, front and rear pairs. */
const FOUR = /\bsurround 4\.0\b/i;

const isAlias = (id: string) => id === "" || id === "default" || id === "communications";

/** Is `d` the main output? The system default is an alias: it is matched by the group it shares. */
function isMain(d: OutputInfo, w: CueWorld): boolean {
  if (!isAlias(w.mainId)) return d.deviceId === w.mainId;
  const alias = w.outs.find((o) => o.deviceId === (w.mainId || "default"));
  return !!alias?.groupId && alias.groupId === d.groupId;
}

function jackVia(d: OutputInfo, w: CueWorld): "native" | "stream" | null {
  if (isAlias(d.deviceId)) return null;
  if (w.mainChannels >= 4 && isMain(d, w)) return "native";
  if (w.linux && FOUR.test(d.label)) return "stream";
  return null;
}

/** The devices whose own headphone jack this browser can reach right now. */
export function jacksOf(w: CueWorld): OutputInfo[] {
  return w.outs.filter((d) => jackVia(d, w) !== null);
}

/** Where the headphones go for this setting, on the devices that are here now. */
export function planCue(setting: string, w: CueWorld): CuePlan {
  if (setting === CUE_NONE) return { kind: "none" };
  if (setting && !setting.endsWith(JACK)) return { kind: "device", deviceId: setting };
  const d = setting ? w.outs.find((o) => jackId(o.deviceId) === setting) : jacksOf(w).find((o) => KNOWN.test(o.label));
  const via = d && jackVia(d, w);
  return d && via ? { kind: "jack", via, deviceId: d.deviceId, ownMixer: KNOWN.test(d.label) } : { kind: "none" };
}
