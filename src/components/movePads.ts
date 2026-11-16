import type { MoveKind } from "@htl/audio";
import type { StemName } from "@htl/stems";
import type { FxPadDef } from "./fxPads";

// ★ FX2 IS THE MOVES BANK (operator, 2026-11-06: "transition tools are cool, maybe some of the
// effects and tools that are unmapped or do not have a clear space to be at could live in fx2 …
// lets try the first draft"). FX2 used to be the same eight effects as FX, aimed at the master
// chain, so with no stem chains it was an exact duplicate ("they feel the same"). FX stays the
// chain's effects; FX2 is eight DECK MOVES:
//   FREEZE · SPIN · BRAKE · CUT (plain = slip, SHIFT = commit) / the four stems (2026-11-15)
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

//   FREEZE · SPIN  · BRAKE · CUT
//   DRUMS  · BASS  · VOCAL · INST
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
  stem("DRUMS", "drums"),
  stem("BASS", "bass"),
  stem("VOCAL", "vocals"),
  stem("INST", "other"),
];
