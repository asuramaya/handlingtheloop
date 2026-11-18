// Pioneer / AlphaTheta DDJ-FLX4 profile.
//
// The FLX4 is a class-compliant USB-MIDI device (no driver) so Web MIDI reads it
// directly — BUT it stays half-asleep until it receives a SysEx handshake, which
// must then be repeated as a keep-alive. Numbers below are from the community
// Mixxx mapping (Pioneer-DDJ-FLX4.midi.xml / -script.js), cross-checked with the
// vendor MIDI message list. Deck 1 = MIDI channel 1, Deck 2 = channel 2.
//
//   Note status:  deck A 0x90, deck B 0x91
//   CC status:    deck A 0xB0, deck B 0xB1, mixer-global 0xB6
//   Pad status:   deck A 0x97, deck B 0x99 (unshifted)
//
// Faders/EQ are 14-bit (MSB on the listed CC, LSB on CC + 0x20). Most numbers are
// verified from the Mixxx map; a few (SHIFT note, browse press) are best-effort and
// can be re-mapped via MIDI-Learn if a unit differs.

import type { DeviceProfile, MidiBinding } from "../types";

// Pioneer "keep-alive" / wake handshake — reverse-engineered by the Mixxx project.
// 0x00 0x40 is the AlphaTheta manufacturer id. Sent on connect, then every 200 ms.
const FLX4_HANDSHAKE = [0xf0, 0x00, 0x40, 0x05, 0x00, 0x00, 0x04, 0x05, 0x00, 0x50, 0x02, 0xf7];

const NOTE_A = 0x90;
const NOTE_B = 0x91;
const CC_A = 0xb0;
const CC_B = 0xb1;
const CC_MIX = 0xb6;
const PAD_A = 0x97;
const PAD_B = 0x99;

// Per-deck button (note). press/release decoded from velocity.
function btn(action: string, data: number): MidiBinding[] {
  return [
    { control: { kind: "action", action }, deck: "A", status: NOTE_A, data, type: "note" },
    { control: { kind: "action", action }, deck: "B", status: NOTE_B, data, type: "note" },
  ];
}

// A button's SHIFTED variant — a different note on the same status (Pioneer assigns
// these per-button, no universal offset). Dispatched as the action with shift forced.
function shiftedBtn(action: string, data: number): MidiBinding[] {
  return [
    { control: { kind: "action", action }, deck: "A", status: NOTE_A, data, type: "note", shift: true },
    { control: { kind: "action", action }, deck: "B", status: NOTE_B, data, type: "note", shift: true },
  ];
}

// Per-deck 14-bit knob/fader (CC). `invert` flips direction (Pioneer pitch fader
// reads max at the top = slowest).
function knob(target: "tempo" | "level" | "trim" | "eqHi" | "eqMid" | "eqLow" | "filter", data: number, invert = false): MidiBinding[] {
  return [
    { control: { kind: "fader", target, invert }, deck: "A", status: CC_A, data, type: "cc14" },
    { control: { kind: "fader", target, invert }, deck: "B", status: CC_B, data, type: "cc14" },
  ];
}

// Performance pads. Each UNSHIFTED bank emits its own contiguous block of 8 notes on the pad status
// (deck A 0x97 / deck B 0x99), VERIFIED live on the unit: HOT CUE 0x00, PAD FX1 0x10, BEAT JUMP 0x20,
// SAMPLER 0x30. (The earlier PAD FX1 = 0x40 was wrong — the Mixxx map's numbers didn't match this
// firmware.) Every pad still fires the generic `hotcue${i+1}` handler that routes by the deck's pad
// mode — BUT each block is TAGGED with its `padBank`, so pressing a pad first switches the deck's pad
// mode to that hardware bank (see the button case in useMidiRouting). The hardware bank you're
// physically in becomes the source of truth, which is why switching banks used to leave every pad
// stuck on CUE (the software mode never followed).
// ★ THE SHIFTED PEERS HAVE THEIR OWN BLOCKS (operator, 2026-11-09: "fx2 pads dont work"). This used
// to say the peers share their base bank's block. That was never captured, and the DDJ-400 / FLX4
// family gives each SHIFTED pad mode its own: KEYBOARD 0x40 (our CUE2), PAD FX2 0x50, BEAT LOOP 0x60
// (our ROLL), KEY SHIFT 0x70 (our GLOBAL). Unbound, every FX2 pad press was dropped. Bound with
// their own tags, a press there also switches the deck to that peer. If this unit DID share blocks
// these bindings simply never fire. (Confirm in Debug ▸ MIDI monitor: SHIFT+PAD FX, then a pad.)
const PAD_BANKS: { base: number; bank: "cue" | "fx" | "loop" | "sampler" | "cue2" | "fx2" | "roll" | "global" }[] = [
  { base: 0x00, bank: "cue" },
  { base: 0x10, bank: "fx" },
  { base: 0x20, bank: "loop" },
  { base: 0x30, bank: "sampler" },
  { base: 0x40, bank: "cue2" },
  { base: 0x50, bank: "fx2" },
  { base: 0x60, bank: "roll" },
  { base: 0x70, bank: "global" },
];
function padBanks(): MidiBinding[] {
  const out: MidiBinding[] = [];
  for (const { base, bank } of PAD_BANKS)
    for (let i = 0; i < 8; i++) {
      out.push({ control: { kind: "action", action: `hotcue${i + 1}`, padBank: bank }, deck: "A", status: PAD_A, data: base + i, type: "note" });
      out.push({ control: { kind: "action", action: `hotcue${i + 1}`, padBank: bank }, deck: "B", status: PAD_B, data: base + i, type: "note" });
      // SHIFT + pad: Pioneer's DDJ family sends the shifted pads on the NEXT status (deck A 0x98,
      // deck B 0x9A), same notes. Bound with shift forced ON, so SHIFT+pad reaches the pad's
      // shifted gesture (FX: toggle the latch; CUE: clear) even though no other binding sees it.
      out.push({ control: { kind: "action", action: `hotcue${i + 1}`, padBank: bank }, deck: "A", status: PAD_A + 1, data: base + i, type: "note", shift: true });
      out.push({ control: { kind: "action", action: `hotcue${i + 1}`, padBank: bank }, deck: "B", status: PAD_B + 1, data: base + i, type: "note", shift: true });
    }
  return out;
}

export const DDJ_FLX4: DeviceProfile = {
  id: "ddj-flx4",
  name: "Pioneer DDJ-FLX4",
  match: ["ddj-flx4", "ddj flx4", "flx4"],
  bindings: [
    // Transport
    ...btn("play", 0x0b),
    ...btn("cue", 0x0c),
    ...btn("sync", 0x58),
    // Channel CUE buttons (the orange CUE 1/CUE 2 above the faders) → headphone PFL toggle per
    // deck. Plain mixer buttons (note 0x54 on the deck status), LED reflects the PFL state.
    ...btn("cuePfl", 0x54),
    // Loop
    ...btn("loopIn", 0x10),
    ...btn("loopOut", 0x11),
    ...btn("loopExit", 0x4d), // RELOOP toggle
    // Shifted loop buttons (different notes on the same status, verified via monitor):
    // IN 0x4C → arm loop-in adjust, OUT 0x4E → arm loop-out adjust, EXIT 0x50 → clear loop.
    ...shiftedBtn("loopIn", 0x4c),
    ...shiftedBtn("loopOut", 0x4e),
    ...shiftedBtn("loopExit", 0x50),
    // Shifted transport (monitor: shift+CUE 0x48 → jump to start, shift+PLAY 0x0E → reset).
    ...shiftedBtn("cue", 0x48),
    ...shiftedBtn("play", 0x0e),
    // CUE/LOOP-CALL ◀ ▶ → jogBack/jogFwd, which already JUMP when unshifted and MOVE THE
    // LOOP when shifted (same as ↑/↓ vs shift+↑/↓). The FLX4 sends a different note under
    // shift (0x51→0x60, 0x53→0x61), so we map both with LIVE shift: the unshifted notes
    // fire with shift off (jump), the shifted notes fire while SHIFT is held (move loop).
    ...btn("jogBack", 0x51), // ◀ unshifted → jump back
    ...btn("jogFwd", 0x53), //  ▶ unshifted → jump forward
    // ★ SHIFT + CUE/LOOP CALL ◀ / ▶ = the deck's GRID (operator, 2026-11-10, the keyboard's G):
    // ◀ or ▶ alone steps the jump size (SHIFT+G) down / up, both together toggle grid lock (G).
    // Was "move loop", which plain ◀ ▶ already does while a loop runs. Notes captured live: the
    // shifted ◀ sends 0x3E, ▶ 0x3D. The chord is resolved in useMidiRouting (jumpSize*).
    ...btn("jumpSizeUp", 0x3d),
    ...btn("jumpSizeDown", 0x3e),
    // Key lock (the keyboard's Z) is deliberately UNMAPPED on the FLX4 (operator, 2026-11-10). The
    // single headphone/master CUE button (0x96 0x63, SHIFT: 0x96 0x78, captured live) is unbound and
    // reserved by the operator for something else.
    // Shifted SYNC/MASTER button (note 0x60) → HTL KEY (key-match). KEY ignores shift,
    // so force shift:false or the held SHIFT would suppress it.
    { control: { kind: "action", action: "keyMatch" }, deck: "A", status: NOTE_A, data: 0x60, type: "note", shift: false },
    { control: { kind: "action", action: "keyMatch" }, deck: "B", status: NOTE_B, data: 0x60, type: "note", shift: false },
    // ★ SHIFT + BEAT SYNC on the DDJ-400 family sends 0x5C (Mixxx maps it to tempo-range); the 0x60
    // above was never seen in a capture. Both → KEY until a capture settles which one this unit sends.
    { control: { kind: "action", action: "keyMatch" }, deck: "A", status: NOTE_A, data: 0x5c, type: "note", shift: false },
    { control: { kind: "action", action: "keyMatch" }, deck: "B", status: NOTE_B, data: 0x5c, type: "note", shift: false },
    // Performance-pad MODE buttons → HTL pad banks. The FLX4's four UNSHIFTED bank-select
    // buttons (note status, deck A 0x90 / deck B 0x91) switch which pad mode that DECK shows,
    // positionally 1:1 with our on-screen CUE · FX · LOOP · SMP row. Notes from the Mixxx map:
    //   HOT CUE 0x1B → cue · PAD FX1 0x1E → fx · BEAT JUMP 0x20 → loop · SAMPLER 0x22 → sampler.
    // (loop sits on the unshifted BEAT JUMP, not the shifted BEAT LOOP 0x6D, so all four live
    //  on the buttons you actually press — and the four LEDs the firmware toggles.)
    ...btn("padModeCue", 0x1b),
    ...btn("padModeFx", 0x1e),
    ...btn("padModeLoop", 0x20),
    ...btn("padModeSampler", 0x22),
    // Shifted bank buttons → the peer pad modes. Captured live on the unit with SHIFT held
    // (notes climb by 2: HOT CUE 0x69, PAD FX1 0x6b, BEAT JUMP 0x6d, SAMPLER 0x6f). The App
    // padMode* handlers already route the shift flag to the peer (fx→fx2, loop→roll,
    // sampler→global, cue→cue2 = hot cues 9–16).
    ...shiftedBtn("padModeCue", 0x69),
    ...shiftedBtn("padModeFx", 0x6b),
    ...shiftedBtn("padModeLoop", 0x6d),
    ...shiftedBtn("padModeSampler", 0x6f),
    // SHIFT button (per deck, note 0x3F — verified on hardware via the MIDI monitor).
    // A plain momentary modifier: the FLX4 keeps sending each button's normal note while
    // SHIFT is held, so HTL's own shift logic applies the alt action (shift+cue clears
    // the cue, shift+jog moves the loop, etc.).
    { control: { kind: "shift" }, deck: "A", status: NOTE_A, data: 0x3f, type: "note" },
    { control: { kind: "shift" }, deck: "B", status: NOTE_B, data: 0x3f, type: "note" },
    // Faders / knobs (14-bit). Tempo fader: NOT inverted — push up → faster, matching
    // the on-screen tempo cell + how the FLX4 actually reports its pitch fader here.
    ...knob("tempo", 0x00, false),
    ...knob("level", 0x13),
    ...knob("trim", 0x04), // TRIM/gain knob, deck channel B0/B1 0x04 (LSB 0x24) — verified live
    ...knob("eqHi", 0x07),
    ...knob("eqMid", 0x0b),
    ...knob("eqLow", 0x0f),
    // TRIM (B0/B1 0x04) and the COLOR/filter knob (B6 0x17/0x18) are SEPARATE knobs on distinct
    // CCs — the earlier "filter drags trim" read was a misdiagnosis of the trim knob sweeping 0x04.
    // SMART CFX (filter) knobs — PER DECK on the mixer channel as 14-bit CCs:
    // deck A MSB 0x17, deck B MSB 0x18. Centre = off, right = high-pass, left = low-pass.
    { control: { kind: "fader", target: "filter" }, deck: "A", status: CC_MIX, data: 0x17, type: "cc14" },
    { control: { kind: "fader", target: "filter" }, deck: "B", status: CC_MIX, data: 0x18, type: "cc14" },
    // Crossfader (mixer-global, 14-bit)
    { control: { kind: "fader", target: "crossfader" }, status: CC_MIX, data: 0x1f, type: "cc14" },
    // Left-column knobs (mixer-global, 14-bit — all verified on hardware; the Mixxx map
    // omitted the two LEVEL knobs but this firmware does transmit them):
    //   MIC LEVEL  MSB 0x05 → mic input level   🎧 MIX  MSB 0x0C → CUE↔MST blend
    //   🎧 LEVEL   MSB 0x0D → headphone master level
    { control: { kind: "fader", target: "micLevel" }, status: CC_MIX, data: 0x05, type: "cc14" },
    { control: { kind: "fader", target: "cueMix" }, status: CC_MIX, data: 0x0c, type: "cc14" },
    { control: { kind: "fader", target: "cueLevel" }, status: CC_MIX, data: 0x0d, type: "cc14" },
    // MASTER LEVEL knob (top-right of the mixer) → the master output volume, surfaced on the
    // SMART buttonoid in the I/O strip. 14-bit, MSB 0x08 / LSB 0x28 (captured live on the unit).
    { control: { kind: "fader", target: "master" }, status: CC_MIX, data: 0x08, type: "cc14" },
    // SMART CFX (0x96/0x00) → toggle the HI/MID/LOW knobs between EQ and STEM volume.
    // SMART FADER (0x96/0x01) → arm/disarm OUR Smart Fader (crossfader-driven auto-transition).
    //   SHIFT + SMART FADER (0x96/0x09) → enable/disable the crossfader entirely (the old toggle).
    // (These buttons drive our software versions. The SMART CFX lamp is lit for stem mode, and the
    //  hardware feature that comes with it is neutralised by the echoLamp filter below the bindings;
    //  the SMART FADER hardware feature is still forced OFF — see App's feedback push.)
    { control: { kind: "action", action: "eqStemToggle" }, status: 0x96, data: 0x00, type: "note" },
    { control: { kind: "action", action: "smartFaderToggle" }, status: 0x96, data: 0x01, type: "note" },
    { control: { kind: "action", action: "xfaderToggle" }, status: 0x96, data: 0x09, type: "note", shift: true },
    // BEAT FX section (all verified on hardware). The rack is fixed-membership now (EQ + the
    // permanent pad-FX bank — no add/remove), so the section is a SINGLE-EFFECT unit over the
    // focused deck's chain. The 1·2 switch moves focus. LEVEL/DEPTH (14-bit, MSB 0x02 / LSB 0x22
    // — also mirrored on 0xB5, which we ignore) → selected-FX wet/dry. BEAT ◀▶ select the effect
    // tab (SHIFT → step the focused chain); ON/OFF engage/bypass it (SHIFT → reset); FX SELECT latch the
    // selected effect's throw (SHIFT → clear the latch); SMART CFX resets.
    { control: { kind: "fader", target: "fxWetDry" }, status: 0xb4, data: 0x02, type: "cc14" },
    { control: { kind: "action", action: "fxBypassCur" }, status: 0x94, data: 0x47, type: "note" },
    // The ON/OFF (RELEASE FX) button has a firmware-toggled lamp; in its "lit" internal state it
    // transmits the press on channel 0x95 instead of 0x94 (seen live after the lamp was driven).
    // Bind BOTH channel states so bypass fires no matter which state the firmware is parked in.
    { control: { kind: "action", action: "fxBypassCur" }, status: 0x95, data: 0x47, type: "note" },
    { control: { kind: "action", action: "fxSelectPress" }, status: 0x94, data: 0x63, type: "note" },
    { control: { kind: "action", action: "fxSelPrev" }, status: 0x94, data: 0x4a, type: "note" },
    { control: { kind: "action", action: "fxSelNext" }, status: 0x94, data: 0x4b, type: "note" },
    // SHIFTED layer — the FLX sends its OWN notes when SHIFT is held (verified), so they carry
    // shift:true and hit the shifted branch of the same handlers: clear-latch / reorder / reset.
    { control: { kind: "action", action: "fxSelectPress" }, status: 0x94, data: 0x64, type: "note", shift: true },
    // ★ SHIFT + BEAT ◀▶ STEPS THE FOCUSED CHAIN (operator, 2026-11-06: "repurpose shift + … left
    // right between focused effects to change focused chains"). It reordered the selected effect,
    // which nobody does mid-set; the chain is what aims the FX pads and the whole BEAT FX section.
    { control: { kind: "action", action: "chainPrev" }, status: 0x94, data: 0x66, type: "note", shift: true },
    { control: { kind: "action", action: "chainNext" }, status: 0x94, data: 0x6b, type: "note", shift: true },
    // SHIFT + ON/OFF is the RELEASE FX trigger on real Pioneer gear (confirmed via the DDJ-400
    // — "hold SHIFT and press the Beat FX ON/OFF button"), not a second bypass. Bound on both
    // firmware lamp-channel states, matching the unshifted pair above.
    { control: { kind: "action", action: "releaseBrake" }, status: 0x94, data: 0x43, type: "note", shift: true },
    { control: { kind: "action", action: "releaseBrake" }, status: 0x95, data: 0x43, type: "note", shift: true },
    // 1·2·1&2 channel switch — pos 1 (note 0x94/0x10) → focus deck A, pos 2 (0x95/0x11) → deck B.
    // At 1&2 both notes fire; last wins for now (true "both" is deferred).
    { control: { kind: "focus", deck: "A" }, status: 0x94, data: 0x10, type: "note" },
    { control: { kind: "focus", deck: "B" }, status: 0x95, data: 0x11, type: "note" },
    // Jog wheels — the FLX4 top plate is capacitive and the hardware VINYL button
    // decides scratch-vs-bend by switching which CC the top emits (verified against the
    // Mixxx mapping). Four streams:
    //   TOUCH (top capacitive sensor, note 0x36) — grab; only meaningful in vinyl mode.
    //   TOP TURN, Vinyl ON  → CC 0x22 → SCRATCH (jogTurn scratch:true).
    //   TOP TURN, Vinyl OFF → CC 0x23 → BEND   (jogTurn scratch:false) — was UNMAPPED.
    //   OUTER RING (never touched) → CC 0x21 → BEND (jogBend), always.
    // App latches vinyl-mode from whether 0x22 or 0x23 is arriving and gates the grab
    // (so a touch in non-vinyl mode no longer stops the deck dead).
    { control: { kind: "jogTouch" }, deck: "A", status: NOTE_A, data: 0x36, type: "note" },
    { control: { kind: "jogTouch" }, deck: "B", status: NOTE_B, data: 0x36, type: "note" },
    { control: { kind: "jogTurn", scratch: true }, deck: "A", status: CC_A, data: 0x22, type: "cc" },
    { control: { kind: "jogTurn", scratch: true }, deck: "B", status: CC_B, data: 0x22, type: "cc" },
    { control: { kind: "jogTurn", scratch: false }, deck: "A", status: CC_A, data: 0x23, type: "cc" },
    { control: { kind: "jogTurn", scratch: false }, deck: "B", status: CC_B, data: 0x23, type: "cc" },
    { control: { kind: "jogBend" }, deck: "A", status: CC_A, data: 0x21, type: "cc" },
    { control: { kind: "jogBend" }, deck: "B", status: CC_B, data: 0x21, type: "cc" },
    // SHIFT + top turn → fast search/scan. The FLX4 sends this on its own CC (0x29),
    // already shift-resolved in hardware, so no software shift gate is needed (same as
    // the shifted loop buttons). App routes it to a fast seek through the track.
    { control: { kind: "jogSearch" }, deck: "A", status: CC_A, data: 0x29, type: "cc" },
    { control: { kind: "jogSearch" }, deck: "B", status: CC_B, data: 0x29, type: "cc" },
    // Browse encoder: rotate (relative) + PRESS (the selector) + load buttons
    { control: { kind: "browse" }, status: CC_MIX, data: 0x40, type: "cc" },
    { control: { kind: "selector" }, status: 0x96, data: 0x41, type: "note" },
    { control: { kind: "load" }, deck: "A", status: 0x96, data: 0x46, type: "note" },
    { control: { kind: "load" }, deck: "B", status: 0x96, data: 0x47, type: "note" },
    // SHIFT + LOAD A / B → jump the library to the track on that deck (operator, 2026-11-18). The DDJ
    // family resolves SHIFT in hardware and sends the shifted LOAD on its own note (DDJ-400 / FLX4:
    // 0x58 / 0x59 on the browse status, per the Mixxx maps; unconfirmed on this board, so the engine
    // also reads a plain LOAD with SHIFT held as the same thing). Before these bindings the shifted
    // notes were unbound and dropped: SHIFT + LOAD did nothing.
    { control: { kind: "load" }, deck: "A", status: 0x96, data: 0x58, type: "note", shift: true },
    { control: { kind: "load" }, deck: "B", status: 0x96, data: 0x59, type: "note", shift: true },
    // Performance pads — every unshifted bank → generic position pads (see padBanks).
    ...padBanks(),
  ],
  noteStatus: { A: NOTE_A, B: NOTE_B },
  padStatus: { A: PAD_A, B: PAD_B },
  feedback: {
    play: 0x0b,
    cue: 0x0c,
    sync: 0x58,
    loop: 0x4d,
    loopIn: 0x10, // manual loop IN button lamp (same note as its input)
    loopOut: 0x11, // manual loop OUT button lamp
    cuePfl: 0x54, // channel CUE (headphone PFL) button lamp
    hotcues: [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07],
    // ★ SAMPLER PADS LIGHT LIKE CUES (operator, 2026-11-09: "in sampler mode, let the slots that are
    // filled light up like cue mode"). Each bank's pads are their own notes (PAD_BANKS above).
    padLampBase: { cue: 0x00, fx: 0x10, loop: 0x20, sampler: 0x30 },
    padLampBaseAlt: { cue: 0x40, fx: 0x50, loop: 0x60, sampler: 0x70 },
    // Mode-button LEDs (same notes as the inputs). Lit when our software is in that bank,
    // so changing mode by keyboard / screen / gamepad / session reflects on the board —
    // IF the unit accepts incoming note-on for these (verify with the Debug output prober).
    padModes: { cue: 0x1b, fx: 0x1e, loop: 0x20, sampler: 0x22 },
    // ★ The blink first went to the base addresses only and the lamp stayed solid in CUE2 (operator,
    // 2026-11-08): in a shifted layer the firmware shows the button's SHIFTED lamp, addressed by the
    // note it sends with SHIFT held (HOT CUE 0x69, PAD FX 0x6B, BEAT JUMP 0x6D, SAMPLER 0x6F).
    padModesAlt: { cue: 0x69, fx: 0x6b, loop: 0x6d, sampler: 0x6f },
    // The blink pulses dim ↔ bright, not off ↔ on (operator, 2026-11-08). First guess at the dim
    // level; a board whose lamps are on/off only will show it as on, i.e. no blink at all.
    padModeDim: 0x20,
  },
  // Channel LEVEL METERS: CC 0x02 on each deck's channel (0xB0 / 0xB1), 0–127 lights the column
  // bottom-up — the same message rekordbox / Mixxx drive them with. Fed from the deck's post-fader
  // peak (App: the meter loop), so the board shows what the app is actually playing.
  meter: { status: { A: 0xb0, B: 0xb1 }, data: 0x02 },
  // SMART CFX lamp (0x96/0x00). Lighting it engages Pioneer's hardware Smart CFX, which makes the
  // COLOR knob ALSO send that deck's TRIM CC (and an unbound B4/B5 0x03). Captured 2026-11-06,
  // deck A: 95/95 echoed trim messages landed within 6 ms of a COLOR message (92 within 2 ms,
  // a few arrive just BEFORE it); 0/794 real TRIM messages had a COLOR message within 15 ms.
  // So the echo is separable by timing. Deck B is assumed to mirror deck A (COLOR 0x18, trim B1).
  echoLamp: {
    lamp: [0x96, 0x00],
    source: { A: [[0xb6, 0x17], [0xb6, 0x37]], B: [[0xb6, 0x18], [0xb6, 0x38]] },
    echoes: {
      A: [[0xb0, 0x04], [0xb0, 0x24], [0xb4, 0x03], [0xb4, 0x23]],
      B: [[0xb1, 0x04], [0xb1, 0x24], [0xb5, 0x03], [0xb5, 0x23]],
    },
    windowMs: 12,
  },
  initSysex: FLX4_HANDSHAKE,
  keepAliveMs: 200,
};
