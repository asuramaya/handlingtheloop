import type { MoveKind } from "@htl/audio";
import type { StemName } from "@htl/stems";
import type { FxPadDef } from "./fxPads";

// ★ FX2 IS THE MOVES BANK (operator, 2026-11-06: "transition tools are cool, maybe some of the
// effects and tools that are unmapped or do not have a clear space to be at could live in fx2 …
// lets try the first draft"). FX2 used to be the same eight effects as FX, aimed at the master
// chain, so with no stem chains it was an exact duplicate ("they feel the same"). FX stays the
// chain's effects; FX2 was eight DECK MOVES. The stems took pads 5-8 (2026-11-15) and key / tempo took
// 1-4 (2026-12-24); the moves below are what old recordings still play.
// Same gesture as every FX pad (fxPads): a plain press is live while held, SHIFT+press latches.
// SPIN, CENSOR and BRAKE are SLIP overlays: the track keeps going underneath and the release lands
// on it. CUT just silences it.

// Every move but CUT runs on the deck's move stack (Deck.moveDown / moveUp): last pressed wins,
// releasing falls back to a move still held, releasing the last lands on the beat.
const move = (label: string, k: MoveKind, hint: string, extra: Partial<FxPadDef> = {}): FxPadDef => ({
  label,
  hold: true,
  on: (d) => d.moveDown(k),
  off: (d) => d.moveUp(k),
  active: (d) => d.moveHeld(k),
  hint,
  ...extra,
});

// THE FX2 RULE (operator, 2026-11-07: "i want to standardize the feeling of all 8 fx2"):
//   plain = SLIP   — the move plays while held, the track runs on underneath, release lands on the beat
//   SHIFT = COMMIT — the same move, but it really moves the track: release carries on from wherever
//                    the move left the audio
// So every pad's SHIFT layer is its own move, committed (CUT's is a real pause). SHIFT no longer
// latches anywhere on this bank.
const both = (label: string, k: MoveKind, hint: string): FxPadDef =>
  move(label, k, hint, { shift: { on: (d) => d.moveDown(k, true), off: (d) => d.moveUp(k), active: (d) => d.moveHeld(k) } });

// ★ THE BOTTOM ROW IS THE STEMS (operator, 2026-11-15: "on fx2 lets try removing censor, move spin
// to its position. remove drag push rub and use 5 6 7 8 for stem on off controls"). Pads 5-8 switch
// a stem in or out, in the order the lanes stack on the waveform (drums, bass, vocals, other); SHIFT
// solos it (again to un-solo), as on the keyboard's stem keys. Lit = that stem is playing. A stem pad
// is a one-shot toggle, not a held move, so nothing of it lands on the beat.
const stem = (label: string, name: StemName): FxPadDef => ({
  label,
  hold: false,
  toggle: true,
  on: (d) => {
    if (d.stemControlsReady) d.toggleStem(name);
  },
  active: (d) => d.stemControlsReady && d.stemActive(name),
  shift: {
    on: (d) => {
      if (d.stemControlsReady) d.soloStem(name);
    },
  },
  hint: `${label}: tap to switch this stem in or out · SHIFT = solo it (again to bring the rest back)`,
});

// ★ THE TOP ROW IS KEY AND TEMPO (operator, 2026-12-24: "remove fx2 1-4 and replace with more essential
// buttons and functions … key/tempo sync (z), f tempo range d key range"). Pad 4 is match gain
// (same day). They press the same board buttons the keyboard does, so each sends its own intent.
const board = (label: string, action: string, hint: string, extra: Partial<FxPadDef> = {}): FxPadDef => ({
  label,
  hold: false,
  toggle: true,
  action,
  on: () => {},
  hint,
  ...extra,
});

const STEM_ROW = [stem("DRUMS", "drums"), stem("BASS", "bass"), stem("VOCAL", "vocals"), stem("INST", "other")];

//   LOCK   · BPM ± · KEY ±  · GAIN
//   DRUMS  · BASS    · VOCAL  · INST
export const FX2_PADS: FxPadDef[] = [
  board("LOCK", "keylock", "Key lock: the key holds while the tempo moves · off = the key rides the tempo", { active: (d) => d.keylock }),
  board("BPM ±", "tempoRange", "Next tempo range"),
  board("KEY ±", "pitchRange", "Next key range"),
  board("GAIN", "matchGain", "Match gain: sets this deck's TRIM so it is as loud as the other deck"),
  ...STEM_ROW,
];

// ★ WHAT "@moves:N" MEANS ON THE WIRE, FOR GOOD. Recorded sets hold FX2 presses by pad number, from when
// pads 1-4 were FREEZE · SPIN · BRAKE · CUT. They keep playing back as those moves; no board sends them.
export const MOVE_PADS: (FxPadDef | null)[] = [
  both("FREEZE", "freeze", "Holds this instant as a drone, then lands on the beat · SHIFT = time stops: carries on from the frozen instant"),
  both("SPIN", "spin", "Backspin, then land on the beat · SHIFT = a real backspin: plays on from where it spun back to"),
  both("BRAKE", "brake", "Power down, then land on the beat · SHIFT = a real power-down: spins back up from where it stopped"),
  {
    label: "CUT",
    hold: true,
    on: (d) => d.setCut(true),
    off: (d) => d.setCut(false),
    active: (d) => d.cutting,
    shift: { on: (d) => d.cutPause(true), off: (d) => d.cutPause(false), active: (d) => d.cutPaused },
    hint: "Silent while held, the track runs on · SHIFT = a pause: time stops and picks up where it left off",
  },
  ...STEM_ROW,
];
