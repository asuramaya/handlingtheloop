import type { Deck, DeckId } from "@htl";
import type { Intent } from "@htl/room/protocol";

// THE CUE BUTTON, as rekordbox and the FLX4 define it (operator, 2026-11-15: "the ability to use the
// cue to trigger the mark over and over during pause and not have to begin the song, so the mechanics
// of that are wrong, research and fix it"). From the rekordbox 7.2.18 manual p.160, the DDJ-FLX4
// manual p.19 and the CDJ-3000 manual pp.51-52:
//   • PLAYING  → back to the cue point and PAUSE ("Back Cue"). It used to jump and keep playing.
//   • PAUSED somewhere else → set the cue point here (snapped by grid lock), replacing the old one.
//   • PAUSED at the cue point → play from it while HELD; release returns to it and pauses ("Cue
//     Point Sampler"). Starts on the press. So repeated taps each play a burst from the mark (cue
//     drumming), which is the thing that could not be done: a paused tap here always just re-SET the
//     cue, and playing only began after a hold delay, on the on-screen button only. The keyboard and
//     the FLX4 had no hold at all (a controller's CUE release was dropped).
//   • PLAY while CUE is held keeps playing after the release (CDJ habit; not in the manuals).
//   • SHIFT + CUE → back to the start of the track (FLX4 p.19).
// One handler for every surface (the on-screen button, the keyboard, the controller), down and up.

type Emit = (i: Intent) => void;

/** How close the playhead must be to the cue point to count as AT it (seconds). */
export const AT_CUE = 0.005;

export function cueDown(deck: Deck, id: DeckId, emit: Emit, shift = false): void {
  if (deck.previewing) return; // a repeat while held
  if (shift) {
    deck.seek(0);
    emit({ kind: "transport", deck: id, action: "seek", position: 0 });
    return;
  }
  if (deck.playing) {
    // Back Cue: jump to the mark and stop there.
    deck.cancelQuantized();
    deck.pause();
    deck.leaveLoopFor(deck.cuePoint); // a mark outside a running loop leaves it
    deck.seek(deck.cuePoint);
    emit({ kind: "transport", deck: id, action: "pause", position: deck.position() });
    return;
  }
  if (Math.abs(deck.position() - deck.cuePoint) > AT_CUE) {
    deck.setCue(); // snaps to the grid under grid lock
    emit({ kind: "cue", deck: id, position: deck.cuePoint });
    // A set that snapped onto the playhead's own beat leaves the head where it was; put it ON the
    // mark so the next press is a preview from exactly there.
    if (Math.abs(deck.position() - deck.cuePoint) > AT_CUE) {
      deck.seek(deck.cuePoint);
      emit({ kind: "transport", deck: id, action: "seek", position: deck.cuePoint });
    }
    return;
  }
  // At the mark: play from it for as long as the button is held.
  deck.leaveLoopFor(deck.cuePoint);
  deck.previewHold(deck.cuePoint);
  emit({ kind: "board", deck: id, id: "preview", phase: "down", arg: deck.cuePoint });
}

export function cueUp(deck: Deck, id: DeckId, emit: Emit): void {
  if (!deck.previewing) return; // nothing held, or PLAY took it over
  deck.previewRelease(false); // paused before the press: back to the mark, paused
  emit({ kind: "board", deck: id, id: "preview", phase: "up", arg: 0 });
}

/** PLAY while CUE is held: the track carries on from where the preview has got to. True when it did. */
export function playOverCue(deck: Deck, id: DeckId, emit: Emit): boolean {
  if (!deck.previewing) return false;
  deck.previewCommit();
  emit({ kind: "transport", deck: id, action: "play", position: deck.position() });
  return true;
}
