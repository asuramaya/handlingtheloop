import { forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Ticker } from "./lib/Ticker";
import { createPortal } from "react-dom";
import { ToolbarHostContext } from "./lib/toolbarHost";
import { RowsStepper } from "./lib/RowsStepper";
import { canonicalVideoId, trackKey, type TrackMeta } from "@htl/library";
import { groupVersions } from "../htl/library/songIdentity";
import { analysisState, cacheState } from "@htl/media";
import { displayTrack, fmtTime } from "../util/format";
import { CachePips, useCacheStatus } from "./CachePips";
import { useAnalysisStatus } from "./useAnalysisStatus";
import { TrackContextMenu } from "./lib/TrackContextMenu";
import { useColumnLayout } from "./lib/useColumnLayout";
import { startTouchDrag, moveTouchDrag, endTouchDrag, cancelTouchDrag, type TouchDragPayload } from "../htl/state/touchDrag";
import { resolveCursor, scrollToShow } from "./lib/libraryResume";
import { loadTableState, saveTableState } from "./lib/trackTableState";
import { activeCount, passes, type TrackFilter } from "./lib/trackFilter";
import { TrackFilterPanel } from "./lib/TrackFilterPanel";
import { useDeckPlaying } from "./lib/deckPlaying";
import { MetaChip } from "./MetaChip";
import { useBrowseCue } from "../htl/state/browseCue";
import {
  TRACK_DND_MIME,
  ROW_INDEX_MIME,
  VIRT_THRESHOLD,
  ROW_OVERSCAN,
  ROW_H_EST,
  compareBy,
  type SortKey,
  type MenuState,
} from "./lib/trackTable";

// Re-export so existing importers (LibraryPanel, Explorer, MixQueuePanel) keep `from "./TrackTable"`.
export { TRACK_DND_MIME } from "./lib/trackTable";

interface TrackTableProps {
  tracks: TrackMeta[];
  onLoad: (deckId: "A" | "B", track: TrackMeta) => void;
  onQueue?: (track: TrackMeta) => void; // ＋ Add to the auto-mix queue
  onQueueNext?: (track: TrackMeta) => void; // ↑ Play next
  /** Receives the TRACK, not an id. Deliberately: a bare string here has to be either a videoId
   *  or a trackKey, both are `string`, and the type checker cannot tell them apart — so a caller
   *  wired to the wrong id space compiles silently and fails at runtime. Handing over the object
   *  lets each consumer take the identity IT needs (playlist membership wants trackKey; the queue's
   *  remove intent wants videoId, because that id crosses the wire to other devices). */
  onRemove?: (track: TrackMeta) => void;
  removeTitle?: string;
  emptyHint: string;
  loadedIds?: Set<string>;
  playlists?: { id: string; name: string }[];
  onAddToPlaylist?: (playlistId: string, track: TrackMeta) => void;
  onCreatePlaylistWith?: (tracks: TrackMeta[]) => void;
  onAddToCollection?: (track: TrackMeta) => void; // shown in the menu for non-collection views
  inCollection?: (videoId: string) => boolean;
  // --- The shared surface's contextual extras (Library / Search / Queue all use this) ---
  // Search context: the toolbar field becomes a SUBMIT search box (Enter / button fires
  // onSubmitSearch) instead of a live filter, and rows are shown as provided (the parent
  // already searched). Library/Queue leave these unset → the field filters in place.
  onSubmitSearch?: (q: string) => void;
  searching?: boolean;
  searchPlaceholder?: string;
  /** ★ A FILTER THAT FINDS NOTHING OFFERS THE REAL SEARCH (operator, 2026-11-10: a first-time user
   *  typed into Collection's filter, got nothing, and never learned that Search is elsewhere). */
  onSearchEverywhere?: (query: string) => void;
  /** Fold duplicate uploads without offering the "+N uploads" toggle (Community, operator 2026-11-11). */
  hideVersionsChip?: boolean;
  /** A button under the empty hint (an empty list's way forward, e.g. "Search for tracks"). */
  emptyAction?: { label: string; onClick: () => void };
  initialQuery?: string;
  extraCol?: { header: string; render: (t: TrackMeta, i: number) => ReactNode }; // one trailing column (Queue: transition badge)
  topSlot?: ReactNode; // above the table (Queue now-playing + seed; search states)
  footer?: ReactNode; // below the table (Queue Mix/Skip/Hold)
  onReorder?: (from: number, to: number) => void; // enables intra-list drag-reorder (Queue)
  deckLoaded?: { A: string | null; B: string | null }; // videoIds on each deck → an A/B chip on that row
  deckColors?: { A: string; B: string }; // deck accent colours for the A/B chips
  cacheFilter?: boolean;
  /** Persist this table's find-controls (filter, sort, cache/stem narrowing, scroll position)
   *  under this key, and restore them on mount. Omit for a table whose state is owned elsewhere —
   *  the Explorer's search results, whose query belongs to whoever ran the search. */
  stateKey?: string; // show Cached / Stemmed toggle chips that narrow the view by pool state
  /** ONE ROW PER RECORDING (operator, 2026-11-10: "Headlock — Imogen Heap" three times, a Topic,
   *  an official and a lyric upload). Uploads of the same recording (library/songIdentity) show as
   *  their best version — uncensored, then the album audio — with a "+N" mark; the others stay
   *  reachable from either row menu ("Other versions") and from the "All uploads" chip. DISPLAY
   *  ONLY: the list handed in is never changed, so nothing in a collection or playlist is lost. The
   *  version on a deck is always the one shown, so its deck highlight still lands. Ignored on a
   *  reorderable list (the Queue), whose drag indices must address every row. */
  collapseVersions?: boolean;
}

// Imperative surface a hardware controller drives: a browse encoder moves a row cursor,
// and the deck LOAD buttons load whatever the cursor sits on. The parent (LibraryPanel)
// hands this ref to whichever table is the active view so the FLX4 wheel + LOAD A/B work.
export interface TrackTableHandle {
  moveCursor: (delta: number) => void; // step the highlight (encoder detents); opens nothing
  loadCursor: (deck: "A" | "B") => void; // load the cursor row onto a deck
  hasRows: () => boolean;
  /** Scroll the cursor row on screen if it is not (no-op without a cursor): the library calls it
   *  when the sources drawer closes off the list, which changes the list's geometry under it. */
  revealCursor: () => void;
  /** SHIFT + LOAD: put the cursor on this video (scrolled into view) if this list holds it, and
   *  say whether it does. */
  revealTrack: (videoId: string) => boolean;
}

// rekordbox-style track list with desktop-grade interaction: click selects,
// ⌘/Ctrl-click toggles, Shift-click range-selects; right-click or long-press
// opens a context menu; rows drag onto sidebar playlists. Double-click loads to A.
// Headers sort (click to toggle asc/desc); column borders drag to resize; the −/＋
// stepper scales row size.
/** The same video, whatever form its id was stored in (bare id, URL). */
function sameVideo(a: string, b: string): boolean {
  if (!a || !b) return false;
  return (canonicalVideoId(a) || a) === (canonicalVideoId(b) || b);
}

/** Screen pixels per layout pixel for `el` (1 unless an ancestor is transformed, as the library
 *  panel is during its open animation). getBoundingClientRect is in screen pixels; scrollTop,
 *  offsetHeight and the spacer heights are in layout pixels. */
function rectScale(el: HTMLElement | null): number {
  if (!el || !el.offsetHeight) return 1;
  const k = el.getBoundingClientRect().height / el.offsetHeight;
  return k > 0.2 && k < 5 ? k : 1;
}

export const TrackTable = forwardRef<TrackTableHandle, TrackTableProps>(function TrackTable({
  tracks,
  onLoad,
  onQueue,
  onQueueNext,
  onRemove,
  removeTitle,
  emptyHint,
  loadedIds,
  playlists,
  onAddToPlaylist,
  onCreatePlaylistWith,
  onAddToCollection,
  inCollection,
  onSubmitSearch,
  searching,
  searchPlaceholder,
  onSearchEverywhere,
  emptyAction,
  hideVersionsChip,
  initialQuery,
  extraCol,
  topSlot,
  footer,
  onReorder,
  deckLoaded,
  deckColors,
  cacheFilter,
  stateKey,
  collapseVersions,
}: TrackTableProps, ref) {
  const searchMode = !!onSubmitSearch; // toolbar field submits a YouTube search instead of filtering
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);
  // ★ RESTORED, because closing the library UNMOUNTS it. The panel renders as `{open && (…)}`, so
  // every one of these died the moment you loaded a track — which is precisely when the panel
  // closes, i.e. the work of finding a track was discarded at the moment you were about to do it
  // again. Read once, on mount: `stateKey` changing means a different list, and a different list
  // gets its own remount via React's key, not a mutation of this one.
  const saved = useMemo(() => loadTableState(stateKey), [stateKey]);
  const deckPlaying = useDeckPlaying(!!(deckLoaded?.A || deckLoaded?.B));
  // ★ THE CURSOR COMES BACK WITH THE LIST (operator, 2026-11-06: "when navigating in and out of the
  // lists make it remember the position of the selector so i dont have to scroll all the way down to
  // the last position"). Held by track identity; saved with the rest of the table's state.
  const cursorKeyRef = useRef<string | null>(saved.cursorKey ?? null);
  // ----- Hardware browse cursor (FLX4 wheel + LOAD A/B) -----
  // A highlighted row the browse encoder steps through and the LOAD buttons act on. The
  // ref is the source of truth so a burst of encoder detents in one frame accumulates
  // correctly (state would read stale); `cursor` only drives the highlight render.
  const cursorRef = useRef(-1);
  const [cursor, setCursor] = useState(-1);
  const browseCue = useBrowseCue(); // the cursor row is drawn only while a controller or the arrows drive it
  const [sortKey, setSortKey] = useState<SortKey>(saved.sortKey ?? "index");
  const [sortDir, setSortDir] = useState<1 | -1>(saved.sortDir ?? 1);
  // `initialQuery` still wins: a SEARCH table's text belongs to whoever ran the search, and this
  // memory must never overwrite it.
  const [query, setQuery] = useState(initialQuery ?? saved.query ?? ""); // filter (library/queue) OR search box text
  const toolbarHost = useContext(ToolbarHostContext);
  // SEARCH WITHOUT A BUTTON: a pause in typing runs it (Enter still runs it at once). Three
  // characters at least, and never the same text twice in a row.
  const lastSearched = useRef((initialQuery ?? "").trim());
  useEffect(() => {
    if (!onSubmitSearch) return;
    const q = query.trim();
    if (q.length < 3 || q === lastSearched.current) return;
    const t = setTimeout(() => {
      lastSearched.current = q;
      onSubmitSearch(q);
    }, 650);
    return () => clearTimeout(t);
  }, [query, onSubmitSearch]);
  const [reorderOver, setReorderOver] = useState<number | null>(null); // queue: row being hovered for reorder
  // The advanced filter (trackFilter.ts / TrackFilterPanel.tsx). A list saved before it existed
  // carries the old Cached / Stemmed chips, which become the filter's own two pool conditions.
  const [filter, setFilter] = useState<TrackFilter>(() => saved.filter ?? { cached: saved.cacheOnly || undefined, stemmed: saved.stemOnly || undefined });
  const filterOn = activeCount(filter) > 0;
  const cacheVer = useCacheStatus(); // re-render rows (+ recompute the filter) when the manifest lands
  const tableRef = useRef<HTMLTableElement>(null);
  // Column sizing (persisted widths, row scale, # / thumb px widths + resize handlers).
  const { widths, scale, thumbW, numW, startResize, startNumResize, startThumbResize, colWidth } = useColumnLayout(tableRef);
  // The pinned head's height (toolbar + topSlot) = the column headings' sticky offset.
  const headRef = useRef<HTMLDivElement>(null);
  const [headH, setHeadH] = useState(0);
  const headHRef = useRef(0);
  headHRef.current = headH;
  useLayoutEffect(() => {
    const el = headRef.current;
    if (!el) return;
    const measure = () => setHeadH(Math.round(el.getBoundingClientRect().height));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const anchor = useRef<number | null>(null);
  const longPress = useRef<number | undefined>(undefined);
  const suppressClick = useRef(false); // a long-press opened the menu → swallow the trailing click
  // Touch drag-out state (see htl/state/touchDrag — native HTML5 dataTransfer drag has no touch
  // equivalent in any mobile browser). `armed` = the long-press held long enough that a SUBSEQUENT
  // move starts a drag instead of being read as a scroll; `dragging` = a touch drag is actually
  // in flight. The existing long-press-opens-the-file-menu gesture shares the same press: armed
  // + lifted-without-moving still opens the menu (unchanged feel), armed + moved starts a drag
  // instead — the same "hold, then either release or move" split iOS's own icon long-press uses.
  const touchArmed = useRef(false);
  const touchDragging = useRef(false);
  const touchStart = useRef({ x: 0, y: 0 });
  const touchPayload = useRef<TouchDragPayload | null>(null);
  // ROW IDENTITY IS THE trackKey, not the videoId — the same identity the collection and playlists
  // dedupe on. Two unresolved catalog rows (Spotify/Tidal) both carry an empty videoId, so keying
  // selection on it made them ONE row: select one, act on the other. The videoId still answers the
  // questions that are genuinely about the VIDEO — what is cached, what is analysed, what is loaded
  // on a deck — and those deliberately keep using it below.
  const byKey = useMemo(() => new Map(tracks.map((t) => [trackKey(t), t])), [tracks]);
  const canFile = !!onAddToPlaylist || !!onCreatePlaylistWith;

  // Fill blank bpm/key from the pooled `track_analysis` (the crowdsourced metadata lane) so a
  // track the user hasn't loaded this session still shows its bpm/key at a glance — and so sorting
  // by bpm/key works across the whole list. Non-mutating: enriches the DISPLAY copy only; the deck
  // load path still owns writing analysis into the persistent collection for the track playing.
  const videoIds = useMemo(() => tracks.map((t) => t.videoId), [tracks]);
  const analysisVer = useAnalysisStatus(videoIds);
  const rows = useMemo(() => {
    void analysisVer; // recompute when pooled analysis lands
    return tracks.map((t) => {
      if (t.bpm != null && t.key != null) return t;
      const a = analysisState(t.videoId);
      if (!a) return t;
      const bpm = t.bpm ?? a.bpm;
      const key = t.key ?? a.key;
      return bpm === t.bpm && key === t.key ? t : { ...t, bpm, key };
    });
  }, [tracks, analysisVer]);

  // ── one row per recording ────────────────────────────────────────────────────────────────────
  const [allVersions, setAllVersions] = useState(saved.allVersions ?? false);
  const collapsing = !!collapseVersions && !onReorder;
  const deckA = deckLoaded?.A ?? null;
  const deckB = deckLoaded?.B ?? null;
  const grouped = useMemo(() => {
    if (!collapsing) return null;
    // A version on a deck (or otherwise loaded) is PINNED: it is the row shown, whatever ranks
    // higher, so the deck highlight finds it. Two pinned versions of one recording (the same song
    // from two uploads on A and B) both stay rows.
    const pinned = (t: TrackMeta) => !!t.videoId && (t.videoId === deckA || t.videoId === deckB || !!loadedIds?.has(t.videoId));
    const groups = groupVersions(rows, { pin: pinned });
    const shown: TrackMeta[] = [];
    const others = new Map<string, TrackMeta[]>();
    for (const g of groups) {
      for (const row of [g.best, ...g.others.filter(pinned)]) {
        shown.push(row);
        const alts = [...(row === g.best ? [] : [g.best]), ...g.others.filter((t) => t !== row)];
        if (alts.length) others.set(trackKey(row), alts);
      }
    }
    return { shown, others, hidden: rows.length - shown.length };
  }, [collapsing, rows, deckA, deckB, loadedIds]);
  const shownRows = grouped && !allVersions ? grouped.shown : rows;
  const versionsOf = useCallback(
    (t: TrackMeta): TrackMeta[] => (grouped && !allVersions ? grouped.others.get(trackKey(t)) ?? [] : []),
    [grouped, allVersions],
  );

  // The rows as currently ordered + filtered. In SEARCH mode the field is a submit box,
  // not a live filter, so rows pass through as provided. Otherwise the filter (title /
  // artist substring) runs first; "index" keeps source order (reversed when descending),
  // any other key sorts a copy so the original list is untouched. Reorder (queue) keeps
  // source order — sorting a reorderable list would fight the drag, so it's index-only.
  const view = useMemo(() => {
    const q = query.trim().toLowerCase();
    // No live filter in search mode (the field submits a query) nor in reorder mode (the
    // Queue is a curated order — filtering would misalign the drag indices into it).
    let filtered = searchMode || onReorder || !q
      ? shownRows
      : shownRows.filter((t) => `${t.title ?? ""} ${t.artist ?? ""}`.toLowerCase().includes(q));
    // The advanced filter (Library / Community / playlists): tempo, length, keys, and the pool state
    // read live from the shared manifest (cacheVer forces the recompute once it lands). Never on the
    // reorderable queue, whose indices must hold. BPM and key are the enriched rows' (pooled analysis).
    if (cacheFilter && !onReorder && filterOn) {
      filtered = filtered.filter((t) => passes(t, filter, () => cacheState(t.videoId)));
    }
    if (onReorder || sortKey === "index") return sortDir === 1 || onReorder ? filtered : [...filtered].reverse();
    // A track with no BPM / key yet sorts LAST in either direction — "—" is not a small number, and
    // ascending put every unanalysed track on top of the list (operator, 2026-11-05).
    const unknown = (t: TrackMeta) => (sortKey === "bpm" ? t.bpm == null : sortKey === "key" ? !t.key : false);
    return [...filtered].sort((a, b) => {
      const ua = unknown(a);
      const ub = unknown(b);
      if (ua !== ub) return ua ? 1 : -1;
      return compareBy(a, b, sortKey) * sortDir;
    });
  }, [shownRows, sortKey, sortDir, query, searchMode, onReorder, cacheFilter, filter, filterOn, cacheVer]);

  // ----- Row windowing (only render the visible slice of a large list) -----
  // Reorder lists (the queue) are small and their drag math wants every index present, so
  // they never virtualize. Everything else does past VIRT_THRESHOLD.
  const virtualize = !onReorder && view.length > VIRT_THRESHOLD;
  const [rowH, setRowH] = useState(ROW_H_EST);
  const [range, setRange] = useState({ start: 0, end: VIRT_THRESHOLD });
  const firstRowRef = useRef<HTMLTableRowElement>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  // The scroll container is the nearest scrollable ancestor (.lib-main in the library).
  // ★ A LAYOUT EFFECT, so the scroller is known before the restore below runs in the same commit.
  // As a passive effect it was still null at the first restore attempt, the restore waited for a
  // later re-render, and the cursor's rAF scroll-into-view had already moved the list by then.
  useLayoutEffect(() => {
    let node = tableRef.current?.parentElement;
    while (node) {
      const oy = getComputedStyle(node).overflowY;
      if (oy === "auto" || oy === "scroll") break;
      node = node.parentElement;
    }
    scrollerRef.current = node ?? null;
  }, [view.length, virtualize]);
  // Measure a real row's height once it's painted (rows are uniform; height only changes with the
  // row-size stepper), so the spacer math + window size track the actual layout instead of the
  // estimate. Deliberately NOT keyed on scroll (range.start): re-measuring the first *rendered* row
  // on every scroll step let integer-rounded offsetHeight flip ±1px, and the top spacer (vStart *
  // rowH) multiplies that by thousands of rows → the scroll position jumps and jiggles. Functional
  // setter keeps rowH out of the deps (no stale-closure re-measure loop).
  // ★ THE FRACTIONAL HEIGHT, NOT offsetHeight (operator, 2026-11-08: reopening the library, the
  // cursor came back "after I scroll, not at open"). Rows are ~42.3px; offsetHeight said 42, and
  // the cursor's computed position drifts 0.3px per row — 9px short by row 30. scrollCursorIntoView
  // then judged a row cut off by the bottom edge as fully visible, so the restore left it half
  // hidden and the first knob step or wheel jumped to it. getBoundingClientRect is exact, and still
  // measured only here, so the per-scroll jiggle above cannot come back.
  // The measured height, readable at once (the state lands a render later): the cursor's scroll
  // math reads this, never a render's captured rowH, which on a fresh mount is still ROW_H_EST.
  const rowHRef = useRef(ROW_H_EST);
  // ★ IN LAYOUT PIXELS, NOT SCREEN PIXELS (operator, 2026-11-18: reopening "breaks when the list is
  // long and songs are far away"). The library opens with an animation that starts at scale(0.985)
  // (settings.css), and this measure runs on the open, mid-animation: a 32.5px row read as 32.0, the
  // spacers were sized from that for the rest of the open, and the cursor's row model drifted 0.5px
  // per row — 723px (a whole screen) by row 1500, so the reopen "scrolled to" a row a screen away
  // and left the real one off the top. Every rect read below is divided by the element's live
  // transform scale (rectScale), so the open animation cannot leak into the layout math.
  const measureRowH = () => {
    const tr = firstRowRef.current;
    const h = tr?.getBoundingClientRect().height;
    return h ? h / rectScale(tableRef.current) : undefined;
  };
  useLayoutEffect(() => {
    const h = measureRowH();
    if (h) {
      rowHRef.current = h;
      setRowH((prev) => (Math.abs(h - prev) > 0.01 ? h : prev));
    }
  }, [scale, view.length]);
  // ── remembering where you were ───────────────────────────────────────────────────────────────
  // The find-controls are plain state and save on change. The SCROLL position cannot be: writing
  // localStorage on every scroll event would put a synchronous string encode in the middle of a
  // gesture, which is exactly the class of cost laglab was built to catch. So it is read from the
  // live element at the moments that matter — when a control changes, and on unmount, which is the
  // close that started all this.
  const savedScroll = useRef(saved.scrollTop ?? 0);
  // ★ TRACK THE POSITION LIVE; DO NOT READ IT AT UNMOUNT. Reading scrollerRef.current.scrollTop in
  // the cleanup looks right and returns 0, every time: by then React has detached the node, and a
  // detached element reports no scroll. So closing the panel — the exact moment this feature
  // exists for — OVERWROTE the remembered position with zero. Measured, not reasoned: seeded a
  // 300-track collection, scrolled to 900, closed, and the store held scrollTop 0 while the sort
  // it saved in the same write came back correctly.
  //
  // A ref updated from the scroll event holds the last LIVE value, so the cleanup persists a
  // number it already has instead of asking a corpse. The listener costs one assignment per event
  // — no serialisation, nothing that touches layout.
  useEffect(() => {
    if (!stateKey) return;
    const sc = scrollerRef.current;
    if (!sc) return;
    const onScroll = () => { savedScroll.current = sc.scrollTop; };
    onScroll();
    sc.addEventListener("scroll", onScroll, { passive: true });
    return () => sc.removeEventListener("scroll", onScroll);
  }, [stateKey, view.length, virtualize]);
  const persist = useCallback(() => {
    if (!stateKey) return;
    // Prefer the live element when it is still attached (a control changed mid-session); fall back
    // to the tracked value, which is the only thing available once the node is gone.
    const sc = scrollerRef.current;
    if (sc?.isConnected) savedScroll.current = sc.scrollTop;
    // Until the restore has run (a list whose rows arrive later: Community, Search), the position
    // on record is still the saved one; writing the live 0 / no-cursor would erase it.
    const live = restored.current;
    saveTableState(stateKey, {
      sortKey, sortDir, query, filter, cursorKey: cursorKeyRef.current, allVersions,
      scrollTop: live ? savedScroll.current : saved.scrollTop ?? 0,
      cursorIdx: live ? (cursorRef.current >= 0 ? cursorRef.current : undefined) : saved.cursorIdx,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKey, sortKey, sortDir, query, filter, allVersions]);
  // Save when a control moves, AND on unmount — the cleanup is the one that catches closing the
  // panel or loading a track, where nothing changed but the component is about to be destroyed.
  useEffect(() => {
    if (!stateKey) return;
    persist();
    return persist;
  }, [stateKey, persist]);


  // Compute the visible window from the scroller's position. The table top tracks logical
  // row 0 (the spacers preserve full height), so (scrollerTop − row0Top)/rowH = rows above.
  const recompute = useCallback(() => {
    const table = tableRef.current;
    const sc = scrollerRef.current;
    if (!table || !sc) return;
    const scTop = sc.getBoundingClientRect().top;
    const theadH = table.tHead?.offsetHeight ?? 0;
    const k = rectScale(table);
    const row0 = table.getBoundingClientRect().top + theadH * k;
    const above = (scTop - row0) / k / rowH;
    const visible = sc.clientHeight / rowH;
    const start = Math.max(0, Math.floor(above) - ROW_OVERSCAN);
    const end = Math.min(view.length, Math.ceil(above + visible) + ROW_OVERSCAN);
    setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
  }, [rowH, view.length]);
  useEffect(() => {
    if (!virtualize) {
      setRange({ start: 0, end: view.length });
      return;
    }
    const sc = scrollerRef.current;
    if (!sc) return;
    recompute();
    sc.addEventListener("scroll", recompute, { passive: true });
    window.addEventListener("resize", recompute);
    return () => {
      sc.removeEventListener("scroll", recompute);
      window.removeEventListener("resize", recompute);
    };
  }, [virtualize, recompute, view.length]);
  const vStart = virtualize ? Math.min(range.start, Math.max(0, view.length)) : 0;
  const vEnd = virtualize ? Math.min(range.end, view.length) : view.length;

  // Scroll a (possibly virtualized, unrendered) row into view by nudging the scroller —
  // the spacers keep full height, so logical row `idx` sits at row0 + idx*rowH regardless
  // of the rendered window. Math is in live viewport coords, so adjusting scrollTop is exact.
  // ★ READS THE LIVE ROW HEIGHT AND HEAD, NOT A RENDER'S. The restore on reopen calls this from a
  // requestAnimationFrame scheduled by the FIRST render, whose rowH was still the 34px estimate; on
  // 42px rows that put row 39 about 300px from where it is and scrolled the list a couple of rows
  // off the spot you left (measured, libresumelab: closed at 646, came back at 727).
  const scrollCursorIntoView = useCallback((idx: number) => {
    const sc = scrollerRef.current;
    const table = tableRef.current;
    if (!sc || !table) return;
    const theadH = table.tHead?.offsetHeight ?? 0;
    const scRect = sc.getBoundingClientRect();
    // Keep clear of EVERYTHING pinned above the rows: the column headings AND the pinned head over
    // them (the Queue's Now/Next stage — TrackTable .tt-head, measured as headH). Counting only the
    // headings left a stepped-up cursor row hidden under the stage (operator, 2026-11-06).
    // A row that is rendered is measured where it IS. The spacer model (row0 + idx * rowH) is only
    // the fallback for a row outside the virtual window: one row's height times the index drifts from
    // the real layout by a fraction of a pixel per row (measured 12px by row 41), enough to call a
    // row cut off by the bottom edge visible and leave the cursor half off screen.
    const k = rectScale(table); // screen px per layout px (the open animation scales the panel)
    const tr = table.querySelector<HTMLTableRowElement>(`tr[data-ix="${idx}"]`);
    const rowH = tr ? tr.getBoundingClientRect().height / k : rowHRef.current;
    const rowsTop = tr
      ? (tr.getBoundingClientRect().top - scRect.top) / k + sc.scrollTop - idx * rowH
      : (table.getBoundingClientRect().top - scRect.top) / k + theadH + sc.scrollTop;
    const next = scrollToShow(idx, sc.scrollTop, {
      rowH,
      rowsTop,
      top: headHRef.current + theadH,
      viewH: sc.clientHeight,
    });
    if (next !== sc.scrollTop) sc.scrollTop = next;
  }, []);
  // One cursor step, shared by the hardware browse knob, the keyboard (via the handle) and the
  // filter box's ↓ / ↑ below.
  const stepCursor = (delta: number) => {
    if (view.length === 0) return;
    const cur = cursorRef.current;
    const next = cur < 0 ? (delta > 0 ? 0 : view.length - 1) : Math.max(0, Math.min(view.length - 1, cur + delta));
    cursorRef.current = next;
    setCursor(next);
    scrollCursorIntoView(next);
    cursorKeyRef.current = view[next] ? trackKey(view[next]) : null;
    persistCursor();
  };
  // Save the cursor's track as it moves (cheap: one small localStorage write per step).
  const persistCursor = () => persist();
  // ★ A CLICK MARKS THE SPOT (operator, 2026-11-16: "i am unable to mark a spot by clicking on a song
  // then resuming from that selected spot using the wheel"). The browse cursor only moved with the
  // knob, so after clicking a row the next detent stepped from wherever the knob had left it, often
  // hundreds of rows away. A clicked row is now where the knob carries on from (and is remembered
  // for this list like any knob step). No scroll: the row is under the pointer already.
  const markCursor = (idx: number) => {
    if (idx < 0 || idx >= view.length) return;
    cursorRef.current = idx;
    setCursor(idx);
    cursorKeyRef.current = trackKey(view[idx]);
    persistCursor();
  };
  // ★ COMING BACK: THE SCROLL YOU LEFT, THE CURSOR ON ITS TRACK, AND THAT ROW ON SCREEN (operator,
  // 2026-11-18: "does not resume where i left, position and side need work"). Once, after there is
  // something to scroll (setting scrollTop before the rows have height silently clamps it) and after
  // the real row height is in the spacers (virtualized lists are sized from rowH, and an estimate
  // too short clamps a deep scroll). The cursor goes back to its TRACK wherever that now sits, or,
  // if the track is gone, to the row that followed it (libraryResume.resolveCursor). The saved
  // scroll is applied exactly; the cursor row is only scrolled to if it is not already visible.
  //
  // After that, the same rule follows the track while the list is open: a re-sort, a queue that
  // advances, a track removed above the cursor move the ROW but the cursor stays on its track. While
  // open, a track that drops out (filtered) is NOT replaced: the row index holds, and the track is
  // found again when the filter clears.
  const restored = useRef(false);
  // SHIFT + LOAD (revealTrack, below): the track to put the cursor on once the list can show it.
  const pendingReveal = useRef<string | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  useLayoutEffect(() => {
    const keys = view.map(trackKey);
    const setAt = (idx: number) => {
      cursorRef.current = idx;
      setCursor(idx);
    };
    if (!restored.current && stateKey) {
      const sc = scrollerRef.current;
      if (!sc || view.length === 0) return;
      const h = measureRowH();
      if (h && Math.abs(h - rowH) > 0.01) return; // the measured height lands next render
      restored.current = true;
      const idx = resolveCursor(keys, cursorKeyRef.current, saved.cursorIdx);
      // The list may have changed while it was closed (the Community pool refetches after every deck
      // load, with the new tracks on top; a track removed or added above). The cursor's track keeps
      // its place ON SCREEN: the saved scroll moves by however many rows it moved in the list.
      const moved = idx >= 0 && saved.cursorIdx != null ? idx - saved.cursorIdx : 0;
      const want = (saved.scrollTop ?? 0) + moved * rowH;
      if (want > 0) sc.scrollTop = want;
      savedScroll.current = sc.scrollTop;
      setAt(idx);
      // A fallback row is ADOPTED here (its track is now the one remembered): the saved track is gone
      // from this list, and keeping its key would send the cursor back to a stale index the next time
      // the list comes back reordered (measured: removed, then reversed, landed on Song 257 for 43).
      cursorKeyRef.current = idx >= 0 ? keys[idx] : cursorKeyRef.current;
      if (idx >= 0 && !pendingReveal.current) {
        scrollCursorIntoView(idx);
        requestAnimationFrame(() => scrollCursorIntoView(idx));
      }
    } else {
      restored.current = true;
      const idx = resolveCursor(keys, cursorKeyRef.current, cursorRef.current);
      if (idx !== cursorRef.current) setAt(idx);
    }
    // A pending SHIFT + LOAD jump wins over both: the cursor goes to the deck's track, which becomes
    // the remembered one, and its row is brought on screen. Waits (stays pending) until a row for it
    // exists — a filter being cleared for it, or a list whose rows arrive later.
    const target = pendingReveal.current;
    if (target) {
      const idx = view.findIndex((t) => sameVideo(t.videoId, target));
      if (idx >= 0) {
        pendingReveal.current = null;
        setAt(idx);
        cursorKeyRef.current = keys[idx];
        persist();
        scrollCursorIntoView(idx);
        requestAnimationFrame(() => scrollCursorIntoView(idx));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKey, view, rowH, revealTick]);
  useImperativeHandle(
    ref,
    () => ({
      moveCursor: (delta: number) => stepCursor(delta),
      loadCursor: (deck: "A" | "B") => {
        const t = view[cursorRef.current];
        if (t) onLoad(deck, t);
      },
      hasRows: () => view.length > 0,
      revealCursor: () => {
        if (cursorRef.current >= 0) scrollCursorIntoView(cursorRef.current);
      },
      revealTrack: (videoId: string) => {
        // In this list at all (before the find-controls narrow it)? If the filter or the advanced
        // filter hides it, they are cleared: a jump to the track on the deck has to land on it. A
        // search table's text is the search, not a filter, so it is never cleared.
        if (!videoId || !tracks.some((t) => sameVideo(t.videoId, videoId))) return false;
        if (!searchMode && !view.some((t) => sameVideo(t.videoId, videoId))) {
          setQuery("");
          setFilter({});
        }
        pendingReveal.current = videoId;
        setRevealTick((n) => n + 1);
        return true;
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, onLoad, scrollCursorIntoView],
  );

  // Close the menu on any escape hatch.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); /* claimed: the board's Escape (App/escapeKey.ts) leaves it alone */ 
      setMenu(null);
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir((d) => (d === 1 ? -1 : 1));
    else {
      setSortKey(key);
      setSortDir(1);
    }
  }

  function selectOnClick(e: React.MouseEvent, i: number, id: string) {
    // Alt-click is a power gesture: load to deck B (double-click already loads A).
    if (e.altKey) {
      onLoad("B", view[i]);
      return;
    }
    if (e.shiftKey && anchor.current != null) {
      const [a, b] = anchor.current < i ? [anchor.current, i] : [i, anchor.current];
      const range = view.slice(a, b + 1).map((t) => trackKey(t));
      setSelected((prev) => {
        const s = e.ctrlKey || e.metaKey ? new Set(prev) : new Set<string>();
        range.forEach((x) => s.add(x));
        return s;
      });
    } else if (e.ctrlKey || e.metaKey) {
      setSelected((prev) => {
        const s = new Set(prev);
        s.has(id) ? s.delete(id) : s.add(id);
        return s;
      });
      anchor.current = i;
    } else {
      setSelected(new Set([id]));
      anchor.current = i;
    }
  }

  // ids the next action applies to: the multi-selection if the target is part of
  // it, else just the target (and make it the selection).
  function targetIds(i: number, id: string): string[] {
    if (selected.has(id) && selected.size > 0) return Array.from(selected);
    setSelected(new Set([id]));
    anchor.current = i;
    return [id];
  }

  function openMenu(kind: "load" | "add", clientX: number, clientY: number, i: number, id: string) {
    setMenu({ x: clientX, y: clientY, ids: targetIds(i, id), kind });
  }

  const tracksOf = (keys: string[]) => keys.map((k) => byKey.get(k)).filter((t): t is TrackMeta => !!t);

  // A clickable, sortable header cell with an asc/desc caret + (optionally) a
  // drag-to-resize border on its right edge.
  const SortTh = ({ id, label, cls, pxResize }: { id: SortKey; label: string; cls: string; pxResize?: (e: React.PointerEvent) => void }) => {
    // Title gets a handle too (its right border = the Title|Artist divider); plus every
    // resizable data column. Title isn't in RESIZABLE — it's the flex absorber — so it's
    // called out explicitly. A `pxResize` handler (the # column) drags a px width instead
    // of trading fractions.
    // Handles on the columns that share the width: Title|Artist (and the px-sized # column).
    const hasHandle = !!pxResize || id === "title";
    return (
      <th
        className={`${cls} tt-sortable ${sortKey === id ? "sorted" : ""}`}
        onClick={() => toggleSort(id)}
        title={`Sort by ${label || "track #"}`}
      >
        {/* ★ The artwork's width grip, when the artwork rides in the title cell (operator, 2026-11-17:
            "let the art be resizable in this mode too"). The artwork column and its own grip are
            dropped under 680 px of table (library.css); this one shows only there, on Title's left
            edge where the art now sits, and drags the same width. */}
        {id === "title" && <span className="col-resize tt-thumb-grip" title="Drag to resize the artwork" onClick={(e) => e.stopPropagation()} onPointerDown={startThumbResize} />}
        <span className="tt-th-label">
          {label}
          {sortKey === id && <span className="tt-caret">{sortDir === 1 ? "▲" : "▼"}</span>}
        </span>
        {hasHandle && (
          <span className="col-resize" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => (pxResize ? pxResize(e) : startResize(e, id))} />
        )}
      </th>
    );
  };

  // The queue (onReorder) has nothing left for a toolbar — no filter, no chips, no "Up next" label.
  const hasToolbar = !onReorder || !!cacheFilter || !!searchMode;
  const toolbarBody = (
    <>
        {!onReorder && (
          <div className="tt-filter">
            <svg className="tt-filter-ico" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.4 10.4L14 14" />
            </svg>
            <input
              className="tt-filter-input"
              type="search"
              value={query}
              placeholder={searchPlaceholder ?? (searchMode ? "Search YouTube, or paste a link…" : "Filter…")}
              aria-label={searchMode ? "Search" : "Filter tracks"}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (searchMode) {
                    lastSearched.current = query.trim();
                    onSubmitSearch!(query.trim());
                  }
                  e.currentTarget.blur(); // hand the keyboard back to the decks after committing
                }
                // ★ ↓ / ↑ LEAVE THE FILTER FOR THE RESULTS. Type to filter, ↓ to the first match, Enter
                // to load: without this the filter box kept the arrows (they only moved its text
                // cursor) and the results could only be reached with the mouse.
                if (!searchMode && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  e.currentTarget.blur();
                  stepCursor(e.key === "ArrowDown" ? 1 : -1);
                }
              }}
            />
            {query && !searchMode && (
              <button className="tt-filter-clear" onClick={() => setQuery("")} aria-label="Clear filter">
                <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" /></svg>
              </button>
            )}
            {/* ★ ONE FIELD, EVERY VIEW (operator, 2026-11-05: the filter row's pieces jumped and
                gapped between views). What narrows this list lives INSIDE the field at its right end:
                the Cached / Stemmed toggles (their dots are also the legend for the row pips), or in
                Search the status of the search. The field is the same box, same width, same place
                in Collection, Community, a playlist and Search. */}
            <span className="tt-filter-trail">
              {!searchMode && (query.trim() || (cacheFilter && filterOn)) && (
                <span className="tt-filter-count" aria-live="polite">
                  {view.length} of {shownRows.length}
                </span>
              )}
              {searchMode && (
                <span className="tt-filter-count" aria-live="polite">
                  {searching ? "Searching…" : query.trim() && tracks.length ? `${tracks.length} results` : ""}
                </span>
              )}
              {/* The Cached / Stemmed chips live inside the advanced filter now (TrackFilterPanel). */}
              {cacheFilter && !onReorder && <TrackFilterPanel filter={filter} onChange={setFilter} shown={view.length} total={shownRows.length} deckColors={deckColors ?? undefined} />}
              {grouped && grouped.hidden > 0 && !hideVersionsChip && (
                <button
                  className={`tt-chip tt-chip-versions ${allVersions ? "on" : ""}`}
                  aria-pressed={allVersions}
                  aria-label="Show every upload"
                  title={
                    allVersions
                      ? "Showing every upload. Click to show one row per song (the uncensored / album version)."
                      : `${grouped.hidden} duplicate upload${grouped.hidden === 1 ? "" : "s"} folded into their best version. Click to show every upload.`
                  }
                  onClick={() => setAllVersions((v) => !v)}
                >
                  <span className="tt-chip-glyph" aria-hidden="true">+{grouped.hidden}</span>
                  <span className="tt-chip-label">uploads</span>
                </button>
              )}
              {toolbarHost && <RowsStepper inField />}
            </span>
          </div>
        )}
    </>
  );
  return (
    <>
      {hasToolbar && toolbarHost && createPortal(toolbarBody, toolbarHost)}
      {/* ★ THE TOP IS ANCHORED, the list scrolls under it (operator, 2026-11-04: "anchor the top
          part and make the scroll happen internally on the track list"). Toolbar + topSlot are one
          sticky block; its measured height is the column headings' sticky offset, so the headings
          ride directly under it and only the rows move. Sticky, not a nested scroller: the row
          windowing measures the existing scroll container, which stays as it is. */}
      <div className="tt-head" ref={headRef}>
      {hasToolbar && toolbarHost === undefined && <div className="tt-toolbar">{toolbarBody}</div>}
      {topSlot}
      </div>

      {tracks.length === 0 ? (
        <div className="lib-empty">
          {emptyHint}
          {emptyAction && (
            <button className="lib-empty-action" onClick={emptyAction.onClick}>
              {emptyAction.label}
            </button>
          )}
        </div>
      ) : (
        <table
          ref={tableRef}
          // `user-cols`: the Title|Artist divider has been dragged, so the narrow tiers' default
          // Artist width yields to it (library.css, the 441–680 px tier).
          className={`track-table ${widths.artist != null ? "user-cols" : ""}`}
          style={{ fontSize: `${13 * scale}px`, ["--tt-row-pad" as string]: `${Math.round(7 * scale)}px`, ["--tt-head-h" as string]: `${headH}px`, ["--tt-thumb-w" as string]: `${thumbW}px` }}
        >
          {/* Column widths live here (one place) so table-layout:fixed resizing is
              stable — the resizable columns carry the dragged width, Title (auto)
              absorbs the rest. Dropping narrow columns is a container query on the
              .col-* classes (which sit on the cells), independent of these. */}
          <colgroup>
            <col className="col-num" style={{ width: `${numW}px` }} />
            <col className="col-thumb" style={{ width: `${thumbW}px` }} />
            <col className="col-title" />
            <col className="col-artist" style={{ width: colWidth("artist") }} />
            {/* BPM / Key / Time are sized to what they hold ("128.0", "12A", "12:34") and do not grow
                with the table: as fractions they took ~200 px each on a wide library while Title cut
                off. Title and Artist share everything else. */}
            <col className="col-bpm" style={{ width: "4.6em" }} />
            <col className="col-key" style={{ width: "3.6em" }} />
            <col className="col-time" style={{ width: "4em" }} />
            {extraCol && <col className="col-extra" />}
          </colgroup>
          <thead>
            <tr>
              <SortTh id="index" label="#" cls="col-num" pxResize={startNumResize} />
              <th className="col-thumb">
                <span className="col-resize" onClick={(e) => e.stopPropagation()} onPointerDown={startThumbResize} />
              </th>
              <SortTh id="title" label="Title" cls="col-title" />
              <SortTh id="artist" label="Artist" cls="col-artist" />
              <SortTh id="bpm" label="BPM" cls="col-bpm" />
              <SortTh id="key" label="Key" cls="col-key" />
              <SortTh id="time" label="Time" cls="col-time" />
              {extraCol && <th className="col-extra">{extraCol.header}</th>}
            </tr>
          </thead>
          <tbody>
            {/* Top spacer reserves the height of the rows scrolled above the window. */}
            {vStart > 0 && (
              <tr aria-hidden="true" className="tt-spacer">
                {/* ★ NO colSpan (operator, 2026-11-11: a dead strip right of the phone table). The spacer only
                    gives height; spanning colCount (7) while the narrow view hides # and artwork made the
                    browser invent 2 phantom columns at the end, which swallowed the leftover width (measured:
                    cells ended at 283 of 390 px, Title squeezed to 53 px). */}
                <td style={{ height: vStart * rowH, padding: 0, border: 0 }} />
              </tr>
            )}
            {view.slice(vStart, vEnd).map((t, k) => {
              const i = vStart + k; // true index into `view` (selection/menus/reorder use it)
              const rowKey = trackKey(t); // identity for selection/menus; NOT for deck/cache state
              // ★ EVERY deck holding this track (both, when the same song sits on A and B), and
              // which of them is running. The row takes the colour of the deck that is PLAYING it
              // (else the first deck holding it) — loaded reads as a tint, playing as a lit row.
              const onDecks = (["A", "B"] as const).filter((d) => deckLoaded?.[d] === t.videoId);
              const onDeck = onDecks.find((d) => deckPlaying[d]) ?? onDecks[0] ?? null;
              const playing = onDecks.some((d) => deckPlaying[d]);
              const badges = onDecks.map((d) => (
                <span key={d} className={`tt-deck${deckPlaying[d] ? " live" : ""}`} style={{ background: deckColors?.[d] }} title={`${deckPlaying[d] ? "Playing" : "Loaded"} on Deck ${d}`}>
                  {d}
                </span>
              ));
              return (
              <tr
                ref={k === 0 ? firstRowRef : undefined}
                key={`${rowKey}:${i}`}
                data-ix={i}
                // A loaded row reads in ITS DECK's colour (it was a fixed green whatever the deck was).
                style={onDeck && deckColors?.[onDeck] ? ({ ["--row-deck" as string]: deckColors[onDeck] } as CSSProperties) : undefined}
                className={`${onDecks.length || loadedIds?.has(t.videoId) ? "loaded" : ""} ${playing ? "playing" : ""} ${selected.has(rowKey) ? "selected" : ""} ${reorderOver === i ? "reorder-over" : ""} ${browseCue && i === cursor ? "tt-cursor" : ""}`}
                draggable
                onClick={(e) => {
                  // Left click → the "Load to Deck A / B" menu (pick a deck). Modifier-
                  // clicks keep the power gestures: ⌘/Ctrl/Shift multi-select, Alt loads
                  // deck B straight away. A long-press that already opened a menu
                  // suppresses the trailing click.
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  markCursor(i);
                  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) {
                    selectOnClick(e, i, rowKey);
                    return;
                  }
                  openMenu("load", e.clientX, e.clientY, i, rowKey);
                }}
                onContextMenu={(e) => {
                  // Right click → the file menu (add to playlist / collection, remove).
                  e.preventDefault();
                  markCursor(i);
                  openMenu("add", e.clientX, e.clientY, i, rowKey);
                }}
                onTouchStart={(e) => {
                  const touch = e.touches[0];
                  if (!touch) return;
                  touchStart.current = { x: touch.clientX, y: touch.clientY };
                  touchArmed.current = false;
                  touchDragging.current = false;
                  // Hold 480ms and the press is ARMED — same threshold the file menu always
                  // used, just decided a beat later than before: a lift right after arming (no
                  // move) still opens the file menu exactly as it always did; a MOVE after
                  // arming redirects into a touch drag instead. See htl/state/touchDrag.
                  longPress.current = window.setTimeout(() => {
                    touchArmed.current = true;
                    navigator.vibrate?.(8);
                  }, 480);
                }}
                onTouchEnd={(e) => {
                  clearTimeout(longPress.current);
                  if (touchDragging.current) {
                    touchDragging.current = false;
                    const touch = e.changedTouches[0];
                    if (touchPayload.current) endTouchDrag(touchPayload.current, touch?.clientX ?? touchStart.current.x, touch?.clientY ?? touchStart.current.y);
                    return;
                  }
                  if (touchArmed.current) {
                    // Armed but never moved — the original long-press behaviour: open the file menu.
                    touchArmed.current = false;
                    suppressClick.current = true;
                    const touch = e.changedTouches[0];
                    openMenu("add", touch?.clientX ?? touchStart.current.x, touch?.clientY ?? touchStart.current.y, i, rowKey);
                  }
                }}
                onTouchCancel={() => {
                  clearTimeout(longPress.current);
                  if (touchDragging.current) cancelTouchDrag();
                  touchArmed.current = false;
                  touchDragging.current = false;
                }}
                onTouchMove={(e) => {
                  const touch = e.touches[0];
                  if (!touch) return;
                  if (!touchArmed.current) {
                    clearTimeout(longPress.current); // pre-arm movement = a scroll, not a hold
                    return;
                  }
                  if (!touchDragging.current) {
                    touchDragging.current = true;
                    const metas = tracksOf(targetIds(i, rowKey));
                    touchPayload.current = { tracks: metas, label: metas.length > 1 ? `${metas.length} tracks` : t.title, thumbnail: t.thumbnail };
                    startTouchDrag(touchPayload.current, touch.clientX, touch.clientY);
                  } else if (touchPayload.current) {
                    moveTouchDrag(touchPayload.current, touch.clientX, touch.clientY);
                  }
                  e.preventDefault(); // committed to a drag — stop the list from also scrolling
                }}
                onDragStart={(e) => {
                  // Carry the FULL track metas (not just ids) so a dragged Community /
                  // search track — which isn't in the collection map yet — can still be
                  // filed onto a playlist or the collection at the drop site. A reorderable
                  // list (Queue) ALSO carries the row index for the intra-list move.
                  const metas = tracksOf(targetIds(i, rowKey));
                  e.dataTransfer.setData(TRACK_DND_MIME, JSON.stringify(metas));
                  if (onReorder) {
                    e.dataTransfer.setData(ROW_INDEX_MIME, String(i));
                    e.dataTransfer.effectAllowed = "copyMove";
                  } else {
                    e.dataTransfer.effectAllowed = "copy";
                  }
                }}
                onDragOver={(e) => {
                  if (!onReorder || !e.dataTransfer.types.includes(ROW_INDEX_MIME)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (reorderOver !== i) setReorderOver(i);
                }}
                onDragLeave={() => setReorderOver((d) => (d === i ? null : d))}
                onDrop={(e) => {
                  if (!onReorder) return;
                  setReorderOver(null);
                  const raw = e.dataTransfer.getData(ROW_INDEX_MIME);
                  if (!raw) return;
                  e.preventDefault();
                  const from = Number(raw);
                  if (Number.isInteger(from) && from !== i) onReorder(from, i);
                }}
              >
                {/* ★ THE DECK BADGE TAKES THE ROW NUMBER'S PLACE. It used to sit inside the title cell
                    ahead of the cache dots, so a loaded row's title started ~2em right of every other
                    row's and the Title column read as ragged. The # is the least useful thing on a
                    loaded row; "on deck A" is the most. */}
                <td className="col-num">{onDecks.length ? <span className="tt-decks">{badges}</span> : i + 1}</td>
                <td className="col-thumb">{t.thumbnail && <img src={t.thumbnail} alt="" loading="lazy" />}</td>
                <td className="col-title" title={t.title /* the upload's own title, in full */}>
                  <div className="tt-cell">
                  {/* Fixed-width slot, so a title starts in the same place with or without dots. */}
                  {/* The # column (and the deck badge in it) is dropped in the narrow view, so the
                      badge is repeated here, shown only there (library.css, the 440px container). */}
                  {onDecks.length > 0 && (
                    <span className="tt-decks tt-deck-inline" aria-hidden="true">
                      {badges}
                    </span>
                  )}
                  {/* The artwork column is dropped when the table is narrow (the sidebar open, a
                      phone): the cover rides in the title cell there instead (library.css). */}
                  {t.thumbnail && <img className="tt-thumb-inline" src={t.thumbnail} alt="" loading="lazy" />}
                  <span className="tt-marks">
                    <CachePips videoId={t.videoId} />
                  </span>
                  <Ticker>{displayTrack(t.title, t.artist).title}</Ticker>
                  {(() => {
                    const alts = versionsOf(t);
                    if (!alts.length) return null;
                    return (
                      <span
                        className="tt-versions"
                        title={`${alts.length} other upload${alts.length === 1 ? "" : "s"} of this song (right-click → Other versions):\n${alts
                          .map((v) => `• ${v.title} — ${v.artist} (${fmtTime(v.duration)})`)
                          .join("\n")}`}
                      >
                        +{alts.length}
                      </span>
                    );
                  })()}
                  </div>
                </td>
                <td className="col-artist" title={t.artist}>
                  <div className="tt-cell">
                    <Ticker>{displayTrack(t.title, t.artist).artist}</Ticker>
                  </div>
                </td>
                <td className="col-bpm"><MetaChip kind="bpm">{t.bpm != null ? t.bpm.toFixed(1) : null}</MetaChip></td>
                <td className="col-key"><MetaChip kind="key">{t.key || null}</MetaChip></td>
                <td className="col-time"><MetaChip kind="time">{fmtTime(t.duration)}</MetaChip></td>
                {extraCol && <td className="col-extra">{extraCol.render(t, i)}</td>}
              </tr>
              );
            })}
            {/* Bottom spacer reserves the height of the rows below the window. */}
            {vEnd < view.length && (
              <tr aria-hidden="true" className="tt-spacer">
                <td style={{ height: (view.length - vEnd) * rowH, padding: 0, border: 0 }} />
              </tr>
            )}
          </tbody>
        </table>
      )}
      {footer}
      {tracks.length > 0 && view.length === 0 && !searchMode && (
        <div className="lib-empty">
          {query.trim()
            ? `No tracks here match “${query.trim()}”.`
            : "No tracks here pass the filters."}
          {query.trim() && onSearchEverywhere && (
            <button className="lib-empty-action" onClick={() => onSearchEverywhere(query.trim())}>
              Search everywhere for “{query.trim()}”
            </button>
          )}
        </div>
      )}

      {menu && (
        <TrackContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          byKey={byKey}
          onLoad={onLoad}
          onQueue={onQueue}
          onQueueNext={onQueueNext}
          onRemove={onRemove}
          removeTitle={removeTitle}
          playlists={playlists}
          onAddToPlaylist={onAddToPlaylist}
          onCreatePlaylistWith={onCreatePlaylistWith}
          onAddToCollection={onAddToCollection}
          inCollection={inCollection}
          canFile={canFile}
          versionsOf={collapsing ? versionsOf : undefined}
          onClearSelection={() => setSelected(new Set())}
        />
      )}
    </>
  );
});
