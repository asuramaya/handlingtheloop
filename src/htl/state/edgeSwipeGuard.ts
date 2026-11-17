// ★ THE PHONE'S EDGE SWIPE IS NOT A BACK BUTTON HERE (operator, 2026-11-17: "the swipe to go back
// interaction on iphone and mobile reverts the page and interferes with drags at the edge of the screen
// like the high pass filter").
//
// Two separate harms, two guards:
//
//  1. THE GESTURE STEALS THE DRAG. iOS Safari starts its back-swipe from a touch that begins within a
//     finger of the screen's left or right edge, and no CSS turns that off (overscroll-behavior only
//     stops Chrome's overscroll navigation). What does stop it is cancelling that touchstart. Doing so
//     for every edge touch would also kill taps (no click follows a cancelled touchstart) and scrolls,
//     so it is cancelled only when the touch lands on a DRAG SURFACE: an element (or an ancestor)
//     with `touch-action: none`, which is exactly how every fader, knob, value cell, EQ handle and
//     waveform in this app declares "my pointer events are mine". Those run on pointer events, which
//     still arrive; only the browser's own reading of the touch is refused.
//
//  2. A SWIPE THAT GETS THROUGH LEAVES THE APP. Going back off the board unloads it: decks, cues and the
//     session are gone. On a touch device the board keeps one history entry of its own above where it
//     came in; a back gesture that lands below it (on the entry the board arrived on) is put back,
//     so the gesture does nothing instead of navigating away. In-app history (a /@handle profile and
//     back) is untouched: those entries are above the sentinel.

/** Within this many CSS px of the left or right edge, a touch can start the system back swipe. */
export const EDGE_PX = 28;

export function inEdge(x: number, width: number, edge = EDGE_PX): boolean {
  return x <= edge || x >= width - edge;
}

/** True when `el` or an ancestor is a drag surface (touch-action: none). */
export function onDragSurface(el: Element | null, touchActionOf: (e: Element) => string): boolean {
  for (let n: Element | null = el; n && n !== n.ownerDocument?.documentElement; n = n.parentElement) {
    if (touchActionOf(n) === "none") return true;
  }
  return false;
}

const SENTINEL = "htlBoard";

/** Install both guards; returns the uninstall. Touch devices only: a desktop's back button stays a back
 *  button, and a desktop has no edge swipe. */
export function installEdgeSwipeGuard(win: Window = window): () => void {
  if (!win.matchMedia("(pointer: coarse)").matches) return () => {};
  const doc = win.document;
  const touchActionOf = (e: Element) => win.getComputedStyle(e).touchAction;

  const onTouchStart = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) return;
    const t = ev.touches[0];
    if (!inEdge(t.clientX, win.innerWidth)) return;
    if (onDragSurface(ev.target instanceof Element ? ev.target : null, touchActionOf)) ev.preventDefault();
  };
  doc.addEventListener("touchstart", onTouchStart, { capture: true, passive: false });

  const isSentinel = (s: unknown) => !!s && typeof s === "object" && (s as Record<string, unknown>)[SENTINEL] === true;
  const arm = () => win.history.pushState({ ...(win.history.state ?? {}), [SENTINEL]: true }, "", win.location.href);
  if (!isSentinel(win.history.state)) arm();
  const onPop = (ev: PopStateEvent) => {
    // Popped below the board's own entry, still on the board's path: re-arm instead of leaving.
    if (!isSentinel(ev.state) && win.location.pathname === "/") arm();
  };
  win.addEventListener("popstate", onPop);

  return () => {
    doc.removeEventListener("touchstart", onTouchStart, { capture: true } as EventListenerOptions);
    win.removeEventListener("popstate", onPop);
  };
}
