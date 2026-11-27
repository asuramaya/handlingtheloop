import { Fragment, forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { RowsStepper } from "./lib/RowsStepper";
import { useLandscapePhone } from "../htl/state/usePhone";
import { ToolbarHostContext } from "./lib/toolbarHost";
import { canonicalVideoId, trackKey, type Library, type Playlist, type TrackMeta } from "@htl/library";
import { fetchMyPlaylists, type MyPlaylist } from "@htl/media";
import { loadSearchState, saveSearchState } from "@htl/state";
import {
  fetchMe,
  fetchSpotifyPlaylists,
  fetchTidalPlaylists,
  startGoogleSignIn,
  startSpotifyConnect,
  startTidalConnect,
  usePlaylistSource,
  type Me,
  type PlaylistSource,
  type ServicePlaylist,
} from "@htl/account";
import { isMobileDevice, isResizable, type AutoMixStatus, type AutoMixMirror, type MixQueue, type PanelKey, type PanelPlacement } from "@htl";
import { MixQueuePanel } from "./MixQueuePanel";
import { Explorer } from "./Explorer";
import { SyncPanel } from "./SyncPanel";
import { TRACK_DND_MIME, TrackTable, type TrackTableHandle } from "./TrackTable";
import { Menu } from "./ContextMenu";
import { ConfirmModal, PromptModal } from "./Dialog";
import { CenterResizeHandles, DockPlacementResizer, DockResizer, panelZIndex, useCenterZIndex } from "./DockResizer";
import { useDragOutside } from "./lib/useDragOutside";
import { cleanPlaylistName, withCached } from "./lib/libraryUtils";
import { useCommunityPool } from "./lib/useCommunityPool";
import { useLibraryImport } from "./lib/useLibraryImport";
import { drawerAfterSide, loadSide, pickRevealSource, saveSide, selectorHold, selectorPress } from "./lib/libraryResume";

// In-app dialog state (replaces window.prompt / window.confirm).
type DialogState =
  | { kind: "prompt"; title: string; initial: string; submitLabel: string; onSubmit: (v: string) => void }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; onConfirm: () => void; onDismiss?: () => void }
  | null;

interface LibraryPanelProps {
  library: Library;
  onLoad: (deckId: "A" | "B", track: TrackMeta) => void;
  loadedIds: Set<string>;
  deckLoaded: { A: string | null; B: string | null }; // videoIds on each deck → A/B chips in the lists
  deckColors: { A: string; B: string }; // deck accent colours for the chips
  open?: boolean; // the floating library panel is shown (defaults to visible)
  onOpenChange?: (open: boolean) => void;
  dockMode?: PanelPlacement; // RESOLVED placement from App (never the raw setting) — "sheet" on a phone
  panelOrder?: PanelKey[]; // stack priority when an edge/bottom dock overlaps another (Settings ▸ Controls)
  // Auto-mix (auto-DJ) controls, surfaced in the library header; the queue view
  // takes over the song-list area (like Sync) rather than floating.
  auto?: {
    status: AutoMixStatus;
    queue: MixQueue;
    queueCount: number;
    queueOpen: boolean;
    mirror?: AutoMixMirror | null; // session: the host's queue/status (read-only mirror)
    // Queue mutations route through one authority (host local / remote → intent → host).
    edit: {
      add: (t: TrackMeta) => void;
      addNext: (t: TrackMeta) => void;
      remove: (videoId: string) => void;
      move: (from: number, to: number) => void;
    };
    canEdit: boolean; // host/solo, or a controlling remote
    canAuto: boolean; // host ONLY — auto-mix drives the whole board (cb9000d2, decision 34075fae)
    onToggle: () => void;
    onToggleQueue: () => void;
    onMixNow: () => void;
    onSkip: () => void;
    onHold: () => void;
  };
}

type View = "collection" | "community" | { playlistId: string };

/** The same video, whatever form its id was stored in (bare id, URL). */
const sameVid = (a: string, b: string) => !!a && !!b && (canonicalVideoId(a) || a) === (canonicalVideoId(b) || b);

// What a hardware controller can drive on the library from outside: a browse encoder
// steps a row cursor (or, after a press, the source list), the LOAD A/B buttons load the
// cursor row. Forwarded from App to the FLX4 browse wheel + selector + LOAD buttons.
export interface LibraryHandle {
  browse: (delta: number) => void; // rotate: step the track cursor, OR the source if nav-mode
  load: (deck: "A" | "B") => void; // load the cursor row onto a deck
  toggleSourceNav: () => void; // encoder PRESS: jump the cursor between track list and sources
  setSourceNav: (on: boolean) => void; // keyboard ← / →: put the cursor on the sources / the tracks
  /** The encoder was HELD: undo what its press did (the flip, or the opening) and say whether the
   *  library should now close. */
  holdSelector: () => boolean;
  /** SHIFT + LOAD A/B: open the library on the track that deck holds, cursor on it, on screen. */
  revealDeck: (deck: "A" | "B") => void;
}

export const LibraryPanel = forwardRef<LibraryHandle, LibraryPanelProps>(function LibraryPanel({
  library,
  onLoad,
  loadedIds,
  deckLoaded,
  deckColors,
  open = true,
  onOpenChange = () => {},
  dockMode = "left",
  panelOrder = ["library", "settings", "people", "session"],
  auto,
}: LibraryPanelProps, ref) {
  const centerZ = useCenterZIndex(dockMode, open);
  const zIndex = panelZIndex(dockMode, "library", panelOrder, centerZ);
  // "center" fully covers the board (dimmed backdrop, full viewport) — including the decks
  // you'd be dragging a track ONTO. Fade the panel out and let clicks/drops pass straight
  // through once a track drag actually moves PAST this panel's own edge, so the decks
  // underneath become reachable — but NOT the instant a drag starts: a drag from Collection
  // onto a Playlist, or reordering a Playlist, never leaves this panel's bounds and must stay
  // fully interactive the whole time, since the panel itself is where the drop target lives.
  // Measures the PANEL card, not the backdrop wrapper: in "center" mode the backdrop is a
  // full-viewport dim layer (the card just floats centered inside it), so bounds-checking
  // against the backdrop would never read "outside" at all — every drag position on screen is
  // inside a full-viewport element by definition.
  const panelRef = useRef<HTMLDivElement>(null);
  const dragOutside = useDragOutside(panelRef);
  const passthrough = dockMode === "center" && dragOutside;
  const landscapePhone = useLandscapePhone();
  // The TrackTable that's the active main view (Collection / Community / a playlist) — a
  // single ref because they're mutually exclusive, so only the mounted one holds it. The
  // Explorer/Queue views don't forward a cursor yet, so the wheel no-ops there.
  const activeTableRef = useRef<TrackTableHandle>(null);
  // The slot in the title row that the visible table's toolbar portals into (lib/toolbarHost.ts).
  const [toolsHost, setToolsHost] = useState<HTMLElement | null>(null);
  // Browse cursor target: the track list, or the source list (Collection / Community /
  // playlists) in the sidebar. The encoder PRESS flips between them (rekordbox tree/list).
  // The side is the panel's, which stays mounted while the library is closed, so it survives any
  // close; it is also kept in localStorage so a reload or a new visit reopens on it too.
  const [sourceNav, setSourceNav] = useState(loadSide);
  useEffect(() => saveSide(sourceNav), [sourceNav]);
  const pressDid = useRef<"opened" | "flipped" | null>(null); // what the last select-button press did
  // ＋ Queue / ↑ Play next on every track row — the obvious "play later" alongside Load A/B.
  // ALWAYS exposed; queueEdit self-gates the BEHAVIOUR (host/co-DJ → real edit, anon listener →
  // gated song request, otherwise no-op), so the action is never silently missing for a role.
  const queueAdd = auto?.edit.add;
  const queueNext = auto?.edit.addNext;
  // The open library tab (Collection / Community / a playlist / Search / Sync) is
  // remembered across reloads. One JSON blob holds all three so the right tab reopens.
  // A persisted playlist that no longer exists falls back to Collection.
  //
  // ★ THE PANEL'S MEMORY IS SPREAD OVER SIX KEYS, and this is the roster, because a reader who
  // finds one of them has no way to learn the others exist — a grep for `Store<` finds NONE of
  // them (they are direct localStorage) and a grep for a guessed key name finds only itself.
  //   htl:libView      here          — the open tab { view, search, sync }
  //   htl:libNav       below         — sidebar open/closed
  //   htl:libSections  below         — which sidebar sections are expanded
  //   htl:wizardSeen   below         — the first-run wizard has been shown
  //   htl:libSide      libraryResume — the browse cursor's side (tracks / sources)
  //   htl:tt:<list>    TrackTable    — per-LIST find-controls: filter, sort, cache/stem
  //                                    narrowing, scroll position, cursor (lib/trackTableState.ts)
  // They are deliberately separate rather than one blob: the first five are PANEL scope and
  // single-valued, the last is per-list and there is one per collection/community/playlist, which
  // a panel-level blob cannot hold without inventing nesting. They describe disjoint state, so
  // they cannot contradict each other — but only if the next person knows all six are here.
  //
  // ★ AND THIS ROSTER IS CHECKED, not trusted: lib/libraryKeys.test.ts reads this file as text and
  // asserts the keys that exist and the keys listed here are the same set, in both directions. It
  // is here because a roster is a CLOSED-WORLD CLAIM — the one sentence shape that tells a reader
  // to stop looking, and therefore the one that fails silently when it rots. It earned itself
  // immediately: this comment originally said FOUR and omitted htl:wizardSeen, which was in the
  // file the whole time. Add a key, add it there, or the suite fails instead of the map quietly
  // going false.
  const persistedView = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem("htl:libView") || "null") as
        | { view?: unknown; search?: boolean; sync?: boolean }
        | null;
    } catch {
      return null;
    }
  }, []);
  const [view, setView] = useState<View>(() => {
    const v = persistedView?.view;
    if (v === "community") return "community";
    if (v && typeof v === "object" && typeof (v as { playlistId?: unknown }).playlistId === "string") {
      const id = (v as { playlistId: string }).playlistId;
      if (library.playlists.some((p) => p.id === id)) return { playlistId: id };
    }
    return "collection";
  });
  // Search is baked into the library now (no separate dock): selecting it shows the
  // Explorer (its own search bar + results) in the main content area, like Sync.
  // ★ A FIRST VISIT WITH NOTHING SAVED OPENS ON SEARCH (operator, 2026-11-10: a stranger's first
  // move was the Library, which landed on an empty Collection with no hint of where they were or
  // why nothing was there). Once a view has been chosen it is remembered as before.
  const [searchView, setSearchView] = useState(persistedView ? persistedView.search === true : library.collection.length === 0);
  // "Search everywhere for …" (TrackTable's no-match state): the query the Search view runs on open.
  const [searchSeed, setSearchSeed] = useState<string | null>(null);
  const searchEverywhere = (q: string) => {
    saveSearchState({ ...loadSearchState(), query: q });
    setSearchSeed(q);
    setSearchView(true);
  };
  const openSearch = () => setSearchView(true);
  // Sidebar (nav) collapse — toggled by the ☰ hamburger. Persisted; defaults open on
  // desktop and collapsed on a phone so the track table fills the full-screen panel.
  const [navOpen, setNavOpen] = useState(() => {
    const saved = localStorage.getItem("htl:libNav");
    if (saved != null) return saved === "1";
    return window.innerWidth >= 769;
  });
  useEffect(() => {
    try {
      localStorage.setItem("htl:libNav", navOpen ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [navOpen]);
  // ★ THE ENCODER'S SOURCE MODE SHOWS THE SOURCES. Pressing the browse encoder moves the cursor to
  // the sidebar, but a collapsed sidebar (a phone's default, or one the user hid) left that mode
  // invisible: the encoder now changed sources nobody could see. Entering source mode opens the
  // sidebar; leaving it on a narrow library (where the sidebar covers the tracks) closes it again,
  // the same rule as a tap on a source (see the aside's onClick). Transitions only, never on mount.
  const prevSourceNav = useRef(sourceNav);
  const libDivRef = useRef<HTMLDivElement>(null);
  // The library's last measured width, kept after it unmounts: the select-button HOLD undoes its
  // press's flip AND closes the panel in one go, so the side-change below runs with no element to
  // measure. Read as "wide", a phone reopened on its tracks with the sources drawer still over them.
  const libW = useRef<number | null>(null);
  useEffect(() => {
    const el = libDivRef.current;
    if (!open || !el) return;
    libW.current = el.clientWidth;
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => (libW.current = el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (libDivRef.current?.clientWidth ?? 9999) >= 640) return;
      e.preventDefault(); // claimed: App's Escape (escapeKey.ts) leaves the Library open
      setNavOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [navOpen]);
  useEffect(() => {
    if (prevSourceNav.current === sourceNav) return;
    prevSourceNav.current = sourceNav;
    setNavOpen((nav) => drawerAfterSide(sourceNav, nav, libDivRef.current?.clientWidth ?? libW.current));
    // Back on the tracks, the cursor row is on screen. The list may have been (re)mounted while the
    // drawer was over it (a source picked with the encoder), and on a phone the drawer changes the
    // list's height, so the spot restored then can sit under the bottom edge once it closes
    // (measured, libresumelab --phone: row 825-858 under a list ending at 844).
    if (!sourceNav) requestAnimationFrame(() => activeTableRef.current?.revealCursor());
  }, [sourceNav]);
  // Collapsible sidebar sections (PLAYLISTS / MY YOUTUBE / MY SPOTIFY / MY TIDAL) — the
  // header row toggles; persisted so a tidied sidebar stays tidied across reloads.
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => {
    try {
      return new Set<string>(JSON.parse(localStorage.getItem("htl:libSections") || "[]"));
    } catch {
      return new Set<string>();
    }
  });
  const toggleSection = (key: string) =>
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      try {
        localStorage.setItem("htl:libSections", JSON.stringify([...next]));
      } catch {
        /* ignore */
      }
      return next;
    });
  // A section header that doubles as a collapse toggle (caret + label), keeping its
  // optional action button (＋ new / ⟳ refresh) on the right.
  const sectionHead = (key: string, label: string, action?: ReactNode) => (
    <div className="lib-section">
      <button
        className="lib-section-toggle"
        onClick={() => toggleSection(key)}
        aria-expanded={!collapsedSections.has(key)}
        title={collapsedSections.has(key) ? "Expand" : "Collapse"}
      >
        <span className="lib-section-caret" aria-hidden="true">{collapsedSections.has(key) ? "▸" : "▾"}</span>
        <span>{label}</span>
      </button>
      {action}
    </div>
  );
  const [syncOpen, setSyncOpen] = useState(persistedView?.sync === true);
  // Picking any library view (Collection / Community / a playlist) exits the Sync
  // subsection — they share the main content area. SKIP the mount run, or it would wipe
  // the Search/Sync tab we just restored from localStorage.
  const viewMounted = useRef(false);
  useEffect(() => {
    if (!viewMounted.current) {
      viewMounted.current = true;
      return;
    }
    setSyncOpen(false);
    setSearchView(false);
  }, [view]);
  // Remember the open tab across reloads (view + which overlay, if any).
  useEffect(() => {
    try {
      localStorage.setItem("htl:libView", JSON.stringify({ view, search: searchView, sync: syncOpen }));
    } catch {
      /* ignore */
    }
  }, [view, searchView, syncOpen]);
  // Playlist import / re-sync engine (owns the importing/importMsg status).
  // A manual ⇄ that would remove tracks the source dropped lists them and asks first. The question
  // is answered "keep" if the library closes under it — never left hanging with the re-sync waiting.
  const pendingConfirm = useRef<((v: boolean) => void) | null>(null);
  useEffect(() => {
    if (!open) pendingConfirm.current?.(false);
  }, [open]);
  const confirmRemoval = (pl: Playlist, keys: string[]) =>
    new Promise<boolean>((resolve) => {
      let done = false;
      const settle = (v: boolean) => {
        if (!done) {
          done = true;
          pendingConfirm.current = null;
          resolve(v);
        }
      };
      pendingConfirm.current = settle;
      const names = keys.map((k) => {
        const t = library.collection.find((x) => trackKey(x) === k);
        return t ? `${t.title}${t.artist ? ` — ${t.artist}` : ""}` : k;
      });
      const shown = names.slice(0, 8).join("\n");
      setDialog({
        kind: "confirm",
        title: `Remove ${keys.length} from “${cleanPlaylistName(pl.name) || pl.name}”?`,
        message: `${serviceName(pl)} no longer has ${keys.length === 1 ? "this track" : "these tracks"}:\n${shown}${names.length > 8 ? `\n…and ${names.length - 8} more` : ""}\n\nKeep them and they stay here as your own.`,
        confirmLabel: "Remove",
        onConfirm: () => settle(true),
        onDismiss: () => settle(false),
      });
    });
  const { importing, syncingId, importMsg, msgFor, reviewOffer, importServicePlaylist, resyncPlaylist, resyncAll, ingestPlaylist, importPlaylistId, fileImport } =
    useLibraryImport(library, setView, confirmRemoval);
  // The Sync tab opened on one list to review its matches (a one-click import that missed songs).
  const [syncPreset, setSyncPreset] = useState<{ service: "spotify" | "tidal"; list: ServicePlaylist } | null>(null);
  useEffect(() => {
    if (!syncOpen) setSyncPreset(null); // leaving the tab ends the review; the Sync entry opens it fresh
  }, [syncOpen]);

  // Selecting any library section (Collection / Community / a playlist…) returns to the
  // song list by leaving every overlay view — the queue, Search, and Sync are all just
  // tabs now (no explicit "← Songs" button). We clear searchView/syncOpen HERE rather than
  // leaning on the [view] effect, because clicking the view you're already on (e.g.
  // Collection while Search overlays it) is a no-op setView → the effect never fires →
  // Search/Sync stay stuck. Callers that WANT search/sync set their flag true afterwards.
  const closeQueue = () => {
    if (auto?.queueOpen) auto.onToggleQueue();
    setSearchView(false);
    setSyncOpen(false);
  };

  // htl account (server session) — its Google connection is what reaches the
  // user's YouTube playlists.
  const [me, setMe] = useState<Me | null>(null);
  const ytConnected = !!me?.connections.includes("google");
  const spotifyConnected = !!me?.connections.includes("spotify");
  const tidalConnected = !!me?.connections.includes("tidal");
  // Signed out (the answer is in, and there is no user): the account's synced playlists are not shown.
  const signedOut = !!me && !me.user;
  // Provider playlist LISTS via the smart cache: shown instantly from the last result, only refetched
  // when stale (5 min) or when ⟳ forces it. Keyed by ACCOUNT as well as service, so one account's
  // lists never show under another's on a shared device.
  const acct = me?.user?.id ?? "anon";
  const ytSrc = usePlaylistSource<MyPlaylist>(`${acct}:youtube`, fetchMyPlaylists, ytConnected);
  const spotSrc = usePlaylistSource<ServicePlaylist>(`${acct}:spotify`, fetchSpotifyPlaylists, spotifyConnected);
  const tidalSrc = usePlaylistSource<ServicePlaylist>(`${acct}:tidal`, fetchTidalPlaylists, tidalConnected);
  const mine = ytSrc.items;
  const spotMine = spotSrc.items;
  const tidalMine = tidalSrc.items;
  const srcOf = (p: Playlist) => (p.sourceService === "spotify" ? spotSrc : p.sourceService === "tidal" ? tidalSrc : ytSrc);
  // Connected on paper, but the provider (or htl) says the sign-in is gone.
  const expiredFor = (p: Playlist) => srcOf(p).state === "expired";
  // ★ A SYNCED PLAYLIST WHOSE SERVICE IS GONE SAYS SO (operator, 2026-11-16: synced playlists "linger
  // even after the oauth connections to spotify and tidal have been severed … nothing warns
  // degradation"). They are local data and stay, by design; what was missing is the warning. An
  // orphan shows ⚠ where its re-sync was (re-sync cannot work without the connection), its section
  // says DISCONNECTED, and the row menu offers to keep it as a plain local playlist.
  const serviceName = (p: Playlist) => (p.sourceService === "spotify" ? "Spotify" : p.sourceService === "tidal" ? "TIDAL" : "YouTube");
  const serviceUp = (p: Playlist) =>
    (p.sourceService === "spotify" ? spotifyConnected : p.sourceService === "tidal" ? tidalConnected : ytConnected) && !expiredFor(p);
  // `me` unknown (signed out / still loading) is not "disconnected": no warning without an answer.
  const orphaned = (p: Playlist) => !!p.sourceListId && !!me?.user && !serviceUp(p);
  function keepLocal(p: Playlist) {
    setDialog({
      kind: "confirm",
      title: "Keep as a local playlist?",
      message: `“${cleanPlaylistName(p.name) || p.name}” stops syncing with ${serviceName(p)} and moves to Playlists. Its ${p.trackKeys.length} track${p.trackKeys.length === 1 ? "" : "s"} stay.`,
      confirmLabel: "Keep local",
      onConfirm: () => library.unlinkSource(p.id),
    });
  }

  // Every playlist ⇄ can re-sync now (linked, its service connected).
  const resyncable = library.playlists.filter((p) => !!p.sourceListId && !!me?.user && serviceUp(p));
  // ★ A DAILY REFRESH (operator, 2026-11-26: sync cleanup): the first time the library opens in a
  // session, linked playlists not synced in a day pull in what is new — additions only (an automatic
  // run never removes; the next ⇄ asks about anything the source dropped). Once per page load.
  const autoRefreshed = useRef(false);
  useEffect(() => {
    if (!open || !me?.user || autoRefreshed.current) return;
    autoRefreshed.current = true;
    // At most six a day, the longest-unsynced first: a dozen TIDAL lists back to back is exactly what
    // TIDAL throttles, and it left one stuck "Re-syncing…" in production.
    const stale = resyncable
      .filter((p) => Date.now() - (p.lastSynced ?? 0) > 24 * 3600_000)
      .sort((a, b) => (a.lastSynced ?? 0) - (b.lastSynced ?? 0))
      .slice(0, 6);
    if (stale.length) void resyncAll(stale, { auto: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, me?.user]);

  // First sign-in with an empty library: auto-open the Sync tab (import lives there now —
  // pick a connected service as the source, Library as the destination). Openable any time
  // from the sidebar's Sync entry.
  useEffect(() => {
    // Desktop only — a full-screen panel auto-popping on a phone reads as a freeze.
    if (me?.user && !isMobileDevice() && library.playlists.length === 0 && !localStorage.getItem("htl:wizardSeen")) {
      localStorage.setItem("htl:wizardSeen", "1");
      onOpenChange(true);
      setSearchView(false);
      setSyncOpen(true);
    }
  }, [me?.user, library.playlists.length, onOpenChange]);


  // The shared community pool (tracks already cached — load instantly, no resolve).
  const community = useCommunityPool(`${deckLoaded?.A ?? ""}|${deckLoaded?.B ?? ""}`);

  // SHIFT + LOAD's jump, handed to the table once the chosen source's table is mounted (the library
  // may have been closed, or the source just switched, which remounts the table).
  const revealPending = useRef<string | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  useEffect(() => {
    const vid = revealPending.current;
    const tbl = activeTableRef.current;
    if (!vid || !open || !tbl) return;
    revealPending.current = null;
    tbl.revealTrack(vid);
  }, [open, view, searchView, syncOpen, auto?.queueOpen, revealTick]);

  useEffect(() => {
    const load = () => void fetchMe().then(setMe);
    load();
    // Auth connect is a full-page redirect (it remounts + refetches on return), but a service can
    // also be connected/disconnected out-of-band — in Settings on this page, or in another tab — so
    // refresh the account whenever the tab regains visibility to keep MY SPOTIFY/TIDAL in step.
    const onVis = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // The not-yet-imported service playlists, split so the main list stays clean: ones you
  // OWN (importable) show inline; ones only SHARED with you (ownedByMe === false) — which
  // the provider's API blocks third-party apps from reading (a 403), so importing them
  // dead-ends — are tucked into a collapsed disclosure with how-to-fix guidance instead of
  // cluttering the list with rows that fail. (TIDAL doesn't report ownership, so its rows
  // are all treated as owned; its large-playlist failures are 429s, handled by retry.)
  // The Sync tab on one linked playlist's review.
  function openReview(p: Playlist) {
    if (!p.sourceListId || (p.sourceService !== "spotify" && p.sourceService !== "tidal")) return;
    closeQueue();
    setSyncPreset({ service: p.sourceService, list: { id: p.sourceListId, title: cleanPlaylistName(p.name) || p.name, count: p.trackKeys.length, thumbnail: null } });
    setSyncOpen(true);
  }

  // ★ THE STATUS GOES UNDER THE ROW YOU CLICKED (operator, 2026-11-26: sync cleanup): an import or
  // ⇄ re-sync reports in place, not at the foot of the sidebar; a one-click import that missed songs
  // offers their review right there.
  const statusUnder = (sourceListId: string | undefined) =>
    importMsg && sourceListId && msgFor === sourceListId ? (
      <div className="lib-import-msg is-inline" role="status">
        <span>{importMsg}</span>
        {reviewOffer && reviewOffer.list.id === sourceListId && (
          <button
            className="link-btn"
            onClick={() => {
              closeQueue();
              setSyncPreset(reviewOffer);
              setSyncOpen(true);
            }}
          >
            Review matches
          </button>
        )}
      </div>
    ) : null;

  // One service's section. Its head names the state: DISCONNECTED (no connection), SIGN-IN EXPIRED (a
  // connection the provider no longer honours — with Reconnect, and no stale lists under it).
  function serviceSection(
    svc: "youtube" | "spotify" | "tidal",
    label: string,
    connected: boolean,
    rows: Playlist[],
    src: PlaylistSource<MyPlaylist | ServicePlaylist>,
    connect: () => void,
  ) {
    const expired = src.state === "expired";
    if (!connected && rows.length === 0) return null;
    // Spotify / TIDAL browsing can fail for reasons the user cannot fix (Spotify's app review); with
    // nothing imported the section just stays away rather than showing a raw error.
    if (svc !== "youtube" && rows.length === 0 && src.state === "error") return null;
    const live = connected && !expired;
    const head = expired ? `My ${label} · expired` : !connected && me?.user && rows.length > 0 ? `My ${label} · disconnected` : `My ${label}`;
    const action = expired ? (
      <button className="lib-add lib-reconnect" onClick={connect}>
        Reconnect
      </button>
    ) : connected ? (
      <button
        className="lib-add lib-refresh"
        onClick={() => void src.refresh()}
        disabled={src.state === "loading"}
        title={`Refresh your ${label} playlists`}
        aria-label="Refresh playlists"
      >
        ⟳
      </button>
    ) : null;
    return (
      <>
        {sectionHead(svc, head, action)}
        {!collapsedSections.has(svc) && (
          <div className="lib-playlists">
            {rows.map(renderPlaylistItem)}
            {live && src.state === "loading" && <div className="lib-mine-msg">Loading…</div>}
            {live && svc === "youtube" && src.state === "error" && (
              <div className="lib-mine-msg lib-mine-err">Couldn’t load your YouTube playlists — tap ⟳ to retry.</div>
            )}
            {live && src.state === "idle" && svc === "youtube" &&
              (src.items as MyPlaylist[])
                .filter((p) => !library.playlists.some((pl) => pl.sourceListId === p.id))
                .map((p) => (
                  <Fragment key={p.id}>
                    <button
                      className="lib-nav small"
                      title={`Import “${p.title}” into your library`}
                      disabled={importing}
                      onClick={() => importPlaylistId(p.id, p.title)}
                    >
                      <span className="lib-nav-ico">▶</span>
                      <span className="lib-pl-name">{cleanPlaylistName(p.title) || p.title}</span>
                      {p.count > 0 && <span className="lib-count">{p.count}</span>}
                    </button>
                    {statusUnder(p.id)}
                  </Fragment>
                ))}
            {live && src.state === "idle" && svc !== "youtube" && renderImportList(svc, src.items as ServicePlaylist[])}
          </div>
        )}
      </>
    );
  }

  const renderImportList = (service: "spotify" | "tidal", mine: ServicePlaylist[]) => {
    // Playlists only SHARED with you are left out: the provider will not let apps read them, so an
    // import could only fail (operator, 2026-11-26: "just hide shared with if we cant read them").
    const owned = mine.filter((p) => p.ownedByMe !== false && !library.playlists.some((pl) => pl.sourceListId === p.id));
    const label = service === "tidal" ? "TIDAL" : "Spotify";
    const importBtn = (p: ServicePlaylist) => (
      <Fragment key={p.id}>
      <button
        className="lib-nav small"
        title={`Import “${p.title}” from ${label} (matches tracks to YouTube)`}
        disabled={importing}
        onClick={() => importServicePlaylist(service, p)}
      >
        <span className="lib-nav-ico">♫</span>
        <span className="lib-pl-name">{cleanPlaylistName(p.title) || p.title}</span>
        {p.count > 0 && <span className="lib-count">{p.count}</span>}
      </button>
      {statusUnder(p.id)}
      </Fragment>
    );
    return (
      <>
        {owned.map(importBtn)}

      </>
    );
  };

  // TWO maps, because there are two genuinely different questions here and one map answering
  // both is how the id spaces got tangled in the first place. `byVideoId` serves the LEGACY
  // drag-and-drop payload, which is an array of raw videoIds. `byKey` serves playlist
  // membership, which is trackKeys. They are not interchangeable.
  const byVideoId = useMemo(() => {
    const m = new Map<string, TrackMeta>();
    for (const t of library.collection) m.set(t.videoId, t);
    return m;
  }, [library.collection]);

  const byKey = useMemo(() => {
    const m = new Map<string, TrackMeta>();
    for (const t of library.collection) m.set(trackKey(t), t);
    return m;
  }, [library.collection]);

  // "Already in my collection?" — match on the canonical id so a community/search row
  // (bare id) lines up with a collection entry stored from a URL/other id form.
  const collectionIds = useMemo(
    () => new Set(library.collection.map((t) => canonicalVideoId(t.videoId) || t.videoId)),
    [library.collection],
  );
  const inCollection = (videoId: string) => collectionIds.has(canonicalVideoId(videoId) || videoId);

  const isPlaylist = typeof view === "object";
  const activePlaylistId = isPlaylist ? view.playlistId : null;

  // The ordered list of track SOURCES the encoder steps through in source-nav mode — the
  // same set the sidebar shows that drives the main table (Collection, Community, playlists).
  const sameView = (a: View, b: View) =>
    typeof a === "object" || typeof b === "object"
      ? typeof a === "object" && typeof b === "object" && a.playlistId === b.playlistId
      : a === b;
  const browseSources = useMemo<View[]>(
    () => ["collection", "community", ...library.playlists.map((p) => ({ playlistId: p.id }))],
    [library.playlists],
  );
  // Hardware browse surface. Rotate steps the track cursor — unless source-nav is armed
  // (after an encoder PRESS), where it cycles the source and swaps the table live. PRESS
  // toggles between the two (replacing the old open/close-library mapping).
  useImperativeHandle(
    ref,
    () => ({
      browse: (delta: number) => {
        onOpenChange(true); // a spin on a closed library opens it so the cursor is visible
        if (sourceNav) {
          // Cycle the sources IN SIDEBAR ORDER and apply each live; the main table re-mounts under
          // the cursor.
          // ★ QUEUE AND SEARCH ARE IN THE CYCLE (operator, 2026-11-03: "collection wont scrol
          // backwards"). The cycle used to start AT Collection, so turning back from it clamped and
          // did nothing, though the sidebar shows Queue and Search above it; and from either of
          // those the first turn jumped to Collection whichever way it went.
          type Src = "queue" | "search" | View;
          const order: Src[] = [...(auto ? (["queue"] as Src[]) : []), "search", ...browseSources];
          const cur: Src = auto?.queueOpen ? "queue" : searchView ? "search" : view;
          const i = order.findIndex((s) => (s === "queue" || s === "search" || cur === "queue" || cur === "search" ? s === cur : sameView(s as View, cur as View)));
          const next = order[Math.max(0, Math.min(order.length - 1, (i < 0 ? 0 : i) + (delta > 0 ? 1 : -1)))];
          setSyncOpen(false);
          if (next === "queue") {
            setSearchView(false);
            if (!auto?.queueOpen) auto?.onToggleQueue();
          } else if (next === "search") {
            if (auto?.queueOpen) auto.onToggleQueue();
            setSearchView(true);
          } else {
            if (auto?.queueOpen) auto.onToggleQueue();
            setSearchView(false);
            setView(next);
          }
        } else {
          activeTableRef.current?.moveCursor(delta);
        }
      },
      load: (deck: "A" | "B") => activeTableRef.current?.loadCursor(deck),
      // ★ THE SELECT BUTTON REMEMBERS WHERE YOU WERE (operator, 2026-11-17: "opening and closing the library
      // using the flx select button does not remember whether I was in the hamburger or the list screen
      // ... the long press breaks the flow"). A press on a CLOSED library only opens it, on whichever
      // side you left it; a press on an open one flips tracks <-> sources. A hold starts with a press, so
      // holdSelector undoes exactly what that press did before the hold closes the library: the side you
      // were on is kept for next time instead of being reset to the track list.
      // The rules themselves are lib/libraryResume.ts (selectorPress / selectorHold), tested there.
      toggleSourceNav: () => {
        // Functional updates: two detents of input in one frame must not both read one stale side.
        pressDid.current = selectorPress({ open, sourceNav }).did;
        if (pressDid.current === "opened") onOpenChange(true);
        else setSourceNav((v) => selectorPress({ open: true, sourceNav: v }).sourceNav);
      },
      holdSelector: () => {
        const did = pressDid.current;
        pressDid.current = null;
        setSourceNav((v) => selectorHold(v, did).sourceNav);
        return selectorHold(sourceNav, did).close;
      },
      // ★ SHIFT + LOAD = JUMP TO THE SONG ON THAT DECK (operator, 2026-11-18). The source is chosen by
      // lib/libraryResume.pickRevealSource; the table then puts the cursor on it (TrackTable
      // revealTrack, which waits for a list that is still mounting or loading).
      revealDeck: (deck: "A" | "B") => {
        onOpenChange(true);
        setSourceNav(false);
        const vid = deckLoaded?.[deck];
        if (!vid) return;
        const overlay = !!auto?.queueOpen || searchView || syncOpen;
        // An open Queue / Search showing the track: stay there.
        if (overlay && open && activeTableRef.current?.revealTrack(vid)) return;
        const same = (t: TrackMeta | undefined) => !!t && sameVid(t.videoId, vid);
        const inPlaylist = (p: Playlist) => p.trackKeys.some((k) => same(byKey.get(k)));
        const holds = (v: View) =>
          v === "collection" ? library.collection.some(same) : v === "community" ? community.some(same) : !!library.playlists.find((p) => p.id === v.playlistId && inPlaylist(p));
        const pick = pickRevealSource({
          inCurrent: !overlay && holds(view),
          inCollection: library.collection.some(same),
          playlistsWith: library.playlists.filter(inPlaylist).map((p) => p.id),
          inCommunity: community.some(same),
        });
        if (!pick) return;
        if (pick !== "current") {
          closeQueue();
          if (!sameView(pick, view)) setView(pick);
        }
        revealPending.current = vid;
        setRevealTick((n) => n + 1);
      },
      setSourceNav: (on: boolean) => {
        onOpenChange(true);
        setSourceNav(on);
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onOpenChange, open, sourceNav, browseSources, view, auto, searchView, syncOpen, deckLoaded, library, community, byKey],
  );

  const [dialog, setDialog] = useState<DialogState>(null);

  function createPlaylist() {
    setDialog({
      kind: "prompt",
      title: "New playlist",
      initial: "New playlist",
      submitLabel: "Create",
      onSubmit: (name) => setView({ playlistId: library.createPlaylist(name) }),
    });
  }

  // Lightweight refs for the per-track "add to playlist" menu in the table.
  const playlistRefs = library.playlists.map((p) => ({ id: p.id, name: p.name }));
  function createPlaylistWith(tracks: TrackMeta[]) {
    if (!tracks.length) return;
    setDialog({
      kind: "prompt",
      title: tracks.length > 1 ? `New playlist with ${tracks.length} tracks` : "New playlist",
      initial: "New playlist",
      submitLabel: "Create",
      onSubmit: (name) => {
        const id = library.createPlaylist(name);
        tracks.forEach((t) => library.addToPlaylist(id, t));
      },
    });
  }
  function renamePlaylist(id: string, current: string) {
    setDialog({
      kind: "prompt",
      title: "Rename playlist",
      initial: current,
      submitLabel: "Rename",
      onSubmit: (name) => name !== current && library.renamePlaylist(id, name),
    });
  }
  function deletePlaylist(id: string, name: string) {
    setDialog({
      kind: "confirm",
      title: "Delete playlist?",
      message: `“${name}” will be removed. Tracks stay in your collection.`,
      confirmLabel: "Delete",
      onConfirm: () => {
        library.deletePlaylist(id);
        if (activePlaylistId === id) setView("collection");
      },
    });
  }

  // Right-click / long-press menu for a sidebar playlist (rename / delete).
  const [plMenu, setPlMenu] = useState<{ x: number; y: number; id: string; name: string } | null>(null);
  const plLongPress = useRef<number | undefined>(undefined);
  const plSuppress = useRef(false); // a long-press opened the menu → swallow the click
  useEffect(() => {
    if (!plMenu) return;
    const close = () => setPlMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); /* claimed: the board's Escape (App/escapeKey.ts) leaves it alone */ 
      setPlMenu(null);
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [plMenu]);

  // Drag tracks from a table onto a sidebar playlist (or Collection) to file them.
  // `dragPl` is the highlighted drop target ("collection" or a playlist id).
  const [dragPl, setDragPl] = useState<string | null>(null);
  function droppedTracks(e: React.DragEvent): TrackMeta[] {
    const raw = e.dataTransfer.getData(TRACK_DND_MIME);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      // New payload = full metas; tolerate the legacy id-array payload too.
      if (Array.isArray(parsed) && typeof parsed[0] === "string") {
        return (parsed as string[]).map((id) => byVideoId.get(id)).filter((t): t is TrackMeta => !!t);
      }
      return (parsed as TrackMeta[]).filter((t) => t && t.videoId);
    } catch {
      return [];
    }
  }
  function dropOnPlaylist(e: React.DragEvent, playlistId: string) {
    e.preventDefault();
    setDragPl(null);
    for (const t of droppedTracks(e)) library.addToPlaylist(playlistId, t);
  }
  function dropOnCollection(e: React.DragEvent) {
    e.preventDefault();
    setDragPl(null);
    for (const t of droppedTracks(e)) library.addTrack(t);
  }

  // One sidebar playlist row — used for both the local PLAYLISTS section and the
  // synced playlists that live under their service section (MY YOUTUBE / …). Click =
  // view, right-click / long-press = rename·delete menu, and it's a drag drop-target.
  const renderPlaylistItem = (p: Playlist) => (
    <Fragment key={p.id}>
    <button
      className={`lib-nav small ${!auto?.queueOpen && activePlaylistId === p.id ? "active" : ""} ${dragPl === p.id ? "drag-over" : ""}`}
      onClick={() => {
        if (plSuppress.current) {
          plSuppress.current = false;
          return;
        }
        closeQueue();
        setView({ playlistId: p.id });
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        setPlMenu({ x: e.clientX, y: e.clientY, id: p.id, name: p.name });
      }}
      onTouchStart={(e) => {
        const touch = e.touches[0];
        plLongPress.current = window.setTimeout(() => {
          plSuppress.current = true;
          setPlMenu({ x: touch.clientX, y: touch.clientY, id: p.id, name: p.name });
        }, 480);
      }}
      onTouchEnd={() => clearTimeout(plLongPress.current)}
      onTouchMove={() => clearTimeout(plLongPress.current)}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(TRACK_DND_MIME)) {
          e.preventDefault();
          setDragPl(p.id);
        }
      }}
      onDragLeave={() => setDragPl((d) => (d === p.id ? null : d))}
      onDrop={(e) => dropOnPlaylist(e, p.id)}
    >
      <span className="lib-nav-ico">🎵</span>
      <span
        className="lib-pl-name"
        title={`${p.name} — double-click to rename`}
        onDoubleClick={(e) => {
          e.stopPropagation();
          renamePlaylist(p.id, p.name);
        }}
      >
        {cleanPlaylistName(p.name) || p.name}
      </span>
      {p.sourceListId && orphaned(p) && (
        <span
          className="lib-pl-src orphan"
          role="button"
          tabIndex={0}
          aria-label={`${serviceName(p)} disconnected`}
          title={`${serviceName(p)} ${expiredFor(p) ? "sign-in has expired" : "is disconnected"}: this is the copy saved when it last synced${p.lastSynced ? ` (${new Date(p.lastSynced).toLocaleString()})` : ""}. Reconnect ${serviceName(p)} to re-sync, or tap to keep it as a local playlist.`}
          onClick={(e) => {
            e.stopPropagation();
            keepLocal(p);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              keepLocal(p);
            }
          }}
        >
          ⚠
        </span>
      )}
      {/* Songs the last import / re-sync could not find on YouTube: tap to review them. */}
      {p.sourceListId && !orphaned(p) && (p.sourceService === "spotify" || p.sourceService === "tidal") && (p.missing ?? 0) > 0 && (
        <span
          className="lib-pl-miss"
          role="button"
          tabIndex={0}
          aria-label={`${p.missing} without a match — review`}
          title={`${p.missing} song${p.missing === 1 ? "" : "s"} from ${serviceName(p)} had no YouTube match — tap to review and pick one`}
          onClick={(e) => {
            e.stopPropagation();
            openReview(p);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              openReview(p);
            }
          }}
        >
          {p.missing}
        </span>
      )}
      {p.sourceListId && !orphaned(p) && (
        <span
          className="lib-pl-src"
          role="button"
          tabIndex={0}
          aria-label="Re-sync from source"
          title={`Re-sync from ${p.sourceService === "spotify" ? "Spotify" : p.sourceService === "tidal" ? "TIDAL" : "YouTube"}${p.lastSynced ? ` — last synced ${new Date(p.lastSynced).toLocaleString()}` : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            void resyncPlaylist(p);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              void resyncPlaylist(p);
            }
          }}
        >
          {syncingId === p.id ? "⟳" : "⇄"}
        </span>
      )}
      <span className="lib-count">{p.trackKeys.length}</span>
      <span
        className="lib-del"
        role="button"
        tabIndex={0}
        aria-label={`Delete playlist ${p.name}`}
        onClick={(e) => {
          e.stopPropagation();
          deletePlaylist(p.id, p.name);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            deletePlaylist(p.id, p.name);
          }
        }}
      >
        ✕
      </span>
    </button>
    {statusUnder(p.sourceListId)}
    </Fragment>
  );
  // Local playlists split by where they belong: untethered ones in PLAYLISTS, ones
  // synced to a service under that service's section. (Only YouTube sources exist
  // today; Spotify/Tidal sections slot in here when those imports land.)
  const localPlaylists = library.playlists.filter((p) => !p.sourceListId);
  const youtubePlaylists = library.playlists.filter(
    (p) => p.sourceListId && p.sourceService !== "spotify" && p.sourceService !== "tidal",
  );
  const spotifyPlaylists = library.playlists.filter((p) => p.sourceService === "spotify");
  const tidalPlaylists = library.playlists.filter((p) => p.sourceService === "tidal");
  // Source list ids that have a row in the sidebar right now (statusUnder can show under them).
  const statusRows = new Set<string>([
    ...library.playlists.flatMap((p) => (p.sourceListId ? [p.sourceListId] : [])),
    ...(ytConnected ? mine.map((p) => p.id) : []),
    ...(spotifyConnected ? spotMine.map((p) => p.id) : []),
    ...(tidalConnected ? tidalMine.map((p) => p.id) : []),
  ]);

  // Header label for the current view: name + where it's "from".
  const headInfo: { name: string; from: string | null } = (() => {
    // The exclusive views come first: the header read "Collection" while the Queue, Search or Sync
    // filled the content area, because it only ever looked at the table view underneath them.
    if (auto?.queueOpen) return { name: "Queue", from: null };
    if (searchView) return { name: "Search", from: "YouTube" };
    if (syncOpen && me?.user) return { name: "Sync", from: null }; // signed out, the tab shows the Collection
    if (view === "collection") return { name: "Collection", from: null };
    if (view === "community") return { name: "Community", from: "shared pool" };
    const p = library.playlists.find((pl) => pl.id === activePlaylistId);
    if (!p) return { name: "Playlist", from: null };
    const from =
      p.sourceService === "spotify"
        ? "Spotify"
        : p.sourceService === "tidal"
          ? "TIDAL"
          : p.sourceListId
            ? "YouTube"
            : "local playlist";
    return { name: cleanPlaylistName(p.name) || p.name, from };
  })();

  return (
    <ToolbarHostContext.Provider value={toolsHost}>
      {open && (
        <div
          className={`modal-backdrop dock-${dockMode} ${passthrough ? "drag-passthrough" : ""}`}
          style={{ zIndex }}
          onPointerDown={() => onOpenChange(false)}
        >
          <DockPlacementResizer mode={dockMode} />
          <div ref={panelRef} className="panel lib-panel" onPointerDown={(e) => e.stopPropagation()}>
            {dockMode === "center" && <CenterResizeHandles panelKey="library" />}
            <div className={`settings-head lib-head-row ${navOpen ? "nav-open" : ""}`}>
              {/* (AUTO moved to the chin, beside the Library button — App.tsx `chin-auto`.) */}
              {/* The title text IS the sidebar toggle (no separate ☰): tap it to open/close
                  the sections menu. A caret marks it as a disclosure. */}
              <button
                className={`lib-head lib-head-toggle ${navOpen ? "on" : ""}`}
                onClick={() => setNavOpen((v) => !v)}
                aria-pressed={navOpen}
                aria-label={navOpen ? "Hide sections" : "Show sections"}
                title={navOpen ? "Hide sections" : "Show sections"}
              >
                {/* ☰ on a narrow library (CSS: the head row's container query), where the sections are
                    a drawer over the list rather than a column beside it. */}
                <span className="lib-head-burger" aria-hidden="true">☰</span>
                <span className="lib-head-caret" aria-hidden="true">{navOpen ? "▾" : "▸"}</span>
                <span className="lib-head-name" title={headInfo.name}>
                  {headInfo.name}
                </span>
              </button>
              {/* The visible table's filter / search field and chips land here (ToolbarHostContext). */}
              <div className="lib-head-tools" ref={setToolsHost} />
              {/* ROWS −/＋ up here, on the title line (operator, 2026-11-04): one row size for every
                  table in the Library, so it belongs to the Library, not to each table's toolbar. */}
              <RowsStepper />
              {/* No ✕: the Library is a dock you close with its chin button (this matches
                  Settings/Profile/Session + the embedded tabs — exit by opening another). */}
            </div>
            <div ref={libDivRef} className={`library ${navOpen ? "" : "nav-collapsed"}`}>
            {navOpen && (
            <>
            {/* ★ NARROW: THE SECTIONS ARE A DRAWER OVER THE LIST (operator, 2026-11-10: "the left
                slide over can take over the screen or float over the playlist"). Beside the list on a
                phone it held ~40% of the width for good and crushed the table to Title/Artist/Time.
                Below 640 px (a container query on .library, so a narrow desktop dock behaves the same)
                the sidebar floats over the list with this scrim behind it; a tap on the scrim, a pick
                (the aside's onClick below) or Escape closes it. Hidden by CSS when wide. */}
            <div className="lib-scrim" aria-hidden="true" onClick={() => setNavOpen(false)} />
            <aside
              className={`lib-sidebar ${sourceNav ? "source-nav" : ""}`}
              // ★ ON A NARROW LIBRARY, PICKING A SOURCE CLOSES THE SIDEBAR. Open beside the table on a
              // phone it left the tracks ~160px wide, titles cut to "I Wan…" and the toolbar and Time
              // column off the right edge, and nothing closed it again but the caret. Same rule as
              // the Settings menu: below the width where both fit, a pick is a navigation. Measured
              // on the library itself, so a narrow desktop dock behaves the same as a phone.
              // BUBBLE phase, not capture: closing in capture unmounted the button before its own
              // onClick ran (React flushes the discrete update between the two), so the pick was lost.
              onClick={(e) => {
                const item = (e.target as HTMLElement).closest(".lib-nav");
                if (!item || (e.target as HTMLElement).closest("button.lib-add, .lib-section-toggle")) return;
                const lib = e.currentTarget.closest(".library") as HTMLElement | null;
                if (lib && lib.clientWidth < 640) setNavOpen(false);
              }}
            >
        {auto && (
          <button
            className={`lib-nav lib-queue-nav ${auto.queueOpen ? "active" : ""}`}
            onClick={() => {
              // Opening the Queue must leave the other exclusive views, or two nav rows
              // light up at once (the double-select bug): Search/Sync stay "active" while
              // the queue takes over the content area.
              if (!auto.queueOpen) {
                setSearchView(false);
                setSyncOpen(false);
              }
              auto.onToggleQueue();
            }}
            aria-pressed={auto.queueOpen}
          >
            <span className="lib-nav-ico">☰</span> Queue
            {auto.queueCount ? <span className="lib-count">{auto.queueCount}</span> : null}
          </button>
        )}
        <button
          className={`lib-nav lib-search-nav ${searchView && !auto?.queueOpen ? "active" : ""}`}
          onClick={() => {
            closeQueue();
            setSyncOpen(false);
            setSearchView(true);
          }}
        >
          <span className="lib-nav-ico">🔍</span> Search
        </button>
        <button
          className={`lib-nav ${view === "collection" && !searchView && !syncOpen && !auto?.queueOpen ? "active" : ""} ${dragPl === "collection" ? "drag-over" : ""}`}
          onClick={() => {
            closeQueue();
            setView("collection");
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes(TRACK_DND_MIME)) {
              e.preventDefault();
              setDragPl("collection");
            }
          }}
          onDragLeave={() => setDragPl((d) => (d === "collection" ? null : d))}
          onDrop={dropOnCollection}
        >
          <span className="lib-nav-ico">💿</span> Collection
          <span className="lib-count">{library.collection.length}</span>
        </button>
        <button
          className={`lib-nav ${view === "community" && !searchView && !syncOpen && !auto?.queueOpen ? "active" : ""}`}
          onClick={() => {
            closeQueue();
            setView("community");
          }}
        >
          <span className="lib-nav-ico">🌐</span> Community
          {community.length > 0 && <span className="lib-count">{community.length}</span>}
        </button>
        {me?.user && (
          <button
            className={`lib-nav lib-sync-nav ${syncOpen ? "active" : ""}`}
            onClick={() => {
              closeQueue();
              setSyncPreset(null);
              setSyncOpen(true);
            }}
          >
            <span className="lib-nav-ico">⇄</span> Sync
          </button>
        )}

        {sectionHead(
          "local",
          "Playlists",
          <button className="lib-add" onClick={createPlaylist} aria-label="New playlist">
            +
          </button>,
        )}
        {!collapsedSections.has("local") && (
          <div className="lib-playlists">
            {localPlaylists.length === 0 && <div className="lib-mine-msg">No local playlists yet.</div>}
            {localPlaylists.map(renderPlaylistItem)}
          </div>
        )}

        {/* MY YOUTUBE / MY SPOTIFY / MY TIDAL: the playlists synced from each service (local copies),
            then that account's other playlists to import. Signed out, none of it shows. */}
        {signedOut
          ? library.playlists.some((p) => p.sourceListId) && <div className="lib-mine-msg lib-signin-note">Sign in to see your synced playlists.</div>
          : me && (
              <>
                {serviceSection("youtube", "YouTube", ytConnected, youtubePlaylists, ytSrc, startGoogleSignIn)}
                {serviceSection("spotify", "Spotify", spotifyConnected, spotifyPlaylists, spotSrc, startSpotifyConnect)}
                {serviceSection("tidal", "TIDAL", tidalConnected, tidalPlaylists, tidalSrc, startTidalConnect)}
              </>
            )}

        {/* Only when no row on screen owns the status (a pasted list, a collapsed section). */}
        {importMsg && !(msgFor && statusRows.has(msgFor)) && <div className="lib-import-msg">{importMsg}</div>}
      </aside>

      {/* The Library's OWN sidebar splitter, which is not the dock handle and so was not covered
          by DockPlacementResizer returning null for a sheet. Measured inside a rendered sheet it
          was a 5px-wide, 987px-tall strip sitting in the middle of the screen — an invisible
          full-height touch target on a device with no cursor to see it with. On a phone the
          sidebar is a drawer you open with ☰, not a split you drag. */}
      {/* Sideways a phone has the width for a split, so the sidebar resizes there too (operator, 2026-11-17:
          "let the hamburger be resizable on mobile horizontal"); its grip is finger-sized (library.css). */}
      {(isResizable(dockMode) || landscapePhone) && (
        <DockResizer varName="--lib-side-w" measure="prev" min={150} max={340} rangeVars={["--lib-side-min", "--lib-side-max"]} />
      )}
      </>
      )}

      <div className="lib-main">
        {auto?.queueOpen ? (
          // The auto-mix queue takes over the song-list area (embedded, not floating).
          <MixQueuePanel
            embedded
            tableRef={activeTableRef}
            queue={auto.queue}
            status={auto.status}
            mirror={auto.mirror}
            edit={auto.edit}
            canEdit={auto.canEdit}
            library={library}
            onLoad={onLoad}
            deckLoaded={deckLoaded}
            deckColors={deckColors}
            canAuto={auto.canAuto}
            onToggleAuto={auto.onToggle}
            onMixNow={auto.onMixNow}
            onSkip={auto.onSkip}
            onHold={auto.onHold}
            onClose={auto.onToggleQueue}
            playlists={playlistRefs}
            onAddToPlaylist={library.addToPlaylist}
            onCreatePlaylistWith={createPlaylistWith}
            onAddToCollection={library.addTrack}
            inCollection={inCollection}
          />
        ) : searchView ? (
          // Search baked into the library: the Explorer (its own search bar + results)
          // takes over the content area — no separate dock anymore.
          <Explorer
            tableRef={activeTableRef}
            onLoad={onLoad}
            onQueue={queueAdd}
            onQueueNext={queueNext}
            onAdd={library.addTrack}
            inCollection={inCollection}
            deckLoaded={deckLoaded}
            deckColors={deckColors}
            onIngestPlaylist={async (listId) => {
              await ingestPlaylist(listId, "Imported playlist");
              setSearchView(false); // jump to the freshly imported playlist
            }}
            playlists={playlistRefs}
            onAddToPlaylist={library.addToPlaylist}
            onCreatePlaylistWith={createPlaylistWith}
            autoRun={searchSeed}
            onAutoRan={() => setSearchSeed(null)}
          />
        ) : syncOpen && me?.user ? (
          // Sync is a SUBSECTION of the library — it takes over this content area
          // (embedded, no separate modal) so the top chin stays clean. Import lives here
          // too: pick a connected service as the source and "Library" as the destination.
          <SyncPanel
            key={syncPreset ? `review:${syncPreset.list.id}` : "sync"}
            preset={syncPreset ?? undefined}
            embedded
            me={me}
            library={library}
            onClose={() => setSyncOpen(false)}
            onImport={fileImport}
            linkedCount={resyncable.length}
            onResyncAll={() => void resyncAll(resyncable)}
            resyncBusy={importing}
            onOpenPlaylist={(id) => {
              closeQueue();
              setView({ playlistId: id });
            }}
          />
        ) : (
        <>
        {view === "collection" && (
          <TrackTable
            ref={activeTableRef}
            tracks={library.collection.map(withCached)}
            onLoad={onLoad}
            onQueue={queueAdd}
            onQueueNext={queueNext}
            onRemove={library.removeTrack}
            removeTitle="Remove from collection"
            emptyHint="Your collection is empty. Find tracks in Search, then add them with +."
            emptyAction={{ label: "Search for tracks", onClick: openSearch }}
            onSearchEverywhere={searchEverywhere}
            loadedIds={loadedIds}
            deckLoaded={deckLoaded}
            deckColors={deckColors}
            playlists={playlistRefs}
            onAddToPlaylist={library.addToPlaylist}
            onCreatePlaylistWith={createPlaylistWith}
            cacheFilter
            searchPlaceholder="Filter collection…"
            stateKey="collection"
            collapseVersions
          />
        )}
        {view === "community" && (
          <TrackTable
            ref={activeTableRef}
            tracks={community.map(withCached)}
            onLoad={onLoad}
            onQueue={queueAdd}
            onQueueNext={queueNext}
            emptyHint="No community tracks yet — they appear here as people load and cache songs. (Production only.)"
            loadedIds={loadedIds}
            deckLoaded={deckLoaded}
            deckColors={deckColors}
            playlists={playlistRefs}
            onAddToPlaylist={library.addToPlaylist}
            onCreatePlaylistWith={createPlaylistWith}
            onAddToCollection={library.addTrack}
            inCollection={inCollection}
            cacheFilter
            searchPlaceholder="Filter community…"
            hideVersionsChip
            onSearchEverywhere={searchEverywhere}
            stateKey="community"
            // The shared pool is where one song piles up as a Topic, a video and three lyric uploads.
            collapseVersions
          />
        )}
        {isPlaylist &&
          (() => {
            const pl = library.playlists.find((p) => p.id === activePlaylistId);
            if (!pl) return <div className="lib-empty">Playlist not found.</div>;
            const tracks = pl.trackKeys
              .map((k) => byKey.get(k))
              .filter((t): t is TrackMeta => t !== undefined)
              .map(withCached);
            return (
              <TrackTable
                ref={activeTableRef}
                tracks={tracks}
                onLoad={onLoad}
                onQueue={queueAdd}
                onQueueNext={queueNext}
                // TrackTable's row identity IS the trackKey now, so this hands membership the
                // exact string it stores — no translation, and no boundary left to get wrong.
                // The row hands over the track; membership takes its trackKey. Each side names the
                // identity it wants instead of agreeing on an untyped string in the middle.
                onRemove={(t) => library.removeFromPlaylist(pl.id, trackKey(t), { byUser: true })}
                removeTitle="Remove from playlist"
                emptyHint="Empty playlist. Add tracks from Search or your Collection."
                emptyAction={{ label: "Search for tracks", onClick: openSearch }}
                onSearchEverywhere={searchEverywhere}
                loadedIds={loadedIds}
                deckLoaded={deckLoaded}
                deckColors={deckColors}
                playlists={playlistRefs.filter((p) => p.id !== pl.id)}
                onAddToPlaylist={library.addToPlaylist}
                onCreatePlaylistWith={createPlaylistWith}
                // The same toolbar as Collection and Community (operator, 2026-11-05: "inconsistent
                // presentation across menus, from collection/community to playlist").
                cacheFilter
                searchPlaceholder={`Filter ${pl.name}…`}
                // Per PLAYLIST, not one shared "playlist" key: two playlists are different lists of
                // different lengths, so one's scroll position restored into the other lands
                // somewhere arbitrary. A deleted playlist leaves a dead key, which costs a few
                // bytes and can mislead nothing — its own view is the only reader.
                stateKey={`pl:${pl.id}`}
                collapseVersions
                // Remount on a playlist switch, so the table reads ITS key rather than carrying the
                // previous playlist's restored state into a list it does not describe.
                key={pl.id}
              />
            );
          })()}
        </>
        )}
            </div>
          </div>
          </div>
        </div>
      )}

      {/* The playlist menu speaks the fleet-wide glyph grammar: the head NAMES what you
          right-clicked and the acts are the same two verbs they are everywhere else — ✎ rename,
          ✕ delete. Spelled out as rows they were wider than the menu holding them. */}
      {/* ★ ABOVE THE LIBRARY IT WAS OPENED FROM (operator, 2026-11-16: playlists "cannot be removed or
          edited"). The menu's own tier is z 41 and the Library dock is 61 and up (panelZIndex), so the
          menu opened BEHIND the panel: invisible, unclickable, rename and delete unreachable (measured:
          the element on top at the menu's centre was the sidebar). The layer takes the Library's own
          z + 1, whatever order the docks are in. */}
      {plMenu && (
        <div className="lib-menu-layer" style={{ zIndex: (zIndex ?? 50) + 1 /* 50: .modal-backdrop's own default */ }}>
        <Menu
          sheet
          x={plMenu.x}
          y={plMenu.y}
          head={plMenu.name}
          onClose={() => setPlMenu(null)}
          acts={[
            {
              glyph: "✎",
              title: "Rename playlist",
              onClick: () => {
                renamePlaylist(plMenu.id, plMenu.name);
                setPlMenu(null);
              },
            },
            ...(() => {
              const pl = library.playlists.find((x) => x.id === plMenu.id);
              return pl?.sourceListId
                ? [
                    // A wrong match is fixed by picking the right version in review (the new pick
                    // replaces the old video); removing the track from the list also keeps it out.
                    ...((pl.sourceService === "spotify" || pl.sourceService === "tidal") && !orphaned(pl)
                      ? [
                          {
                            glyph: "⇄",
                            title: "Review matches (fix a wrong version)",
                            onClick: () => {
                              openReview(pl);
                              setPlMenu(null);
                            },
                          },
                        ]
                      : []),
                    {
                      glyph: "⤓",
                      title: `Keep as a local playlist (stop syncing with ${serviceName(pl)})`,
                      onClick: () => {
                        keepLocal(pl);
                        setPlMenu(null);
                      },
                    },
                  ]
                : [];
            })(),
            {
              glyph: "✕",
              title: "Delete playlist",
              danger: true,
              onClick: () => {
                deletePlaylist(plMenu.id, plMenu.name);
                setPlMenu(null);
              },
            },
          ]}
        >
          {null}
        </Menu>
        </div>
      )}
      {/* The rename / new-playlist prompt and the delete / keep-local confirm ride the same layer: a
          dialog's own backdrop is z 50, under the Library, so a ✕ on a playlist opened its "Delete
          playlist?" BEHIND the panel, where it could be neither seen nor answered (operator,
          2026-11-16: playlists "cannot be removed or edited"). */}
      {dialog && (
        <div className="lib-menu-layer" style={{ zIndex: (zIndex ?? 50) + 2 }}>
          {dialog.kind === "prompt" && (
            <PromptModal
              title={dialog.title}
              initial={dialog.initial}
              submitLabel={dialog.submitLabel}
              onSubmit={dialog.onSubmit}
              onClose={() => setDialog(null)}
            />
          )}
          {dialog.kind === "confirm" && (
            <ConfirmModal
              title={dialog.title}
              message={dialog.message}
              confirmLabel={dialog.confirmLabel}
              onConfirm={dialog.onConfirm}
              onClose={() => {
                dialog.onDismiss?.();
                setDialog(null);
              }}
            />
          )}
        </div>
      )}
    </ToolbarHostContext.Provider>
  );
});

