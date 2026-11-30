import type { DeckId } from "@htl/audio";
import type { Intent } from "@htl/room";

// ★ THE SCREEN SHOWS THE HANDS (operator, 2026-11-16: "when i press a button in midi like on an flx it
// lights up the pressed button in the ui, and for those presses to also transmit and show on the
// guests screen as an action triggered by the host … knobs work and transmit but things like arrows
// and cues etc dont show reactivity when pressed"). A knob is drawn from its value, so a turn on the
// controller (or the host's, over the room) moves it on screen for free. A button has no value to
// draw: the on-screen one only went down under a finger (:active), so a CUE hit on the FLX4, an arrow
// key, or the host's hot cue on a guest's screen happened with nothing moving.
//
// Every board button that has a controller or keyboard twin carries `data-hw="<deck>:<action>"` with
// the action name the MIDI profiles and the key bindings use (cue, play, hotcue3, jogBack, …).
// pressLight() holds `[data-hw-down]` on each element carrying that token while the press is down, so the
// button looks pressed exactly as a finger would make it. Done on the DOM, not in React state: a
// press is ~100 ms of feedback, and re-rendering a deck bank twice per pad hit to show it would cost
// more than the press itself.
//
// A press always shows for at least MIN_MS (a 20 ms controller tap would otherwise flash for a frame,
// or not at all), and a down that never gets its up (a dropped room message, a controller that sends
// none) lets go after MAX_MS.

const MIN_MS = 130;
const MAX_MS = 2500;

interface Held {
  at: number;
  max: ReturnType<typeof setTimeout>;
  off?: ReturnType<typeof setTimeout>;
}
const held = new Map<string, Held>();

const els = (token: string): NodeListOf<Element> =>
  typeof document === "undefined" ? ([] as unknown as NodeListOf<Element>) : document.querySelectorAll(`[data-hw~="${CSS.escape(token)}"]`);

function setLit(token: string, on: boolean) {
  // An attribute, not a class: React rewrites className whole when a pad's own state changes (a hot
  // cue becoming set under the very press that set it), which would drop a class mid-press.
  for (const el of els(token)) el.toggleAttribute("data-hw-down", on);
}

/** Light (down) or release (up) the on-screen twin of a hardware / keyboard / remote press. */
export function pressLight(deck: DeckId, action: string, down: boolean, now: number = performance.now()): void {
  const token = `${deck}:${action}`;
  const h = held.get(token);
  if (down) {
    if (h) {
      clearTimeout(h.max);
      if (h.off) clearTimeout(h.off);
    }
    setLit(token, true);
    held.set(token, { at: now, max: setTimeout(() => release(token), MAX_MS) });
    return;
  }
  if (!h) return;
  const left = MIN_MS - (now - h.at);
  if (left <= 0) release(token);
  else h.off = setTimeout(() => release(token), left);
}

function release(token: string) {
  const h = held.get(token);
  if (h) {
    clearTimeout(h.max);
    if (h.off) clearTimeout(h.off);
  }
  held.delete(token);
  setLit(token, false);
}

/** `data-hw` value for a control: `hw(id, "cue")` → "A:cue"; several actions share one button. */
export const hw = (deck: DeckId, ...actions: string[]): string => actions.map((a) => `${deck}:${a}`).join(" ");

/** The `board` intent id a press travels under. Not in the board registry: a press changes nothing
 *  on the deck, so useSessionSync lights it on arrival instead of applying it. */
export const PRESS_BOARD_ID = "press";

/** The room message for a press, so the other screens light the same button. */
export const pressIntent = (deck: DeckId, action: string, down: boolean): Intent => ({ kind: "board", deck, id: PRESS_BOARD_ID, phase: down ? "down" : "up", arg: action });

/** Light a local press and send it to the room. `down` undefined = a control that sends no release
 *  (a CC button): it shows as a tap, held for MIN_MS, rather than waiting out MAX_MS. */
export function showPress(deck: DeckId, action: string, down: boolean | undefined, emit: (i: Intent) => void): void {
  pressLight(deck, action, down !== false);
  emit(pressIntent(deck, action, down !== false));
  if (down === undefined) {
    pressLight(deck, action, false);
    emit(pressIntent(deck, action, false));
  }
}
