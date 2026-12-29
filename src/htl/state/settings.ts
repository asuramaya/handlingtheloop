// User customization, persisted via the @htl Store and applied as CSS variables
// / body classes so the whole UI re-themes without prop drilling.
import { Store, migrateLegacyKey } from "../persistence";
import { byteToHex, hexToRgb } from "../../util/color";
import { getStemModel } from "../stems/models";
import type { KeyBindings } from "./keybinds";
import type { MidiLearnMap, MidiMap } from "../midi/types";
import type { ColorProfile } from "./colorProfiles";
import type { FxBank } from "../audio/fxPresets";
import type { KeyProfile } from "./keyProfiles";
import type { FeelProfile } from "./settingsProfiles";

/** `audioInputId` sentinel: no microphone at all. Distinct from "" (system default device), which
 *  is what every pre-existing install has stored — so this can be the new default without a
 *  migration and without changing what anyone's saved settings mean. */
export const MIC_NONE = "none";

export interface Settings {
  accentA: string; // deck A neon
  accentB: string; // deck B neon
  bgColor: string; // app base background
  textColor: string; // primary text colour
  borderColor: string; // panel / control border lines
  selectorColor: string; // waveform playhead / cursor
  loopColor: string; // waveform loop region + loop markers
  markerColor: string; // waveform beat grid markers
  shiftColor: string; // SHIFT-mode / alt-action highlight ("Accents"); "" = default amber
  slipMoveColor: string; // the waveform layer over a held CENSOR / BRAKE / SPIN; "" = the SHIFT highlight
  stripColor: string; // waveform strip (body); "" = follow the deck accent
  stemDrumsColor: string; // per-stem waveform colours; "" each = built-in default
  stemBassColor: string;
  stemVocalsColor: string;
  stemOtherColor: string;
  freqLowColor: string; // frequency-colour band hues (when freqColors is on); "" each = built-in default
  freqMidColor: string;
  freqHighColor: string;
  glow: boolean; // neon glow on/off
  tempoRange: number; // tempo fader half-range (±%)
  pitchRange: number; // KEY knob half-range (± semitones)
  jumpBeats: number; // beat-jump / loop-move "skip" resolution, in beats
  jogWeight: number; // Settings ▸ Platter "Mass": 0 = featherweight/snappy … 1 = heavy flywheel; drag derives from it (platterDrag)
  jogSensitivity: number; // hardware jog SHIFT-SEARCH speed only (0.25..4); scratching is always 1:1 with the platter
  jogBendStrength: number; // MIDI jog pitch-bend push scale (0.25..2, 1 = default)
  /** Grid lock's quantized jumps (hot cue, CUE, play): "jump" = at once, in phase (rekordbox's
   *  "jump before reaching the next beat"); "wait" = on the next grid-size boundary. */
  quantizeMode: "jump" | "wait";
  /** Grid lock (G) also on CUE and the HOT CUES — their marks snap to the grid, their jumps land in
   *  phase. Off (default, operator 2026-12-01: "it makes it hard to perform while also making the
   *  chops"): a cue is set where you are and a pad fires the instant you hit it; grid lock keeps its
   *  hold on loops, beat jumps and a synced PLAY. */
  gridLockCues: boolean;
  vinylBrakeTime: number; // 0..1 — Pause's motor spin-down; 0 = instant (there is no separate on/off any more)
  vinylStartTime: number; // 0..1 — Play's motor spin-up; 0 = instant
  backSpinLength: number; // 0..1 — spinback length + strength (Short … Long)
  slip: boolean; // Slip mode: a scrub/hold returns to the live (shadow) position on release (off = stay where you scratched)
  wheelSeeks: boolean; // mouse wheel over a waveform: false = zoom (default), true = seek/scrub
  stemModel: string; // stem-separation backend id (see @htl/stems STEM_MODELS); "off" = Single (plain mix, no stems)
  streamSource: string; // playback source id (see @htl/media STREAM_SOURCES) — credential tier + catalog
  keyHints: boolean; // show the per-button keyboard-shortcut letters (desktop only)
  /** Grid corrections by hand, per track (videoId → the edit on its analysed grid; audio/gridShift.ts).
   *  In the synced blob so a correction follows the account; one small record per corrected track. */
  gridEdits: Record<string, { ms: number; halves: number; bar: number; at: number }>;
  keyBindings: KeyBindings; // the LIVE working keymap overlay (id → primary/secondary code); {} = defaults
  keyProfiles: KeyProfile[]; // saved, shareable keyboard profiles (synced to account, same as midiMaps)
  activeKeyProfileId: string | null; // which saved profile keyBindings was loaded from (null = ad-hoc / default)
  feelProfiles: FeelProfile[]; // saved Turntable profiles (settingsProfiles.ts), synced like the others
  activeFeelProfileId: string | null;
  // The Audio "setups" these replaced (2026-12-29). Always empty: migrateSettings moves any it finds, from
  // this browser or from a device still running the older app, into feelProfiles.
  audioProfiles: FeelProfile[];
  activeAudioProfileId: string | null;
  midiEnabled: boolean; // enable USB-MIDI controller support (Web MIDI; desktop Chromium only)
  gamepadEnabled: boolean; // a connected gamepad drives the decks (on by default; off = ignore any pad)
  midiBindings: MidiLearnMap; // the LIVE working overlay layered over the matched profile; {} = profile only
  midiMaps: MidiMap[]; // saved, shareable named maps (synced to account); load one → copies into midiBindings
  activeMidiMapId: string | null; // which saved map midiBindings was loaded from (null = ad-hoc / built-in only)
  colorProfiles: ColorProfile[]; // saved, shareable colour themes (synced to account, same as midiMaps)
  // ★ THE FX PRESET BANKS — the fourth member of the shareable family, and the one that was
  // missing. keyProfiles / midiMaps / colorProfiles all follow you to another machine and can be
  // handed to someone else; a curated preset bank sat in raw localStorage, unsynced, and vanished
  // with the site data. Tolerable while a bank was a handful of snapshots; not once it carries
  // sections, an order, edits and deletions. Keyed by effect kind. The WORKING copy stays in
  // localStorage (fxPresets.ts reads it synchronously, from render and from the hardware browse);
  // this is the synced mirror, written on every bank change and hydrated back on load.
  fxBanks: Record<string, FxBank>;
  activeColorProfileId: string | null; // which saved profile is loaded (null = ad-hoc / built-in)
  stretchEngine: StretchEngine; // time-stretch algorithm: time-domain WSOLA or phase-locked vocoder
  stretchQuality: StretchQuality; // tempo/pitch engine quality preset (grain/FFT size)
  stretchTransient: boolean; // copy/sharpen attacks (WSOLA 1:1 copy / PV phase reset) — see stretchWorklet
  stretchAa: boolean; // WSOLA: anti-aliased windowed-sinc resampling when pitching up
  stretchTThresh: number; // WSOLA transient-detector threshold (flux/EMA ratio); lower = more sensitive
  stemQuality: StemQuality; // demucs-GPU separation quality (shift-TTA + overlap), desktop only
  audioOutputId: string; // chosen audio output device (AudioContext.setSinkId); "" = automatic: a known controller, else the system default (cueJack.ts)
  audioCueOutputId: string; // where the headphones go (audio/cueJack.ts): "" = automatic (a known controller's own jack), CUE_NONE = nowhere, a device id, or a device's jack
  // ★ THE MIC IS A DEVICE YOU PLUG IN, exactly like the cue output above it. MIC_NONE is the
  // default and means there is no microphone — the whole talkover/monitor section of the board is
  // absent, not merely inert. Before this, the mic UI was gated on `engine.canMic`, which is
  // literally "does this browser have getUserMedia" — true on every machine, mic or not, so every
  // DJ carried MIC / DUCK / MON forever whether they owned a microphone or not.
  // "" keeps its old meaning (system default mic), so an install that was already using the mic is
  // untouched: nothing to migrate, and no way to silently take someone's mic away.
  audioInputId: string;
  wirelessOutput: boolean; // force the wireless (Bluetooth/CarPlay) pre-roll buffer to stop skips when the browser under-reports outputLatency (iOS reads 0) — #14
  // Desktop: silently swap in a cached neural set when one exists. (It used to say "over the DSP
  // split" — there has been no DSP split since f2004f2, 2026-07-01; what it swaps over is the
  // PLAIN MIX, or a lesser neural model.)
  autoEnhance: boolean;
  // MOBILE only. NOT a separation switch — a phone never separates (canSeparate() is false for
  // every mobile UA, and useStemPipeline's mobile branch is fetch-and-render only). This asks a
  // loaded deck to DOWNLOAD a stem set someone's desktop already shared; with nothing cached it
  // stays on the plain mix. Off = plain mix always. AUTO forces it on (a stem transition needs
  // both decks). The name is kept for the stored key; the UI calls it "Use shared stems".
  mobileStems: boolean;
  masterHeadroomDb: number; // trim before the master limiter (0 = unity, negative = headroom)
  // ★ A LIMITER PER DECK, BEFORE THE SUM. The master brickwall hears both decks, so one deck's kick
  // asks for reduction that lands on the other — measured 1.88 dB hot, 0.00 at mid mix (489901b3).
  // MEASURED (fxlab --deck-limiter): this is not a free alternative to headroom. It decouples only
  // when each deck's ceiling is low enough that their SUM clears the master's, which costs 6-8 dB per
  // deck. A limiter caps rather than lowers, so a ceiling just under the master's makes things WORSE.
  // OFF by default: it changes the character of the master, which no measurement can adjudicate.
  perDeckLimiter: boolean;
  // ★ HOW HARD SYNC PULLS A DECK BACK ONTO THE BEAT. The phase-lock loop's P-gain, measured rather
  // than chosen: at the shipped 0.06 its own comment says "~8 s time constant", and a 17-second seek
  // leaves the pair 0.242 beats out (~113 ms at 128 bpm) taking ELEVEN SECONDS to decay to 0.018.
  // That is a deliberate gentleness — a rate trim is a pitch shift when keylock is off — and it is
  // also exactly what "it fell out of sync and took ages to come back" describes. Measured on the
  // real engine with real beatgrids (fxlab --sync-drift):
  //     0.06 (gentle)  seek settles 0.025 beats, peak trim 1.47%
  //     0.18 (tight)   seek settles 0.005 beats, peak trim 4.19%   ← 5x tighter, 3x the wobble
  // It does NOT fix the other symptom (a mismatched pair wandering ~0.1 beat during playback); that
  // is a separate, open problem and raising this will not hide it.
  syncPhaseGain: number;
  // ★ HOW MUCH PERSONALITY AUTO IS ALLOWED. The auto-mixer's transitions are a spectrum: the
  // structural work (beatmatch, bass swap, gain staging, mix points) is never optional, but the
  // flourishes on top — an echo throw, a gate stutter, a spinback, an EQ lift as the incoming
  // takes the lead — are taste, and taste has to be the user's. "subtle" does the mix and gets out
  // of the way; "standard" adds the small human touches; "showy" lets it reach for the dramatic
  // gestures whenever they fit. This is deliberately NOT a quality setting — none of these makes
  // the mix better, they make it more present.
  autoPerformance: AutoPerformance;
  /** BEAT-MATCH RANGE, in percent: the widest tempo move (after half/double folding) AUTO and the
   *  Smart Fader will make to beat-match two tracks. Past it they crossfade with both tempos left
   *  alone. 10 = a DJ's pitch fader plus a little. 41 (the top) = any pair: every pair folds to
   *  within √2, so this restores the old "bridge two genres" morph (operator, 2026-11-04). */
  beatlockRangePct: number;
  /** Where AUTO routes a stem during a transition — see AutoFxSettings. The EFFECT itself lives
   *  in the deck's rack, in a chain named AUTO, not here. */
  autoFx: AutoFxSettings;
  /** Has the MIC chain already been offered on this device? Same contract as AutoFxSettings.seeded,
   *  and for the same reason: the chain is offered ONCE — the first time the mic is routed into a
   *  deck's rack — so deleting it is how you decline it, rather than fighting a mixer that keeps
   *  putting it back. The effect itself lives in the deck's rack, in a chain named MIC, not here. */
  micFxSeeded: boolean;
  freqColors: boolean; // collapsed (non-stem) waveform: rekordbox-style low/mid/high frequency colouring
  freqVividness: number; // band-colour saturation: 0 = grey, 1 = as-picked, up to 2 = neon-boosted
  bandLayers: boolean; // band colouring style: true = rekordbox-style LAYERED lobes (needs lane height), false = flat per-column tint
  bandFromDeck: boolean; // derive the three band colours as SHADES of the deck's own accent instead of three independent hues
  stemsFollowDeck: boolean; // stem LANES take shades of the deck's accent too, so a whole deck reads as one colour
  stemsOneLane: boolean; // stems STACKED in one full-height waveform instead of four lanes (operator, 2026-12-11)
  waveformDebrick: boolean; // re-expand local contrast on brick-walled (limited) masters so the waveform shows contour
  markerThickness: number; // px width of the cue/loop/hot-cue + phrase marker bars on the waveform (1–12)
  playheadWidth: number; // px width of the waveform playhead (1–8)
  gridWeight: number; // beat grid weight multiplier (0.5–3): line widths, and opacity above 1
  markerOutline: boolean; // dark edge around markers + playhead so they read over a bright waveform
  overviewMarkerScale: number; // song overview rail markers: tick, letter, label box and tap target (1–2.5)
  lanesMeet: boolean; // deck B's header below its waveform (A's caption above its own) so the two waveforms touch
  uiContrast: number; // UI "ink" depth: 0 = soft/grey panel fills, 1 = inky (deep fills + brighter text)
  inheritRoomColor: boolean; // contextual: while in a shared session, take on the HOST's accent (the room "vibe")
  deckArtAccent: boolean; // theme each deck's accent to the LOADED track's album-art palette (opt-in art feature)
  lyricsAuto: boolean; // fetch lyrics automatically (LRCLIB words, timed against the vocal stem when one exists); pooled + shared
  lyricsModel: "lrclib"; // the lyrics engine: LRCLIB words + vocal-stem times. The only one since 2026-11-19 (YouTube captions removed)
  libraryDock: DockMode; // desktop only: where the Library floats — left/right edge, centered, or a bottom sheet. Mobile always renders full-screen regardless.
  settingsDock: DockMode; // desktop only: where the Settings panel floats. Mobile always renders full-screen regardless.
  peopleDock: DockMode; // desktop only: where the People panel floats. Mobile always renders full-screen regardless.
  sessionDock: DockMode; // desktop only: where the Session panel floats. Mobile always renders full-screen regardless.
  // STACK ORDER — which panel wins when two edge/bottom docks would otherwise overlap (e.g.
  // both set to "left"). Read top-to-bottom: index 0 renders above everything after it. Only
  // meaningful for left/right/bottom; "center" panels ignore this entirely and stack by open
  // order instead (whichever centered modal you opened MOST RECENTLY is on top — the normal
  // modal expectation, and the only sane one for a mode that's always full-viewport anyway).
  panelOrder: PanelKey[];
  panelDim: number; // 0..1 — the backdrop dim behind a "center" placement (and every mobile panel, which is always this same centered treatment). Doesn't affect left/right/bottom: their backdrop is exactly the panel's own footprint, opaque already, nothing behind it left to dim.
}

/** How much flourish the auto-mixer is allowed on top of the structural mix. */
export type AutoPerformance = "subtle" | "standard" | "showy";

/** ★ WHERE AUTO'S TRANSITION EFFECT LIVES, AND WHY IT IS NOT A SETTING.
 *
 *  When AUTO performs a stem transition it puts an effect on the OUTGOING track's chosen stem
 *  alone — so the vocal dissolves into a tail instead of stopping dead while drums and bass carry
 *  on dry. The question was where the user gets to shape that.
 *
 *  The first answer was a recipe in Settings that AUTO stamped a throwaway chain from. It worked,
 *  and it was in the wrong place: every other effect in this app is dialled in the deck's own rack,
 *  so editing this one in a settings tab meant leaving the instrument to adjust the instrument.
 *
 *  So there is no recipe. There is a REAL, PERSISTENT chain in each deck's rack, named AUTO, which
 *  you edit exactly like any other chain — put a reverb in it, or a delay, or three things, and
 *  dial them however you like. While idle it claims NO stems, so it is silent and reads as `deaf`
 *  in the strip. AUTO's entire involvement is to ROUTE the target stem into it for the length of a
 *  transition and release it at settle.
 *
 *  That dissolves the tension that made this hard. AUTO never writes a device param, so there is
 *  nothing to arbitrate and nothing to lock: whatever you have dialled is what plays, and editing
 *  it MID-TRANSITION is perfectly coherent because the chain outlives the transition. The only
 *  transient thing is the stem claim.
 *
 *  What is left here is the little that genuinely is not a rack property. */
export interface AutoFxSettings {
  /** Which stem AUTO routes into the AUTO chain during a transition. */
  stem: "vocals" | "other" | "drums" | "bass";
  /** Has AUTO already offered the chain on this device? It creates one the FIRST time AUTO runs
   *  and never again — so a user who deletes it has deleted it, rather than fighting a mixer that
   *  keeps putting it back. Deleting the AUTO chain IS how you turn the tail off. */
  seeded: boolean;
}

export type PanelKey = "library" | "settings" | "people" | "session";

// Desktop panel placement (Library / Settings / People / Session all share this) — all four
// are floating overlays (none push/resize the board): "left"/"right" pin to that edge
// (resizable width), "center" is a centered modal (Settings' own original look), "bottom"
// is a fixed-height sheet over the deck-controls strip (resizable height) — wider than a
// side dock ever gets, which is why it's the pick for reading Library's wide track table.
export type DockMode = "left" | "right" | "center" | "bottom";

// Time-stretch algorithm. WSOLA = time-domain overlap-add (crisp transients, but
// metallic on dense polyphony — aligns one grain). PV = phase-LOCKED phase vocoder
// (Laroche-Dolson identity locking) — clean on full mixes, the pro fix, more CPU.
export type StretchEngine = "wsola" | "pv";
// The unified time-stretch engine's quality/latency trade-off (see stretchWorklet).
export type StretchQuality = "fast" | "balanced" | "hifi";
export interface StretchConfig {
  frame: number; // WSOLA grain length (samples) — also ≈ added latency
  search: number; // ± cross-correlation search radius (samples)
  stride: number; // correlation stride (1 = finest/most CPU)
}
export const STRETCH_PRESETS: Record<StretchQuality, StretchConfig & { label: string; latencyMs: number; blurb: string }> = {
  fast: { frame: 512, search: 120, stride: 4, label: "Fast", latencyMs: 11, blurb: "Lightest CPU + lowest latency. Slightly softer on large key shifts." },
  balanced: { frame: 1024, search: 200, stride: 2, label: "Balanced", latencyMs: 21, blurb: "Recommended. Crisp transients with low latency — ideal for beatmatching." },
  hifi: { frame: 2048, search: 300, stride: 1, label: "Hi-Fi", latencyMs: 43, blurb: "Cleanest tone on sustained material; more CPU + latency." },
};
export function stretchConfig(q: StretchQuality): StretchConfig {
  const p = STRETCH_PRESETS[q] ?? STRETCH_PRESETS.balanced;
  return { frame: p.frame, search: p.search, stride: p.stride };
}

// Desktop demucs-GPU separation quality. Pure GPU-time-for-quality knobs (no model
// change): `overlap` averages more segment passes per sample (smoother seams);
// `shifts` is demucs' random-shift test-time augmentation — the biggest artifact
// reducer, at ≈shifts× the compute. Mobile never separates, so this is desktop-only.
// `mult` is the rough compute multiplier vs the old single pass (shown in the picker).
export type StemQuality = "fast" | "balanced" | "hifi";
export interface StemConfig {
  shifts: number;
  overlap: number;
}
export const STEM_PRESETS: Record<StemQuality, StemConfig & { label: string; mult: string; blurb: string }> = {
  fast: { shifts: 0, overlap: 0.25, label: "Fast", mult: "1×", blurb: "Single pass at 25% overlap. Fastest separation — the original path." },
  balanced: { shifts: 1, overlap: 0.5, label: "Balanced", mult: "~2.7×", blurb: "Recommended. One shift pass + 50% overlap — cleaner seams and fewer artifacts." },
  hifi: { shifts: 2, overlap: 0.5, label: "Hi-Fi", mult: "~5×", blurb: "Two shift passes + 50% overlap — the cleanest stems this model gives, but slow." },
};
export function stemConfig(q: StemQuality): StemConfig {
  const p = STEM_PRESETS[q] ?? STEM_PRESETS.balanced;
  return { shifts: p.shifts, overlap: p.overlap };
}

// Default frequency-colour band hues (rekordbox-style) — shared by the waveform renderer
// (the "" fallback) and the Settings pickers (the swatch shown for an unset value).
export const FREQ_LOW_DEFAULT = "#2a74ff"; // blue (bass)
export const FREQ_MID_DEFAULT = "#ff9c30"; // amber (mid)
export const FREQ_HIGH_DEFAULT = "#e4f0ff"; // near-white (high)

// One-tap waveform frequency palettes (low/mid/high). The first IS the default trio.
export interface BandPalette {
  name: string;
  low: string;
  mid: string;
  high: string;
}
export const BAND_PALETTES: BandPalette[] = [
  { name: "Rekordbox", low: FREQ_LOW_DEFAULT, mid: FREQ_MID_DEFAULT, high: FREQ_HIGH_DEFAULT },
  { name: "Serato", low: "#1f6feb", mid: "#2ec27e", high: "#ff5d73" },
  { name: "Sunset", low: "#6a2c9c", mid: "#ff6b35", high: "#ffd23f" },
  { name: "Ice", low: "#0066ff", mid: "#00d4ff", high: "#eaffff" },
  { name: "Heat", low: "#3a2bff", mid: "#ff2d6b", high: "#ffe24a" },
  { name: "Vapor", low: "#ff5dd2", mid: "#7b5cff", high: "#9bf6ff" },
  { name: "Mono", low: "#5a5a5a", mid: "#9a9a9a", high: "#ffffff" },
];

export const DEFAULT_BG = "#050507";
export const DEFAULT_TEXT = "#ecedfb";
export const DEFAULT_BORDER = "#1a1a28";
// UI contrast / "ink" depth (0 = soft grey fills, 1 = deepest ink). Declared up here
// so DEFAULT_SETTINGS can reference it (module eval order).
export const DEFAULT_CONTRAST = 0.7;

export const DEFAULT_SETTINGS: Settings = {
  accentA: "#00e5ff",
  accentB: "#ff2d9c",
  bgColor: DEFAULT_BG,
  textColor: DEFAULT_TEXT,
  borderColor: DEFAULT_BORDER,
  selectorColor: "#ffffff",
  loopColor: "#6ee7a8",
  markerColor: "#ffd64a",
  shiftColor: "#ffd250", // SHIFT highlight ("Accents")
  slipMoveColor: "", // follows the SHIFT highlight until set
  stripColor: "", // empty = use the deck's own accent for the waveform
  stemDrumsColor: "", // empty each = the built-in per-stem colour
  stemBassColor: "",
  stemVocalsColor: "",
  stemOtherColor: "",
  freqLowColor: "", // empty each = the built-in band colour (blue / amber / white)
  freqMidColor: "",
  freqHighColor: "",
  glow: true,
  tempoRange: 8,
  pitchRange: 12,
  jumpBeats: 4,
  jogWeight: 0.4,
  jogSensitivity: 1,
  jogBendStrength: 1,
  quantizeMode: "jump",
  gridLockCues: false,
  vinylBrakeTime: 0, // instant, as the old default (motor toggle off) was
  vinylStartTime: 0,
  backSpinLength: 0.5,
  slip: false,
  wheelSeeks: false,
  stemModel: "off", // "Single" (plain mix, no stems) until the user picks a neural engine; DSP split was dropped
  streamSource: "yt-anonymous", // == DEFAULT_SOURCE in @htl/media; hardcoded to keep settings dep-free
  keyHints: true, // per-button key letters on by default (CSS hides them on mobile)
  gridEdits: {},
  keyBindings: {}, // empty → every action uses its default key (see @htl keybinds)
  keyProfiles: [], // no saved keyboard profiles yet
  activeKeyProfileId: null,
  feelProfiles: [], // no saved Turntable profiles yet
  activeFeelProfileId: null,
  audioProfiles: [], // retired: see migrateSettings
  activeAudioProfileId: null,
  midiEnabled: false, // off until the user opts in (Web MIDI shows a permission prompt)
  gamepadEnabled: true, // the Gamepad API needs no permission, and a pad is plugged in on purpose
  midiBindings: {}, // empty → rely on the auto-matched built-in controller profile
  midiMaps: [], // no saved maps yet
  activeMidiMapId: null,
  colorProfiles: [], // no saved colour themes yet
  fxBanks: {}, // every effect bank as shipped
  activeColorProfileId: null,
  stretchEngine: "wsola", // proven default; PV is opt-in until ear-tested across devices
  stretchQuality: "balanced", // crisp + low-latency default
  stretchTransient: true, // preserve attacks by default
  stretchAa: true, // anti-alias pitch-ups by default
  stretchTThresh: 2.2, // matches the worklet's built-in default
  stemQuality: "balanced", // desktop demucs-GPU: 1 shift + 50% overlap by default
  audioOutputId: "", // system default output until the user picks a device
  audioCueOutputId: "", // automatic: a known controller's jack when one is here, else none (CUE stays a plain button)
  audioInputId: MIC_NONE, // no microphone until one is chosen (a stored "" still means system default)
  wirelessOutput: false, // auto-detect by default; the user forces it on for a Bluetooth/CarPlay output that skips
  autoEnhance: true, // desktop auto-upgrades DSP → cached neural; toggle off to stay on the picked model
  masterHeadroomDb: 0, // unity: no change to anyone's output level until it is deliberately set
  perDeckLimiter: false, // nobody's master sounds different until they choose it
  syncPhaseGain: 0.06, // the shipped gentleness — nobody's sync feel changes until they choose it
  mobileStems: false, // phones default to the plain mix (lightest); opt in to on-device stems in Settings ▸ Stems
  autoPerformance: "standard", // the small human touches on, the dramatic gestures kept in reserve
  beatlockRangePct: 10, // beat-match only pairs a pitch fader could match; see analyze.ts BEATLOCK_MAX
  autoFx: { stem: "vocals", seeded: false }, // vocals: the stem that otherwise stops dead
  micFxSeeded: false, // the MIC chain has not been offered yet; the mic lands on the sum until it is
  freqColors: true, // crispy rekordbox-style band colours on by default; off → flat per-deck colour
  freqVividness: 1, // as-picked saturation by default
  bandLayers: true, // layered lobes where there's room; auto-falls back to the flat tint on a short lane
  bandFromDeck: false, // opt-in: the picked Lows/Mids/Highs stay authoritative until you ask for deck shades
  stemsOneLane: false, // opt-in: four lanes stay the default
  stemsFollowDeck: false, // opt-in: the four picked stem colours stay authoritative until you ask for deck shades
  waveformDebrick: false, // OFF by default: raw amplitude shows true contour. On normal-dynamics
  // content the de-brick remap normalises every section to a uniform height band, which reads AS a
  // brick wall — so it's opt-in, for genuinely limited masters that flat-top into a solid block.
  markerThickness: 2, // default marker-bar width (px) — matches the old hard-coded cue/loop bar
  playheadWidth: 2, // the old hard-coded playhead
  gridWeight: 1,
  markerOutline: true, // on: marks over a full-height single-track waveform were hard to see
  overviewMarkerScale: 1,
  lanesMeet: true, // the operator's experiment (2026-11-10): on, so it can be seen; off in Settings ▸ Colours ▸ Markers
  uiContrast: DEFAULT_CONTRAST, // inky-but-readable fills by default (deeper than a flat grey)
  inheritRoomColor: true, // catch the host's vibe in a shared session by default
  deckArtAccent: true, // themes the deck accent to the track's artwork; toggle off for a fixed accent
  lyricsAuto: true, // LRCLIB lyrics, on by default
  // DEFAULT = the lyrics database. It costs nothing — no model, no GPU, no download — and it is
  // simply better than YouTube's captions, so there is no longer any reason for the good path to be
  // opt-in. (A neural vocal stem upgrades these from line-level to word-level; it is not required.)
  lyricsModel: "lrclib",
  // ALL FOUR PANELS DEFAULT TO CENTER (operator, 2026-09-15). These used to inherit the docks
  // each panel happened to ship with — library left, the other three right — which was three
  // different answers preserved for no reason but their own history. Centered is the one placement
  // that does not depend on which panel you opened or how wide the window is, and on a phone the
  // single-slot resolver overrides all four to "sheet" anyway (placementFor), so this changes the
  // DESKTOP default only. Anyone who has already chosen a dock keeps it: the Store merges a saved
  // object over these defaults, so this reaches new installs and untouched settings, never a
  // preference someone set.
  libraryDock: "center",
  settingsDock: "center",
  peopleDock: "center",
  sessionDock: "center",
  // The song is a workspace you play the decks beside, so it starts where it always was: the bottom.
  panelOrder: ["library", "settings", "people", "session"], // Library on top by default — it's the one you drag FROM
  panelDim: 0.55, // matches the old hardcoded rgba(0,0,0,0.55)
};

// Dark base-colour presets for the background picker (varied dark hues).
export const BG_PRESETS = ["#050507", "#0a0a12", "#0d0a16", "#0a1014", "#120a0e", "#0b0f0b", "#101010", "#000000"];
// Light, readable text presets.
export const TEXT_PRESETS = ["#ecedfb", "#ffffff", "#cdd3ff", "#ffe9c2", "#bfffe0", "#ffd0ec", "#d8d8d8", "#9fb0ff"];
// Border / line presets, subtle → neon.
export const BORDER_PRESETS = ["#1a1a28", "#2a2a3d", "#0c0c14", "#39314f", "#2a3d3a", "#4d3a2a", "#00e5ff", "#ff2d9c"];

export const TEMPO_RANGES = [6, 8, 10, 16, 50, 100];

// KEY knob half-ranges (± semitones). 12 = a full octave each way, 24 = two octaves.
export const PITCH_RANGES = [1, 2, 4, 7, 12, 24];

// Beat-jump resolution choices (beats). 4 = one bar.
export const JUMP_RESOLUTIONS = [1, 2, 4, 8, 16];
export function jumpLabel(beats: number): string {
  return beats >= 4 && beats % 4 === 0 ? `${beats / 4} bar${beats > 4 ? "s" : ""}` : `${beats} beat${beats > 1 ? "s" : ""}`;
}

// Per-deck skip / beat-jump ladder, sub-beat → 8 bars (in beats). Driven by the
// jog ◀◀ ▶▶ (and their SHIFT loop-move), selected on the ⌗ button in SHIFT.
export const SKIP_SIZES = [0.0625, 0.125, 0.25, 0.5, 1, 2, 4, 8, 16, 32];
export const DEFAULT_SKIP = 4; // one bar

export function nextSkip(beats: number): number {
  const i = SKIP_SIZES.indexOf(beats);
  return SKIP_SIZES[(i + 1) % SKIP_SIZES.length] ?? DEFAULT_SKIP;
}
// Step the grid/skip size by `delta` rungs along the ladder, clamped (no wrap) —
// used by the deck header's − / + grid buttons.
export function stepSkip(beats: number, delta: number): number {
  const i = SKIP_SIZES.indexOf(beats);
  const base = i < 0 ? SKIP_SIZES.indexOf(DEFAULT_SKIP) : i;
  return SKIP_SIZES[Math.max(0, Math.min(SKIP_SIZES.length - 1, base + delta))];
}
// Full grid label for the header indicator: "1/16" … "2 beats" … "1 bar".
export function gridLabel(beats: number): string {
  if (beats < 1) return `1/${Math.round(1 / beats)}`;
  if (beats < 4) return `${beats} beat${beats > 1 ? "s" : ""}`;
  const bars = beats / 4;
  return `${bars} bar${bars > 1 ? "s" : ""}`;
}
// Compact button label: sub-beat as "1/16", whole beats bare, bars as "1B".
export function skipLabel(beats: number): string {
  if (beats < 1) return `1/${Math.round(1 / beats)}`;
  if (beats < 4) return String(beats);
  return `${beats / 4}B`;
}
// Full tooltip label.
export function skipTitle(beats: number): string {
  if (beats < 1) return `Skip 1/${Math.round(1 / beats)} beat`;
  if (beats < 4) return `Skip ${beats} beat${beats > 1 ? "s" : ""}`;
  const bars = beats / 4;
  return `Skip ${bars} bar${bars > 1 ? "s" : ""}`;
}

export const ACCENT_PRESETS = [
  "#00e5ff", // cyan
  "#ff2d9c", // magenta
  "#5dff9e", // lime
  "#ffe24a", // yellow
  "#b06bff", // purple
  "#ff6b3c", // orange
  "#36c2ff", // sky
  "#ff5d73", // coral
];

const store = new Store<Settings>("settings", DEFAULT_SETTINGS, 1);
migrateLegacyKey("htl.settings", store); // pre-versioned key

/** Stored or synced settings from before Settings ▸ Platter (2026-11-02) carry a motor on/off
 *  toggle and a separate drag. The toggle is now "Start / Brake at 0 = instant", so a stored OFF
 *  must zero both times or everyone who had the motor off would suddenly get one; drag is now
 *  derived from mass. Idempotent: a migrated object passes through unchanged. */
export function migrateSettings<T extends Partial<Settings>>(raw: T): T {
  const s = raw as T & { vinylSpeed?: boolean; jogDrag?: number };
  if (s.vinylSpeed === false) {
    s.vinylBrakeTime = 0;
    s.vinylStartTime = 0;
  }
  delete s.vinylSpeed;
  delete s.jogDrag;
  // ONE lyrics engine. "youtube" (captions) was removed (operator, 2026-11-19: "clear them out and
  // take out youtube lyrics"), and Whisper's "base"/"small"/"turbo" before it. Whatever a stored or
  // synced blob says, it reads as LRCLIB — here, so the settings-sync merge gets it too.
  if ("lyricsModel" in s && (s as { lyricsModel?: unknown }).lyricsModel !== "lrclib") s.lyricsModel = "lrclib";
  // Audio setups → Turntable profiles (operator, 2026-12-29: "your old Audio profiles move to Turntable with
  // nothing lost"): the same id and everything they hold. Moved once: the old list is left empty.
  if (s.audioProfiles?.length) {
    const have = s.feelProfiles ?? [];
    s.feelProfiles = [...have, ...s.audioProfiles.filter((a) => a?.setup && !have.some((f) => f.id === a.id))];
    s.activeFeelProfileId ??= s.activeAudioProfileId ?? null;
    s.audioProfiles = [];
    s.activeAudioProfileId = null;
  }
  return s;
}

export function loadSettings(): Settings {
  const s = migrateSettings(store.get());
  // The onnx rip: demucs is the ONLY separator. A stored "htdemucs-onnx" resolves to
  // "htdemucs" via getStemModel's legacy map — persist the mapped id so the raw string
  // never resurfaces in debug UIs. Anything else that isn't in the registry (umx*,
  // the fp16 experiment, dead ids) reads as Single.
  if (s.quantizeMode !== "jump" && s.quantizeMode !== "wait") s.quantizeMode = "jump";
  if (typeof s.gridLockCues !== "boolean") s.gridLockCues = false;
  s.stemModel = getStemModel(s.stemModel).id; // unknown ids fall back to "off" (Single)
  s.lyricsModel = "lrclib"; // the only engine (see migrateSettings); also covers a missing key
  return s;
}

export function saveSettings(s: Settings) {
  store.set(s);
}

// Shift each channel of a hex colour (used to derive the panel/line shades from
// the chosen background, keeping the subtle blue tint of the default theme).
function shift(hex: string, dr: number, dg: number, db: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `#${byteToHex(r + dr)}${byteToHex(g + dg)}${byteToHex(b + db)}`;
}
// How far the panel/surface fills lift OFF the base, scaled by the contrast knob:
// 0 → 1.55× (soft, washed grey), 1 → 0.3× (inky — fills hug the base for maximum
// separation from the bright text). Lower scale = darker darks.
function panelScale(contrast: number): number {
  const c = Math.max(0, Math.min(1, Number.isFinite(contrast) ? contrast : DEFAULT_CONTRAST));
  return 1.55 - 1.25 * c;
}

// The darkest UI surface (lanes/buttons) derived from the chosen base + contrast.
// Luminance-aware: on a LIGHT theme the fills go darker than the base instead of
// clamping to white. Exported so the waveform canvas can take it as a prop instead
// of reading getComputedStyle (which is one commit stale, since applySettings runs
// in a parent effect after the canvas's effects).
export function surfaceColor(bg: string, contrast: number = DEFAULT_CONTRAST): string {
  const sc = panelScale(contrast);
  const sgn = relLum(bg || DEFAULT_BG) < 0.5 ? 1 : -1;
  return shift(bg || DEFAULT_BG, sgn * 3 * sc, sgn * 3 * sc, sgn * 6 * sc);
}
// Linear blend of two hex colours; t = 0 → a, 1 → b.
function blend(a: string, b: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  return `#${byteToHex(r1 + (r2 - r1) * t)}${byteToHex(g1 + (g2 - g1) * t)}${byteToHex(b1 + (b2 - b1) * t)}`;
}

// WCAG relative-luminance contrast ratio between two hex colours (1 … 21). Used
// to warn when a chosen text / accent / border colour is unreadable on the base.
function relLum(hex: string): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
export function contrastRatio(a: string, b: string): number {
  const l1 = relLum(a);
  const l2 = relLum(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

// Readability check against the current theme. Returns human-readable warnings
// for any colour pair whose contrast is too low to use comfortably.
export function contrastWarnings(s: Settings): string[] {
  const bg = s.bgColor || DEFAULT_BG;
  const w: string[] = [];
  if (contrastRatio(s.textColor, bg) < 4.5) w.push("Text is hard to read on this background.");
  if (contrastRatio(s.borderColor, bg) < 1.12) w.push("Borders are nearly invisible on this background.");
  return w;
}

export function applySettings(s: Settings) {
  const root = document.documentElement;
  root.style.setProperty("--neon-cyan", s.accentA);
  root.style.setProperty("--neon-pink", s.accentB);
  // Re-theme the dark surfaces off the chosen base so the whole UI follows the
  // background colour (the panels otherwise cover the body, hiding plain --bg).
  const bg = s.bgColor || DEFAULT_BG;
  root.style.setProperty("--bg", bg);
  // Panel/surface fills follow the contrast knob (inkier = deeper). Luminance-aware
  // so the lift direction flips for light themes (panels go darker, not clamp-white).
  const c = Math.max(0, Math.min(1, Number.isFinite(s.uiContrast) ? s.uiContrast : DEFAULT_CONTRAST));
  const sc = panelScale(c);
  const dark = relLum(bg) < 0.5;
  const sgn = dark ? 1 : -1;
  const lift = (r: number, g: number, b: number) => shift(bg, sgn * r * sc, sgn * g * sc, sgn * b * sc);
  root.style.setProperty("--surface", surfaceColor(bg, c)); // darkest UI surfaces (buttons, lanes)
  root.style.setProperty("--panel", lift(6, 6, 10));
  root.style.setProperty("--panel-2", lift(11, 11, 18));
  // Text + border are user-controlled; contrast nudges the text toward the theme's
  // extreme (whiter on dark, blacker on light) for "brighter whites", and muted is
  // that result faded halfway toward the bg.
  const text = blend(s.textColor || DEFAULT_TEXT, dark ? "#ffffff" : "#000000", 0.3 * c);
  root.style.setProperty("--text", text);
  root.style.setProperty("--muted", blend(text, bg, 0.55));
  root.style.setProperty("--line", s.borderColor || DEFAULT_BORDER);
  // Waveform viewport colours (read by the canvas). Strip is optional — left
  // unset it falls back to each deck's accent so the two waveforms stay distinct.
  root.style.setProperty("--wv-selector", s.selectorColor || "#ffffff");
  root.style.setProperty("--wv-loop", s.loopColor || "#6ee7a8");
  root.style.setProperty("--wv-marker", s.markerColor || "#ffd64a");
  root.style.setProperty("--shift", s.shiftColor || "#ffd250"); // SHIFT / alt-action highlight
  // The slip-move layer on the waveform (CENSOR / BRAKE / SPIN): its own colour, else SHIFT's.
  root.style.setProperty("--slip-move", s.slipMoveColor || s.shiftColor || "#ffd250");
  if (s.stripColor) root.style.setProperty("--wv-strip", s.stripColor);
  else root.style.removeProperty("--wv-strip");
  document.body.classList.toggle("no-glow", !s.glow);
  document.body.classList.toggle("show-keys", s.keyHints);
  // Backdrop dim behind a "center"-placed panel (and every mobile panel — always this same
  // centered treatment). Left/right/bottom docks don't read this: their backdrop is exactly
  // the panel's own opaque footprint, nothing left behind it to dim.
  const dim = Math.max(0, Math.min(1, Number.isFinite(s.panelDim) ? s.panelDim : 0.55));
  root.style.setProperty("--panel-dim", String(dim));
}
