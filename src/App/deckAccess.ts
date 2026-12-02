import type { Deck } from "../htl/audio/Deck";
import type { DeckId } from "../htl/room/protocol";

// ★ THE GUARD LIVES IN THE ACCESSOR, NOT AT THE CALL SITE (operator, 2026-11-14, asked to choose
// between a smarter scan and this: "whatever is more robust"; the shape is ruling 199f51bc).
//
// For two days the rule "an input that changes a deck must first ask whether this device may drive
// that deck" was enforced by scanning App.tsx for loops, and it was widened seven times; each turn
// found a form the last one could not see (a for-of, a loop over the deck objects, two bare
// statements with no loop at all). A scan can only police a shape. This makes the defect a thing you
// cannot write: an input path gets its deck from `drive(id)`, which is null when this device may not
// drive that deck, so there is no deck in hand to change. The scan that remains is the narrow one
// that has held up: the input modules do not reach around the accessor (deckAccess.test.ts).
//
// THREE KINDS OF DECK ACCESS, and they must stay three names (Metron's refinement in 199f51bc: if
// two of them ever become one function with a flag, the choice is back to being invisible):
//  • drive(id)  ORIGINATING a change from this device's input (keys, controller, lock screen). Gated.
//  • local(id)  this device's own feel: jog physics, vinyl speed, slip, releasing a grab its own hand
//               holds. Never gated: gating it would make a listener's own hardware feel broken, and
//               none of it is shared with the room.
//  • the engine's raw deck(id), for APPLYING what the room decided (deckApply, the session appliers).
//               Never gated: an applier that asked would stop a follower following. It is safe only
//               because the server refuses an intent its sender may not drive (server/intentGate).

export interface DeckAccess {
  /** The deck, if this device may drive it right now; null if not. */
  drive(id: DeckId): Deck | null;
  /** This device's own feel of the deck. Never gated, never shared. */
  local(id: DeckId): LocalDeck;
}

/** What `local` hands out: only the methods that set how THIS device's surface feels, plus ending a
 *  grab its own hand started. Nothing that moves the music. */
export type LocalDeck = Pick<
  Deck,
  | "setJogPhysics"
  | "setBendStrength"
  | "setBendMax"
  | "setVinylSpeed"
  | "setBackSpinLength"
  | "setSlip"
  | "quantizeMode"
  | "gridLockCues"
  | "grabbing"
  | "jogReturnsToPlay"
  | "jogVelocity"
  | "rate"
  | "scrubEnd"
>;

export function deckAccess(engine: { deck(id: DeckId): Deck }, canDrive: (id: DeckId) => boolean): DeckAccess {
  return {
    drive: (id) => (canDrive(id) ? engine.deck(id) : null),
    local: (id) => engine.deck(id),
  };
}
