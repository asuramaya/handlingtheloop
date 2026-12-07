import type { Beatgrid } from "@htl/analysis/analyze";
import { sectionCuePlan } from "@htl/analysis/sectionCues";
import { hotCueResultIntent } from "@htl/room/loopWire";
import type { Intent } from "@htl/room/protocol";
import type { DeckId } from "@htl/audio";

interface CueDeck {
  hotCues: (number | null)[];
  hotLoops: ({ start: number; end: number; beats?: number; active?: boolean } | null)[];
  slotIsSet(i: number): boolean;
  applyHotCue(i: number, cue: number | null, loop: null): void;
}

/** SECTION CUES: each section start on an EMPTY pad of `slots` (never over the DJ's own), each sent to
 *  the room as a cue SAVE carrying its result — exactly what a hand-set cue sends, so every board
 *  holds the same pads. Returns how many were placed. */
export function cueSectionsOnPads(deck: CueDeck, grid: Beatgrid | null | undefined, id: DeckId, slots: number[], emit: (i: Intent) => void): number {
  const plan = sectionCuePlan(grid, deck.hotCues, slots, (i) => deck.slotIsSet(i));
  for (const { slot, t } of plan) {
    deck.applyHotCue(slot, t, null);
    emit(hotCueResultIntent(id, slot, "save", deck as Parameters<typeof hotCueResultIntent>[3]));
  }
  return plan.length;
}
