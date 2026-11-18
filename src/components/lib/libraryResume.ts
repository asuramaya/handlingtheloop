// THE LIBRARY COMES BACK WHERE YOU LEFT IT (operator, 2026-11-18, on board-only navigation: "does not
// resume where i left, position and side need work").
//
// The rules LibraryPanel and TrackTable follow when the library is closed and opened again, by the
// FLX4's select button or on screen, pulled out as plain functions so they are tested without a DOM
// (the suite runs in node). Three things are "where you left it":
//   SIDE      the browse cursor on the track list or on the sources (the hamburger), and on a narrow
//             library whether the sources drawer is over the list;
//   ROW       the cursor's track, by identity (trackKey), not by index, with a fallback to the
//             nearest row when that track is gone;
//   SCROLL    the list's scroll offset, restored exactly, with the cursor row kept on screen.

/** What one press of the select button does: on a closed library it only opens it (on whichever
 *  side was left); on an open one it flips tracks <-> sources. */
export function selectorPress(s: { open: boolean; sourceNav: boolean }): { open: true; sourceNav: boolean; did: "opened" | "flipped" } {
  return s.open ? { open: true, sourceNav: !s.sourceNav, did: "flipped" } : { open: true, sourceNav: s.sourceNav, did: "opened" };
}

/** A hold starts with a press, so the hold undoes exactly what that press did and then closes —
 *  unless the press is what opened it, in which case the library stays open. */
export function selectorHold(sourceNav: boolean, did: "opened" | "flipped" | null): { sourceNav: boolean; close: boolean } {
  if (did === "opened") return { sourceNav, close: false };
  return { sourceNav: did === "flipped" ? !sourceNav : sourceNav, close: true };
}

/** The sources drawer after the cursor changes side. Entering source mode always shows the
 *  sources; leaving it closes the drawer only where the drawer covers the list (a narrow library).
 *  `width` is the library's LAST MEASURED width: the hold that undoes a flip also closes the panel,
 *  so by the time this runs the element is gone, and "no element" must not read as "wide" (it did:
 *  a phone reopened on the tracks with the drawer still over them). */
export function drawerAfterSide(sourceNav: boolean, navOpen: boolean, width: number | null): boolean {
  if (sourceNav) return true;
  return width != null && width < NARROW_LIBRARY_PX ? false : navOpen;
}
export const NARROW_LIBRARY_PX = 640;

/** Where the cursor goes when a list (re)mounts or changes under it. The saved TRACK wins wherever
 *  it now sits (a re-sort, a moved queue row, a track removed above it); a track that is gone falls
 *  back to the row now at its old index (the one that followed it), clamped to the list. No saved
 *  cursor, or an empty list, is no cursor (-1). */
export function resolveCursor(keys: readonly string[], savedKey: string | null | undefined, savedIdx: number | null | undefined): number {
  if (keys.length === 0) return -1;
  if (savedKey) {
    const i = keys.indexOf(savedKey);
    if (i >= 0) return i;
  }
  if (savedIdx == null || savedIdx < 0) return savedKey ? 0 : -1;
  return Math.min(keys.length - 1, savedIdx);
}

/** The scroll offset that keeps row `idx` on screen, starting from `scrollTop` (the restored one).
 *  Unchanged when the row is already fully visible, so a restored view is the one you left; moved
 *  just enough (plus one row of breathing room) when it is not. `top` is the space pinned over the
 *  rows (column headings and any pinned head), `rowsTop` the offset of row 0 inside the scroller's
 *  content, `viewH` the scroller's height. */
export function scrollToShow(idx: number, scrollTop: number, o: { rowH: number; rowsTop: number; top: number; viewH: number }): number {
  if (idx < 0) return scrollTop;
  const rowTop = o.rowsTop + idx * o.rowH - scrollTop; // in the scroller's viewport
  const rowBot = rowTop + o.rowH;
  // ★ A PIXEL OF SLACK. Stepping down one row at a time leaves the cursor row EXACTLY on the bottom
  // edge every other step (one step scrolls with a row to spare, the next lands on the edge), so a
  // list closed there reopens with the row at the edge. Re-measured on the reopen, rounding (a
  // fractional row height, the open animation's scale divided back out) put it 0.3px past the edge
  // and the list jumped a row (measured on the production build: closed at 632, reopened at 666).
  if (rowTop < o.top - EDGE_SLACK_PX) return Math.max(0, scrollTop - (o.top - rowTop + o.rowH));
  if (rowBot > o.viewH + EDGE_SLACK_PX) return scrollTop + (rowBot - o.viewH + o.rowH);
  return scrollTop;
}
const EDGE_SLACK_PX = 1;

/** SHIFT + LOAD A/B: which source to show the deck's track in (operator, 2026-11-18: "make shift +
 *  load a/b take you to the song on deck, jump to it basically"). The list you are in, if it holds
 *  the track (no jump between sources when none is needed); else your Collection; else the first
 *  playlist that holds it, in sidebar order; else Community, the shared pool that every cached load
 *  ends up in. null: no source holds it (a one-off from Search that was never added): the library
 *  opens where it was and the cursor stays put. The app does not record where a track was loaded
 *  FROM, so "where it came from" is approximated by this order. */
export type RevealSource = "current" | "collection" | { playlistId: string } | "community" | null;
export function pickRevealSource(o: { inCurrent: boolean; inCollection: boolean; playlistsWith: readonly string[]; inCommunity: boolean }): RevealSource {
  if (o.inCurrent) return "current";
  if (o.inCollection) return "collection";
  if (o.playlistsWith.length) return { playlistId: o.playlistsWith[0] };
  if (o.inCommunity) return "community";
  return null;
}

// The side survives a reload AND a new visit, like the open tab (htl:libView) and the sidebar
// (htl:libNav) beside it: localStorage. It was sessionStorage, which a closed and reopened tab, a new
// window or a browser restart all start empty, so "reload the page" reopened on the tracks for the
// operator (2026-11-18: "Reload the page: does it reopen on the side you left it? — no"). Every
// touch is wrapped: storage can be absent or throw.
const SIDE_KEY = "htl:libSide";
export function loadSide(): boolean {
  try {
    return localStorage.getItem(SIDE_KEY) === "sources";
  } catch {
    return false;
  }
}
export function saveSide(sourceNav: boolean): void {
  try {
    localStorage.setItem(SIDE_KEY, sourceNav ? "sources" : "tracks");
  } catch {
    /* private mode / blocked storage: the in-memory side still holds for this page */
  }
}
