// USB-MIDI controller support (Web MIDI API). The engine decodes raw MIDI bytes
// from a hardware DJ controller into a small, normalized control vocabulary —
// then App routes those events into the SAME action handlers + deck setters the
// keyboard and on-screen buttons already use (no parallel control system).
//
// A DeviceProfile maps a controller's raw (status, data) bytes to these controls.
// Built-in profiles (e.g. DDJ-FLX4) ship known-good maps; a generic MIDI-LEARN
// fallback lets any board be mapped by hand. Numbers for the built-ins come from
// the community Mixxx mappings + the vendor MIDI message-list PDFs.

export type DeckId = "A" | "B";

// The continuous (knob/fader) destinations. Each maps to a Deck/Engine setter in
// App's dispatcher, which scales the 0..1 value to that control's real range.
export type FaderTarget =
  | "tempo" // pitch/tempo fader → setTempo (±range %)
  | "level" // channel volume fader → setLevel (0..1)
  | "trim" // gain/trim knob → setTrim (0..2, centre = unity)
  | "eqHi" // EQ high → setEqHigh (−/+ dB)
  | "eqMid"
  | "eqLow"
  | "filter" // colour/filter knob → setFilter (−1..+1, centre = off)
  | "filterHp" // independent high-pass amount → setHpAmount (0..1)
  | "filterLp" // independent low-pass amount → setLpAmount (0..1)
  | "crossfader" // → engine.setCrossfade (−1..+1)
  | "fxWetDry" // selected FX device's wet/dry "mix" on the focused deck (BEAT FX LEVEL/DEPTH knob)
  | "cueMix" // headphone CUE↔MST blend → engine.setCueMix (0..1)
  | "cueLevel" // headphone master level → engine.setCueLevel (0..1)
  | "micLevel" // mic input level → engine.setMicLevel (0..1)
  | "master" // master output volume → engine.setMasterVolume (0..1, unity = 1)
  | "pitch" // musical key shift → setPitch (±12 semitones)
  | "stemDrums" // per-stem level → setStemGain (0..1.5)
  | "stemBass"
  | "stemVocals"
  | "stemOther";

// What a single physical control does. `action` reuses the keyboard action ids
// from @htl keybinds (KEY_ACTIONS) so buttons share the exact same behaviour.
// A hardware performance-pad bank. The controller emits a distinct note block per BASE bank, so the
// block tells us which pad mode the player is physically in — HTL switches its deck pad mode to match
// before routing the pad (see the button case in useMidiRouting). Peers (roll/fx2/global) share their
// base's block, so they're reached by the SHIFT byte, not a distinct bank.
export type PadBank = "cue" | "fx" | "loop" | "sampler" | "cue2" | "fx2" | "roll" | "global"; // base banks, then their SHIFTED peers

export type ControlSpec =
  | { kind: "action"; action: string; padBank?: PadBank } // button → HANDLERS[action]; padBank tags a performance pad with the hardware bank it came from
  | { kind: "beatjump"; beats: number } // pad → deck.beatJump(beats)
  | { kind: "fader"; target: FaderTarget; invert?: boolean; relative?: boolean; pickup?: boolean } // knob/fader. relative = delta-track an endless encoder; pickup = absolute encoder with soft-takeover (no jump until the knob sweeps through the current value — see App)
  | { kind: "jogTurn"; scratch?: boolean } // platter rotation (relative, centred on 64). scratch:true = the dedicated SCRATCH stream (vinyl mode, FLX4 CC 0x22); scratch:false/omit = the top-plate BEND stream (non-vinyl, FLX4 CC 0x23) or a generic single-CC wheel
  | { kind: "jogBend" } // outer-ring / un-gripped rotation (relative) — momentary tempo bend
  | { kind: "jogSearch" } // SHIFT + platter rotation (relative) — fast seek/scan through the track
  | { kind: "jogTouch" } // platter top-sensor touch (note)
  | { kind: "shift" } // the SHIFT modifier button (momentary or a latching hardware toggle)
  | { kind: "encoderAction"; forward: string; backward: string } // relative encoder → fire an action per detent (step-jog like the arrow keys)
  | { kind: "focus"; deck: DeckId } // switch which deck the controller drives (pad-style boards)
  | { kind: "browse" } // browse encoder rotation (relative) — scroll the library/playlist
  | { kind: "zoom" } // encoder rotation (relative) → zoom the focused deck's waveform
  | { kind: "load" } // load-to-deck button
  | { kind: "selector" }; // browse-encoder PRESS — open/close the library + enter/exit

// One raw→control binding. `type` picks the decode: a 7-bit note, a 7-bit CC, or
// a 14-bit CC pair (MSB on `data`, LSB on `data + 0x20`).
export interface MidiBinding {
  control: ControlSpec;
  deck?: DeckId; // which deck it drives (undefined = global, e.g. crossfader/browse)
  status: number; // MIDI status byte incl. channel (0x90 = note ch1, 0xB0 = CC ch1, …)
  data: number; // note number or CC number (the MSB CC for cc14)
  type: "note" | "cc" | "cc14";
  // Dispatch the action with THIS explicit shift value, overriding the live SHIFT
  // button. true = a shifted-variant note that should run the alt action (e.g. FLX4
  // Loop-In 0x10 → 0x4C under shift); false = a button that should ignore a held SHIFT
  // (e.g. CUE/LOOP-CALL always jumps, never moves the loop). Omit = use live SHIFT.
  shift?: boolean;
}

// Output (LED / lamp) addresses, by normalized control id, so app state can light
// the controller. Velocity 0x7F = on, 0x00 = off. Hot-cue pads are an array.
export interface MidiFeedbackMap {
  play?: number; // data byte (status taken per-deck from `noteStatus`)
  cue?: number;
  sync?: number;
  loop?: number; // loop-active lamp (e.g. the FLX4 reloop button)
  loopIn?: number; // manual loop-IN button lamp (lit when in-point set / armed for adjust)
  loopOut?: number; // manual loop-OUT button lamp
  cuePfl?: number; // channel CUE (headphone PFL) button lamp
  hotcues?: number[]; // pad data bytes for hot cues 1..8 (lit on the `padStatus`)
  /** Per pad BANK, the offset added to `hotcues` — a board whose pads send a different note in each
   *  mode (FLX4: HOT CUE 0x00, PAD FX 0x10, BEAT JUMP 0x20, SAMPLER 0x30) shows that bank's lamps
   *  only on that bank's notes. Absent = every bank lights the hot-cue notes. */
  padLampBase?: Partial<Record<"cue" | "loop" | "sampler" | "fx", number>>;
  /** The same, for the bank's SHIFTED peer (fb.padModeAlt) when the firmware gives it its own notes. */
  padLampBaseAlt?: Partial<Record<"cue" | "loop" | "sampler" | "fx", number>>;
  // Pad-bank MODE buttons (FLX4: HOT CUE / PAD FX1 / BEAT JUMP / SAMPLER). One note per
  // mode, lit on `noteStatus`; the active mode lights, the rest clear. Lets the board
  // reflect a mode change made anywhere (keyboard / on-screen / gamepad / session sync).
  padModes?: Partial<Record<"cue" | "loop" | "sampler" | "fx", number>>;
  /** The same buttons' SHIFTED lamp addresses (Pioneer: the note the button sends with SHIFT held).
   *  While a shifted layer is live the firmware may be showing THIS lamp, so the blink drives both. */
  padModesAlt?: Partial<Record<"cue" | "loop" | "sampler" | "fx", number>>;
  /** The blink's LOW value: a dim glow rather than dark (operator: "standby dim lit to bright lit
   *  not fully off"). Only meaningful on a board whose lamps take a brightness; 0 = off. */
  padModeDim?: number;
}

export interface DeviceProfile {
  id: string;
  name: string; // display name
  // Substrings matched (case-insensitive) against the MIDI port name to auto-select.
  match: string[];
  bindings: MidiBinding[];
  // Per-deck status bytes for OUTPUT (LED) messages.
  noteStatus?: Record<DeckId, number>; // button LEDs (e.g. {A:0x90, B:0x91})
  padStatus?: Record<DeckId, number>; // hot-cue pad LEDs (e.g. {A:0x97, B:0x99})
  /** The channel LEVEL METER (VU) LEDs: a CC per deck, value 0–127 = how much of the column is lit.
   *  Output-only: no button, no firmware toggle state to desync. */
  meter?: { status: Record<DeckId, number>; data: number };
  /** A host-lit "smart" lamp whose hardware feature ECHOES one knob onto another knob's CCs
   *  (FLX4 SMART CFX: lit, the COLOR knob also sends TRIM). While lit, a message on an `echoes`
   *  address that lands within `windowMs` of a message on that deck's `source` addresses is the
   *  echo, not a real turn, and is dropped. `[status, data]` pairs. */
  echoLamp?: {
    lamp: [number, number];
    source: Record<DeckId, [number, number][]>;
    echoes: Record<DeckId, [number, number][]>;
    windowMs: number;
  };
  feedback?: MidiFeedbackMap;
  // SysEx sent once on connect AND repeated on `keepAliveMs` to keep some Pioneer
  // gear awake / streaming (the "rekordbox handshake"). Needs sysex permission.
  initSysex?: number[];
  keepAliveMs?: number;
}

// A decoded, normalized event handed to the app dispatcher.
export type MidiEvent =
  | { type: "button"; action: string; deck?: DeckId; pressed: boolean; shift: boolean; velocity?: number; padBank?: PadBank; shiftFixed?: boolean } // deck omitted = focused deck; velocity 0..127 for note pads (drives soft-preview vs hard-play); padBank = the hardware pad bank (switch the deck's pad mode to match)
  | { type: "shift"; deck?: DeckId; down: boolean } // the SHIFT button → drives HTL's shift mode (deck omitted = focused)
  | { type: "focus"; deck: DeckId } // a focus button → make this deck the one the controller drives
  | { type: "beatjump"; deck: DeckId; beats: number; shift: boolean }
  | { type: "fader"; target: FaderTarget; deck?: DeckId; value: number; pickup?: boolean; shift?: boolean } // value 0..1 (invert applied). pickup = apply soft-takeover in App. shift = that deck's SHIFT is held
  | { type: "knob"; target: FaderTarget; deck?: DeckId; delta: number } // relative encoder nudge (signed fraction of full range)
  | { type: "jogTouch"; deck: DeckId; down: boolean }
  | { type: "jogTurn"; deck: DeckId; delta: number; scratch: boolean; ts?: number } // delta = signed ticks; ts = the tick's ARRIVAL time (MIDIMessageEvent.timeStamp, performance.now() clock)
  | { type: "jogBend"; deck: DeckId; delta: number; ts?: number } // outer-ring nudge → pitch-bend / paused search; ts as jogTurn's
  | { type: "jogSearch"; deck: DeckId; delta: number } // SHIFT + jog → fast seek through the track
  | { type: "browse"; delta: number }
  | { type: "zoom"; deck?: DeckId; delta: number } // encoder → zoom the focused deck's waveform
  | { type: "load"; deck: DeckId; shift?: boolean } // shift: SHIFT + LOAD = jump the library to that deck's track
  | { type: "selector" } // browse-encoder press
  | { type: "selectorHold" } // browse-encoder HELD (~0.5 s): close the library
  | { type: "library" }; // toggle the library dock open/closed (gamepad Guide → crate-dig mode)

// Per-deck button state used to drive LED feedback.
export interface DeckFeedback {
  play: boolean;
  cue: boolean;
  sync: boolean;
  loop: boolean;
  loopIn: boolean; // manual loop in-point set / in-edge armed for adjust
  loopOut: boolean; // manual loop out-point set / out-edge armed for adjust
  cuePfl: boolean; // channel headphone PFL active (deck.cueLevel > 0)
  hotcues: boolean[]; // length 8: the LIVE bank's pads that can be pressed and do something (lit steady)
  padBlink?: boolean[]; // length 8: the pads whose thing is sounding / engaged right now (blink)
  padMode: "cue" | "loop" | "sampler" | "fx"; // active pad bank → lights the matching mode button
  padModeAlt?: boolean; // the bank's SHIFTED peer is live (CUE2 / FX2 / ROLL / GLOBAL) → that button BLINKS
}

// Live connection status for the settings UI.
export type MidiStatus =
  | { state: "unsupported" } // no navigator.requestMIDIAccess (Safari/iOS, insecure ctx)
  | { state: "idle" } // supported, not yet requested
  | { state: "denied"; reason?: string } // permission refused (reason = error name/message)
  | { state: "connected"; device: string | null; profile: string | null };

// A learned binding stored in settings: raw address + what it drives. Layered over
// (or instead of) a built-in profile for generic / custom controllers.
export interface LearnedBinding {
  status: number;
  data: number;
  type: "note" | "cc" | "cc14";
  control: ControlSpec;
  deck?: DeckId;
}
export type MidiLearnMap = Record<string, LearnedBinding>; // keyed by a stable control id (see learnId)

// A named, saveable, shareable mapping. Built atop an optional built-in profile
// (`basedOn`) with per-control overrides/additions in `bindings`. Stored in settings
// (so it syncs to the account) and exportable as JSON to share for custom controllers.
export interface MidiMap {
  id: string;
  name: string;
  device: string | null; // the controller port name this targets (for auto-suggest)
  basedOn: string | null; // built-in profile id it layers over (null = from scratch)
  bindings: MidiLearnMap; // the learned overrides/additions
  updatedAt: number;
}
