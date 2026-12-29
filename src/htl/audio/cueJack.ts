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

//
// THE MAIN MIX GOES TO ITS SPEAKER OUTPUTS (operator, 2026-12-29: "it has to work like other dj software, the
// flx main output is the rcas and the headphone plug is just cue, if it is any other way it would have to be
// a setting"). As in rekordbox: with a known controller plugged in, Automatic plays the main mix there.
// Another output chosen by hand plays AS WELL AS the RCAs (rekordbox's PC MASTER OUT), and the board's MIX
// knob, which takes MST from 1-2, works either way.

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
  // mainToo: the main output is another device, so this stream carries the main mix on 1-2 as well.
  | { kind: "jack"; via: "native" | "stream"; deviceId: string; ownMixer: boolean; mainToo: boolean };

/** What the board and Settings need to know: where they go, and the jacks that could be chosen. */
export interface CueRoute {
  /** The main output in force, "" = the system default. */
  mainId: string;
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

/** The device the main mix plays on: the one chosen by hand, else a known controller, else "" (the system's).
 *  One chosen but unplugged counts as not chosen until it is back (Chrome accepts its id, and is silent).
 *  Before the audio permission every id reads blank, and the choice is taken as it is. */
export function planMain(setting: string, outs: readonly OutputInfo[]): string {
  const real = outs.filter((d) => !isAlias(d.deviceId));
  if (setting && (isAlias(setting) || !real.length || real.some((d) => d.deviceId === setting))) return setting;
  return real.find((d) => KNOWN.test(d.label))?.deviceId ?? "";
}

// ★ OPEN THE SOUND ON ITS OUTPUT, DON'T MOVE IT THERE. Switching a running context to another output now and
// then crashes the whole tab: Chrome 150 on Linux, measured 2026-12-29 on a heavily loaded machine at 3 in 47
// to 12 in 23 switches with the full app, to any device. So the output in force is remembered in this browser,
// and the next page load starts on it (AudioEngine's constructor); the ids are this browser's own.
const LAST = "htl:mainOutput";
export function lastMain(): string {
  try {
    return localStorage.getItem(LAST) ?? "";
  } catch {
    return "";
  }
}
export function rememberMain(id: string): void {
  try {
    if (id) localStorage.setItem(LAST, id);
    else localStorage.removeItem(LAST);
  } catch {
    /* storage refused: the next load starts on the system's output and moves */
  }
}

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
  const same = setting !== "" && setting === w.mainId; // the main output itself: only its jack, never the room
  if (setting && !same && !setting.endsWith(JACK)) return { kind: "device", deviceId: setting };
  const d = setting ? w.outs.find((o) => jackId(o.deviceId) === setting || (same && o.deviceId === setting)) : jacksOf(w).find((o) => KNOWN.test(o.label));
  const via = d && jackVia(d, w);
  if (!d || !via) return { kind: "none" };
  const ownMixer = KNOWN.test(d.label);
  // Only when the main output is certainly another device: twice on the same one would be an echo.
  const mainToo = via === "stream" && ownMixer && !isAlias(w.mainId) && w.mainId !== d.deviceId;
  return { kind: "jack", via, deviceId: d.deviceId, ownMixer, mainToo };
}
