import type { Deck, DeckId } from "@htl";
import type { Intent } from "@htl/room/protocol";
import { hotCueResultIntent } from "@htl/room/loopWire";
import { playOverCue } from "./cueButton";

// The user's play / CUE / hot cue, QUANTIZED when the deck's grid lock is on (Deck.quantized,
// quantize.ts). One definition shared by every surface that has these buttons (keyboard, the board,
// the on-screen deck), so a start lands in step whichever one you used. The intent is emitted when
// the action actually happens, not when the button was pressed.
//
// ★ AND IT CARRIES WHERE IT HAPPENED (operator, 2026-11-11: session sync audit). A quantized start
// seeks to its landing beat and then plays; the bare `play` it used to emit made every receiver start
// from ITS OWN needle. Play/pause carry the landed position, a hot-cue jump the landed position plus
// the slot's contents (loopWire.hotCueResultIntent).

type Emit = (i: Intent) => void;

/** The transport intent for the deck's state right now, with where its head is. */
export function transportNow(deck: Deck, id: DeckId): Intent {
  return { kind: "transport", deck: id, action: deck.playing ? "play" : "pause", position: deck.position() };
}

/** Play / pause. A start waits for its moment; pressing again while it waits calls it off. */
export function quantizedTogglePlay(deck: Deck, id: DeckId, emit: Emit, after?: () => void): void {
  // PLAY while CUE is held: carry on playing instead of toggling the preview off (cueButton.ts).
  if (playOverCue(deck, id, emit)) {
    after?.();
    return;
  }
  if (deck.quantizePending) {
    deck.cancelQuantized();
    after?.();
    return;
  }
  if (deck.playing) {
    deck.togglePlay();
    emit(transportNow(deck, id));
    after?.();
    return;
  }
  deck.quantized(deck.position(), (pos) => {
    if (Math.abs(pos - deck.position()) > 1e-4) deck.seek(pos);
    deck.togglePlay();
    emit(transportNow(deck, id));
    after?.();
  });
}

/** Start a paused deck from where it sits (a pad launch), in step. */
export function quantizedPlay(deck: Deck, id: DeckId, emit: Emit, after?: () => void): void {
  deck.quantized(deck.position(), (pos) => {
    if (Math.abs(pos - deck.position()) > 1e-4) deck.seek(pos);
    deck.play();
    emit({ kind: "transport", deck: id, action: "play", position: deck.position() });
    after?.();
  });
}

/** CUE while playing: back to the cue point, in step. */
export function quantizedJumpToCue(deck: Deck, id: DeckId, emit: Emit, after?: () => void): void {
  deck.quantized(
    deck.cuePoint,
    (pos) => {
      deck.seek(pos);
      emit({ kind: "transport", deck: id, action: "seek", position: deck.position() });
      after?.();
    },
    { cue: true },
  );
}

/** A hot cue press. Jumping to a SET cue while playing is quantized; setting a cue, a saved loop,
 *  or a paused deck (which only moves the needle) act at once. */
export function quantizedHotCue(deck: Deck, id: DeckId, slot: number, emit: Emit, after?: () => void): void {
  const t = deck.hotCues[slot];
  if (deck.playing && t != null && !deck.hotLoops[slot]) {
    deck.quantized(
      t,
      (pos) => {
        deck.leaveLoopFor(pos); // a hot cue outside a running loop leaves it (LoopEngine.leaveLoopFor)
        deck.seek(pos);
        emit(hotCueResultIntent(id, slot, "press", deck, deck.position()));
        after?.();
      },
      { cue: true }, // grid lock holds a hot cue only when Settings says so (gridLockCues)
    );
    return;
  }
  // A press on a SET slot (cue or saved loop) moves the head; one on an EMPTY slot only stores.
  const moves = deck.hotCues[slot] != null || deck.hotLoops[slot] != null;
  deck.hotCue(slot);
  emit(hotCueResultIntent(id, slot, "press", deck, moves ? deck.position() : undefined));
  // ★ A HOT CUE PLAYS FROM ITS MARK, PAUSED OR NOT (operator, 2026-11-15: "i cant spam them the way
  // i can spam the regular cue and play button"). Paused, a press only moved the needle, silently;
  // hearing it took a 220 ms hold on screen and was impossible on the controller. On rekordbox and a
  // CDJ a hot cue starts playback from its point the instant it is pressed, so every tap restarts
  // from the mark. A saved loop's recall already plays on; an EMPTY slot only stores.
  if (moves && !deck.playing && deck.hotCues[slot] != null) {
    deck.play();
    emit({ kind: "transport", deck: id, action: "play", position: deck.position() });
  }
  after?.();
}
