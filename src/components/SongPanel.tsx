import { useEffect, useReducer, useRef, useState } from "react";
import type { AudioEngine } from "@htl";
import { ticksPerBar } from "@htl/clock/songClock";
import { blockPhase } from "@htl/studio/block";
import { type BlockCopy, naturalTicks } from "@htl/studio/studio";
import { peakColumns } from "@htl/studio/peaks";
import { PPQ } from "@htl/clock/songClock";
import { type BoardPad, type KitPad, type LaneMix, type LaneOut, MAX_LANE_GAIN } from "@htl/studio/arrangement";
import { HitGrid } from "./HitGrid";
import { WarpEditor } from "./WarpEditor";
import { SoundShelf } from "./SoundShelf";
import { SongMenu } from "./SongMenu";
import { KitPads } from "./KitPads";
import { SampleEditor } from "./SampleEditor";
import { padLabel } from "./HitGrid";
import type { SourceRef } from "@htl/studio/source";
import { setKitBank, useKitBank } from "@htl/state/kitBank";
import { addToLibrary, type LibrarySound, listLibrary, removeSound } from "@htl/studio/library";
import { CenterResizeHandles, DockPlacementResizer, panelZIndex, useCenterZIndex } from "./DockResizer";
import type { PanelKey, PanelPlacement } from "@htl";

const STEMS = ["drums", "bass", "vocals", "other"] as const;
const NO_STEMS: Record<"A" | "B", { name: (typeof STEMS)[number]; on: boolean }[] | null> = { A: null, B: null };
import { shelfClip, type ShelfItem, stemsPhrase } from "@htl/studio/shelf";
import { TempoRow } from "./TempoRow";
import { warpPieces } from "@htl/studio/warp";
import { AutomationLane } from "./AutomationLane";
import { QUANTS, SessionGrid } from "./SessionGrid";
import { boxSelect, groupSpan, laneDelta, minLength, moveDelta, snap, SNAP_MODES, type SnapMode, snapTicks, songKey, trimLeft, trimRight } from "./songEdit";

// THE SONG PANEL — studio mode's timeline (docs/daw-layer.md §3.2). Lanes of blocks on a bar grid, a
// transport, a playhead. Everything it changes goes through engine.studio's edit methods, which are
// what put the edit on the wire (studio/songWire.ts): this panel has no state of its own beyond what is
// selected and how it is VIEWED, so every board in the room shows the same song. It only READS the
// clock (§3.0): the playhead is drawn from the song position each frame, never pushed into anything.
//
// ★ ROOM TO WORK (operator, 2026-12-01: "there is not enough space to work a song inside the little
// pop up"). The sheet RESIZES from its top edge (a thin strip up to nearly the whole screen, the decks
// still reachable above it, since their pads are what you slice and send), MAXIMIZES with one press, and
// ZOOMS horizontally (whole-song overview ↔ a few bars in detail; also Ctrl/⌘ + wheel). Size, zoom and
// snap are this device's view, not the song, so they live in localStorage and never cross the room.
//
// ★ EDITING LIKE ABLETON'S ARRANGEMENT (operator, 2026-12-01: "more like an ableton timeline than a
// haphazard pad arranger"). Clips have EDGES: the right edge sets the length (a loop repeats to fill
// it), the left edge trims or extends while the content stays put on the grid. Everything SNAPS to a
// grid that follows the zoom (or a fixed one). Click selects, Shift/Ctrl-click adds, dragging on empty
// timeline draws a selection box; dragging a selection moves it — across tracks too — and Ctrl/⌘-drag
// COPIES it. Keys: Space play/stop · ⌫ delete · Ctrl/⌘ D duplicate · C/X/V copy/cut/paste · A all ·
// Z undo · Shift+Z/Y redo · ←/→ nudge (Shift: a bar) · Esc deselect.
//
// ★ THE KEYS ARE THE SONG'S ONLY WHILE IT HAS FOCUS. Space is the deck's play key everywhere else. The
// panel takes the keyboard when you click in it (its border lights) and gives it back when you click
// anywhere outside — so the decks never lose a key to a sheet you are not using.

const NAME_W_FULL = 196; // the track header (arm, name, mute/solo, level, pan), pinned while the timeline scrolls under it
const NAME_W_SIDE = 118; // in a SIDE dock: name and mute/solo only — the timeline needs the width
const LANE_H = 56;
const ZOOM_MIN = 12; // px per bar: a long song at a glance
const ZOOM_MAX = 320; // a few bars, beat-level detail
const EDGE_PX = 7; // how close to a clip's edge a press grabs the edge instead of the clip
/** Drag payload: what is being dropped onto the timeline ("capture" | "A" | "B" = that deck's loop). */
const DND = "application/x-htl-clip";

const load = (k: string, d: number) => {
  try {
    const v = Number(localStorage.getItem(k));
    return Number.isFinite(v) && v > 0 ? v : d;
  } catch {
    return d;
  }
};
const loadSnap = (): SnapMode => {
  try {
    const v = localStorage.getItem("htl:songSnap") as SnapMode | null;
    return v && SNAP_MODES.includes(v) ? v : "auto";
  } catch {
    return "auto";
  }
};
const save = (k: string, v: number | string) => {
  try {
    localStorage.setItem(k, typeof v === "number" ? String(Math.round(v)) : v);
  } catch {
    /* private mode: the view just isn't remembered */
  }
};

/** A gesture in progress on the timeline. */
type Drag =
  | { mode: "move" | "trimL" | "trimR"; id: string; x0: number; y0: number; moved: boolean; copy: boolean; toggle: boolean; rows: DOMRect[]; laneIdx0: number }
  | { mode: "box"; x0: number; y0: number; moved: boolean; add: boolean; rows: DOMRect[] };

/** What the gesture would do if released now — drawn, not yet written. */
interface Preview {
  dTicks: number;
  dLane: number;
  /** Per-block edge results for a trim: id → [start, length]. */
  trims?: Record<string, [number, number]>;
  copy?: boolean;
  box?: { x0: number; y0: number; x1: number; y1: number };
}

/**
 * An audio clip's waveform: one canvas across the clip, each repeat drawing the slice of the source it
 * plays (a trimmed clip draws only what it plays). Peaks come from this board's bake; none = no drawing.
 */
function ClipWave({ peaks, width, height, segs }: { peaks: Float32Array; width: number; height: number; segs: { x: number; w: number; from: number; to: number }[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify(segs);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(width * dpr));
    c.height = Math.max(1, Math.round(height * dpr));
    const g = c.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    g.fillStyle = getComputedStyle(c).color;
    const mid = height / 2;
    for (const s of segs) {
      const n = Math.max(1, Math.round(s.w));
      const cols = peakColumns(peaks, s.from, s.to, n);
      for (let i = 0; i < n; i++) {
        const h = Math.max(0.5, Math.min(1, cols[i]) * (height / 2 - 1));
        g.fillRect(s.x + (i * s.w) / n, mid - h, Math.max(1, s.w / n), h * 2);
      }
    }
  }, [peaks, width, height, key]);
  return <canvas ref={ref} className="song-wave" style={{ width, height }} />;
}

// ★ WATCH-ONLY BOARDS CANNOT EDIT. Song edits cross as deck-A gestures (songWire.ts), which the room
// drops from a board without control — but a dropped edit would still have applied HERE, and its newer
// stamp would then outrank every snapshot: that listener's song would stay diverged for good. So every
// edit (and export, pending the operator's call on whether a listener may export) checks `locked`.
export function SongPanel({
  engine,
  locked,
  onClose,
  dockMode = "bottom",
  panelOrder = [],
}: {
  engine: AudioEngine;
  locked: boolean;
  onClose: () => void;
  /** Where the song sits — the same placements as every other panel (Settings ▸ Controls ▸ Placement). */
  dockMode?: PanelPlacement;
  panelOrder?: PanelKey[];
}) {
  const studio = engine.studio;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [sel, setSel] = useState<string[]>([]);
  const [exporting, setExporting] = useState<string | null>(null); // null = idle; else a short status
  const [ppb, setPpb] = useState(() => load("htl:songZoom", 72)); // px per bar
  const nameWRef = useRef(0); // the track header's width, for the wheel-zoom anchor
  const [snapMode, setSnapMode] = useState<SnapMode>(loadSnap);
  const [active, setActive] = useState(false); // the song has the keyboard
  const NAME_W = dockMode === "left" || dockMode === "right" ? NAME_W_SIDE : NAME_W_FULL;
  nameWRef.current = NAME_W;
  const centerZ = useCenterZIndex(dockMode, true);
  const zIndex = panelZIndex(dockMode, "song", panelOrder, centerZ);
  const panel = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const recClip = useRef<HTMLDivElement>(null); // the clip growing while a take records
  const ppbRef = useRef(ppb);
  ppbRef.current = ppb;
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const clipboard = useRef<BlockCopy[] | null>(null);
  const braceDrag = useRef<{ mode: "start" | "end" | "new"; x0: number; moved: boolean; t0: number } | null>(null);
  const [bracePreview, setBracePreview] = useState<{ start: number; end: number } | null>(null);
  // What can be dropped in: CAPTURE (the phrase just played) and each deck's take loop. Polled in the
  // frame loop (they change on every pad hit — no push needed, and none re-renders the app).
  const [tray, setTray] = useState({ cap: 0, A: 0, B: 0, ov: "", arrRec: false, shelf: [] as ShelfItem[], stems: NO_STEMS });
  const [shelfOpen, setShelfOpen] = useState(() => load("htl:songShelf", 1) !== 0);
  const shelfFrame = useRef(0);
  // THE SOUND LIBRARY (account-native, studio/library.ts): null = signed out / not loaded.
  const [library, setLibrary] = useState<LibrarySound[] | null>(null);
  const reloadLibrary = () => void listLibrary().then(setLibrary);
  useEffect(reloadLibrary, []);
  const libItems: ShelfItem[] = (library ?? []).map((s) => ({ key: `lib:${s.id}`, deck: "A", label: s.name, name: s.tags.join(" · ") || stemsPhrase(s.source.stems) || "sound", source: s.source, srcBpm: s.srcBpm ?? 120 }));
  useEffect(() => save("htl:songShelf", shelfOpen ? 1 : 0), [shelfOpen]);
  // THE KIT (arrangement.ts — song data): the bank on show and which deck an empty pad grabs (this device's).
  const kit = studio.kit;
  const bank = useKitBank(); // shared with the decks' SMP pads (kitBank.ts)
  const [grabDeck, setGrabDeck] = useState<"A" | "B" | null>(null);
  /** A deck's grab as it is now: its loop (one hit, zoomed in), else its bar from the playhead. */
  const deckGrabItem = (d: "A" | "B") => {
    const all = engine.shelf?.() ?? [];
    return all.find((x) => x.key === `${d}:loop`) ?? all.find((x) => x.key === `${d}:bars:1`) ?? null;
  };
  const grabDecks = (["A", "B"] as const).filter((d) => tray.shelf.some((x) => x.deck === d && !x.key.startsWith("pad:")));
  // Unchosen: the deck with a loop set (you zoomed in on it), else the first with a track.
  const grabFrom = grabDeck && grabDecks.includes(grabDeck) ? grabDeck : (grabDecks.find((d) => tray.shelf.some((x) => x.key === `${d}:loop`)) ?? grabDecks[0] ?? null);
  /** Where a track can play: the song bus, each deck's channel, and each of a deck's rack chains. */
  const laneOuts = () => {
    const out: { value: string; label: string }[] = [{ value: "master", label: "Output: Song" }];
    for (const d of ["A", "B"] as const) {
      out.push({ value: d, label: `Output: Deck ${d} (its effects, live)` });
      for (const c of engine.deck(d).rack.chainList) if (!c.master) out.push({ value: `${d}:${c.name}`, label: `Output: Deck ${d} ▸ ${c.name}` });
    }
    return out;
  };
  const outLabel = (o: string) => (o.includes(":") ? `deck ${o[0]}'s ${o.slice(2)} chain` : `deck ${o}'s channel`);
  /** A shelf sound as a kit pad, named by what it is ("drums hit", "kick"). */
  const padFrom = (item: ShelfItem): BoardPad => {
    if (item.key.startsWith("kit:") || item.key.startsWith("lib:")) return { source: item.source, srcBpm: item.srcBpm, name: item.label };
    // One stem soloed names it ("drums hit"); a mix of stems does not ("no vocals hit" says nothing).
    const solo = /^(\w+) only$/.exec(stemsPhrase(item.source.stems))?.[1];
    const parts = item.name.split(" · ");
    const kind = parts[0] === "loop" && parts[1] ? parts[1] : parts[0]; // "hit", "1 beat", "1 bar"
    const name = solo ? `${solo} ${kind}` : kind;
    return { source: item.source, srcBpm: item.srcBpm, name };
  };
  // THE ARRANGEMENT ONLY (operator, 2026-12-01: "the session view is pretty much not useful at all,
  // only arrangement into a track"). The session view (SessionGrid, the launcher) stays in the code —
  // clips already launched still play, and the song document keeps its slots — but the panel no longer
  // offers it: no Arr/Session tabs, Tab does not switch.
  const view = "arr" as "arr" | "session";
  const trayKey = useRef("");
  const trayRef = useRef<{ shelf: ShelfItem[]; stems: typeof NO_STEMS }>({ shelf: [], stems: NO_STEMS });
  const [dropLane, setDropLane] = useState<string | null>(null);
  // A fader being dragged shows its own value at once and reaches the song (and the room) at most every
  // 50 ms — a drag is dozens of moves, the room needs a handful. The last value always goes out.
  const [faders, setFaders] = useState<Record<string, number>>({});
  const faderSend = useRef(new Map<string, { at: number; timer: ReturnType<typeof setTimeout> | null }>());
  const [renaming, setRenaming] = useState<string | null>(null);
  /** The RIGHT-CLICK menu: on a clip, a track's header, or the empty timeline (at a bar). */
  const [menu, setMenu] = useState<{ x: number; y: number; kind: "clip" | "track" | "timeline"; lane: string | null; tick: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null); // the clip open in the hit grid / warp view
  // THE SAMPLE EDITOR's target (SampleEditor.tsx): a kit pad, a sound inside a beat, or an audio clip.
  const [sample, setSample] = useState<{ kind: "kit"; i: number } | { kind: "clipPad"; clip: string; pad: number } | { kind: "clip"; id: string } | null>(null);
  // A source's transients (the warp view's auto-warp), analysed once per source on this board.
  const onsetCache = useRef(new Map<string, number[]>());
  const onsetsOf = (src: SourceRef) => {
    const k = JSON.stringify(src);
    let o = onsetCache.current.get(k);
    if (!o) {
      const found = engine.clipOnsets(src);
      if (found) onsetCache.current.set(k, (o = found));
    }
    return o ?? null;
  };
  const [autoShown, setAutoShown] = useState<Map<string, "gain" | "pan">>(new Map()); // which envelope each track shows (this device's view)

  // Re-render on any song change, local or from the room.
  useEffect(() => {
    const prev = engine.onStudioChange;
    engine.onStudioChange = () => {
      prev?.();
      bump();
    };
    return () => {
      engine.onStudioChange = prev;
    };
  }, [engine]);

  const bpmEl = useRef<HTMLSpanElement>(null);
  // The playhead: read each frame, written to the DOM directly (no React render per frame).
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const bar = ticksPerBar(studio.clock.timeSig);
      if (head.current) head.current.style.transform = `translateX(${NAME_W + (Math.max(0, studio.positionTick) / bar) * ppbRef.current}px)`;
      // The tempo NOW — it changes with no edit as the playhead crosses a tempo point or a scene's bar.
      const bpmNow = String(Math.round(studio.bpm));
      if (bpmEl.current && bpmEl.current.textContent !== bpmNow) bpmEl.current.textContent = bpmNow;
      const from = studio.recordingFrom;
      if (recClip.current && from !== null) {
        const start = Math.floor(from / bar) * bar;
        recClip.current.style.left = `${NAME_W + (start / bar) * ppbRef.current}px`;
        recClip.current.style.width = `${Math.max(4, ((Math.max(start, studio.positionTick) - start) / bar) * ppbRef.current)}px`;
      }
      // …and which tracks the launcher has taken over from the arrangement (a launch line passing, a
      // follow action firing, change this with no edit to re-render on).
      const ov = studio.lanes
        .filter((l) => l.play && !studio.trackState(l.id).arrangement)
        .map((l) => l.id)
        .join(",");
      // The shelf's material (decks load, loops set, pads cut): read a few times a second, not per frame.
      const shelf = shelfFrame.current++ % 12 === 0 ? (engine.shelf?.() ?? []) : null;
      const stemsOf = (id: "A" | "B") => {
        const d = engine.deck(id);
        return d.stemControlsReady ? STEMS.map((name) => ({ name, on: d.stemActive(name) })) : null;
      };
      const stems = shelf ? { A: stemsOf("A"), B: stemsOf("B") } : trayRef.current.stems;
      const t = { cap: studio.captured, A: engine.takes.A.events.length, B: engine.takes.B.events.length, ov, arrRec: studio.arrangementRecording, shelf: shelf ?? trayRef.current.shelf, stems };
      const k = `${t.cap}|${t.A}|${t.B}|${t.ov}|${t.arrRec}|${t.shelf.map((i) => i.key + i.name).join(",")}|${JSON.stringify(stems)}`;
      if (k !== trayKey.current) {
        trayKey.current = k;
        trayRef.current = t;
        setTray(t);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [studio, engine]);

  // The song takes the keyboard when you press inside it, and gives it back when you press outside.
  useEffect(() => {
    const on = (e: PointerEvent) => setActive(!!panel.current?.contains(e.target as Node));
    window.addEventListener("pointerdown", on, true);
    return () => window.removeEventListener("pointerdown", on, true);
  }, []);

  // SCROLL-ZOOM (operator, 2026-12-01): Ctrl/⌘ + wheel (a trackpad pinch) anywhere, or the plain wheel
  // over the RULER — around the bar under the pointer, so what you point at stays put. A NATIVE,
  // non-passive listener: React's onWheel is passive, so its preventDefault was ignored and Ctrl+wheel
  // zoomed the whole PAGE instead of the timeline.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const on = (e: WheelEvent) => {
      const onRuler = !!(e.target as HTMLElement | null)?.closest?.(".song-ruler");
      if (!(e.ctrlKey || e.metaKey || onRuler)) return;
      e.preventDefault();
      const old = ppbRef.current;
      const n = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, old * Math.exp(-e.deltaY * (e.ctrlKey && Math.abs(e.deltaY) < 20 ? 0.01 : 0.0015))));
      if (n === old) return;
      const vx = e.clientX - el.getBoundingClientRect().left; // where the pointer is in the view
      const atBar = (el.scrollLeft + vx - nameWRef.current) / old;
      ppbRef.current = n;
      setPpb(n);
      save("htl:songZoom", n);
      requestAnimationFrame(() => (el.scrollLeft = Math.max(0, nameWRef.current + atBar * n - vx)));
    };
    el.addEventListener("wheel", on, { passive: false });
    return () => el.removeEventListener("wheel", on);
  });
  const zoom = (f: number) =>
    setPpb((p) => {
      const n = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, p * f));
      save("htl:songZoom", n);
      return n;
    });

  const clock = studio.clock;
  const bar = ticksPerBar(clock.timeSig);
  const unit = snapTicks(snapMode, ppb, bar);
  const lanes = studio.lanes;
  const laneIdx = new Map(lanes.map((l, i) => [l.id, i]));
  // Audio blocks and pad clips share every timeline gesture.
  const blocks = [...studio.blocks.map((b) => ({ ...b, kind: "audio" as const })), ...studio.patterns.map((c) => ({ ...c, kind: "pads" as const }))];
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const selSet = new Set(sel.filter((id) => byId.has(id)));
  const selBlocks = blocks.filter((b) => selSet.has(b.id));
  const armed = studio.armed;
  const recording = studio.recording;
  const [metro, setMetro] = useState(() => engine.metronomeOn);
  /** The METRONOME is this device's own (like headphones): it never touches the song or the room. */
  const toggleMetro = () => {
    engine.setMetronome(!metro);
    setMetro(!metro);
  };
  const songBars = Math.max(32, Math.ceil(blocks.reduce((m, b) => Math.max(m, b.startTick + b.lengthTicks), 0) / bar) + 8);
  const addTrack = () => {
    if (locked) return;
    const id = studio.addLane(`Track ${lanes.length + 1}`);
    if (!armed) studio.arm(id); // a new track is ready to record into
  };
  const single = selBlocks.length === 1 ? selBlocks[0] : null;
  const braceShown = bracePreview ? { on: true, ...bracePreview } : studio.loop;
  // Where clips overlap, the one placed last is on top — drawn on top, and the only one heard there.
  const zRank = new Map([...blocks].sort((a, b) => ((a.z ?? "") < (b.z ?? "") ? -1 : 1)).map((b, i) => [b.id, 1 + Math.min(14, i)]));
  const x = (ticks: number) => NAME_W + (ticks / bar) * ppb;
  const tickAtX = (clientX: number) => ((clientX - (canvas.current?.getBoundingClientRect().left ?? 0) - NAME_W) / ppb) * bar;
  // Ruler labels thin out when zoomed far out, so numbers never collide.
  const labelEvery = ppb >= 40 ? 1 : ppb >= 20 ? 2 : 4;
  const laneRows = () => Array.from(canvas.current?.querySelectorAll<HTMLElement>("[data-lane]") ?? []).map((el) => el.getBoundingClientRect());
  const rowAt = (rows: DOMRect[], y: number) => {
    if (rows.length === 0) return 0;
    for (let i = 0; i < rows.length; i++) if (y < rows[i].bottom) return i;
    return rows.length - 1;
  };

  // ── the track mixer ──
  const setFader = (lane: string, field: "gain" | "pan", v: number, final = false) => {
    if (locked) return;
    const key = `${lane}:${field}`;
    setFaders((f) => ({ ...f, [key]: v }));
    const st = faderSend.current.get(key) ?? { at: 0, timer: null };
    faderSend.current.set(key, st);
    const send = () => {
      st.at = performance.now();
      st.timer = null;
      studio.setLaneMix(lane, { [field]: v } as Partial<LaneMix>, `mix:${key}`);
      if (final) setFaders((f) => Object.fromEntries(Object.entries(f).filter(([k]) => k !== key)));
    };
    if (st.timer) clearTimeout(st.timer);
    if (final || performance.now() - st.at >= 50) send();
    else st.timer = setTimeout(send, 50);
  };
  const fader = (lane: string, field: "gain" | "pan", v: number) => faders[`${lane}:${field}`] ?? v;
  const toDb = (g: number) => (g <= 0.0001 ? "−∞" : `${(20 * Math.log10(g)).toFixed(1)} dB`);

  // ── edits on the selection ──
  const duplicateSel = () => {
    if (locked || selBlocks.length === 0) return;
    const span = groupSpan(selBlocks);
    const made = studio.batch(() => selBlocks.map((b) => studio.duplicateBlock(b.id, { startTick: b.startTick + span })).filter((id): id is string => !!id));
    setSel(made);
  };
  const deleteSel = () => {
    if (locked || selBlocks.length === 0) return;
    studio.batch(() => selBlocks.forEach((b) => studio.removeBlock(b.id)));
    setSel([]);
  };
  const copySel = () => {
    const c = selBlocks.map((b) => studio.copyOf(b.id)).filter((x): x is BlockCopy => !!x);
    if (c.length) clipboard.current = c;
  };
  /** Paste at the playhead (or `atTick`), on the grid, each block on the track it was copied from. */
  const paste = (atTick?: number) => {
    const c = clipboard.current;
    if (locked || !c?.length) return;
    const at = Math.max(0, Math.floor(Math.max(0, atTick ?? studio.positionTick) / unit) * unit);
    const t0 = Math.min(...c.map((b) => b.startTick));
    const made = studio.batch(() => c.map((b) => studio.paste(b, { startTick: at + (b.startTick - t0) })).filter((id): id is string => !!id));
    setSel(made);
  };
  /** The track the selection is on (else the armed one, else the last). */
  const selLane = () => selBlocks[0]?.lane ?? armed ?? lanes[lanes.length - 1]?.id ?? null;
  /** Split every selected clip the playhead is inside, at the playhead (Ableton: Ctrl+E). */
  const splitSel = (at = Math.max(0, studio.positionTick)) => {
    if (locked) return;
    const t = Math.round(at / unit) * unit;
    const hit = selBlocks.filter((b) => t > b.startTick && t < b.startTick + b.lengthTicks);
    if (!hit.length) return;
    const made = studio.batch(() => hit.map((b) => studio.splitBlock(b.id, t)).filter((id): id is string => !!id));
    setSel(made);
  };
  /** A NEW BEAT: an empty 1-bar pad clip — on `lane` (else the selection's / a new track) at `tick`'s
   *  bar (else the playhead's) — opened in the hit grid to fill in. */
  const newBeat = (lane?: string | null, tick?: number) => {
    if (locked) return;
    const l = lane ?? selLane() ?? studio.addLane("Beat");
    const t = Math.floor(Math.max(0, tick ?? studio.positionTick) / bar) * bar;
    const id = studio.insertPadClip(l, t, bar);
    if (id) {
      setSel([id]);
      setEditing(id);
    }
  };
  /**
   * RECORD INTO A BEAT (the MPC's loop record, studio.overdub): the selected pad clip — or a new 1-bar
   * beat — loops, counting in a bar if the song is stopped, and every pad you play lands in it,
   * on the grid, heard from the next pass. Again (or Esc) stops recording; the song plays on.
   */
  const overdubSel = () => {
    if (locked) return;
    if (studio.overdubbing) return studio.stopOverdub();
    const b = selBlocks.length === 1 && selBlocks[0].kind === "pads" ? selBlocks[0] : null;
    let id = b?.id ?? null;
    if (!id) {
      const l = selLane() ?? (armed && studio.lanes.some((x) => x.id === armed) ? armed : null) ?? studio.addLane("Beat");
      const at = stackAt();
      id = studio.insertPadClip(l, selBlocks.length ? at.startTick : Math.floor(studio.positionTick / bar) * bar, bar);
    }
    // The hit grid stays shut: it would cover the kit you are playing. The clip shows its hits landing.
    if (id && studio.overdub(id)) setSel([id]);
  };
  // THE EDITOR'S SPLIT: beside the timeline (a wide panel) it resizes the editor's WIDTH, under it
  // its HEIGHT — whichever way the layout put it (song.css). CSS variables on the panel; remembered.
  const edCell = useRef<HTMLDivElement>(null);
  const splitDrag = useRef<{ side: boolean } | null>(null);
  useEffect(() => {
    const w = load("htl:songEdW", 0);
    const h = load("htl:songEdH", 0);
    if (w) panel.current?.style.setProperty("--song-ed-w", `${w}px`);
    if (h) panel.current?.style.setProperty("--song-ed-h", `${h}px`);
  }, []);
  const splitDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const cell = edCell.current;
    splitDrag.current = { side: !!cell && getComputedStyle(cell).gridColumnStart === "3" };
  };
  const splitMove = (e: React.PointerEvent) => {
    const d = splitDrag.current;
    const body = edCell.current?.parentElement?.getBoundingClientRect();
    if (!d || !body) return;
    if (d.side) {
      const w = Math.round(Math.min(body.width * 0.8, Math.max(280, body.right - e.clientX)));
      panel.current?.style.setProperty("--song-ed-w", `${w}px`);
      save("htl:songEdW", w);
    } else {
      const h = Math.round(Math.min(body.height * 0.85, Math.max(120, body.bottom - e.clientY)));
      panel.current?.style.setProperty("--song-ed-h", `${h}px`);
      save("htl:songEdH", h);
    }
  };
  const splitUp = () => void (splitDrag.current = null);
  /** The split's handlers (a LOCAL resize — this device's view, never the song). */
  const splitProps = { onPointerDown: splitDown, onPointerMove: splitMove, onPointerUp: splitUp, onPointerCancel: splitUp };
  /** The SAMPLE EDITOR for its target — the same controls whether the sound is a kit pad, a sound
   *  inside a beat, or an audio clip on the timeline. */
  const sampleEditor = () => {
    if (!sample) return null;
    const peaksOf = (src: SourceRef) => engine.samplePeaks(src);
    const close = () => setSample(null);
    if (sample.kind === "kit") {
      const p = studio.kit[sample.i];
      if (!p) return null;
      const label = `${"ABCDEFGH"[Math.floor(sample.i / 16)]}${(sample.i % 16) + 1}`;
      return (
        <SampleEditor
          state={{ name: `${label} · ${p.name ?? "sound"}`, source: p.source, gain: p.gain ?? 1, pitch: p.pitch ?? 0, free: !!p.free, mode: p.mode === "bounce" ? "loop" : (p.mode ?? "oneshot") }}
          locked={locked}
          peaksOf={peaksOf}
          onPlay={() => engine.kitPress?.(sample.i)}
          onClose={close}
          onChange={(v, g) => {
            if (locked) return;
            const { mode, free, ...rest } = v;
            const next: BoardPad = { ...p, ...rest };
            if (free !== undefined) next.free = free || undefined;
            if (mode !== undefined) next.mode = mode === "oneshot" ? undefined : mode;
            studio.loadPad(sample.i, next, g);
          }}
        />
      );
    }
    if (sample.kind === "clipPad") {
      const c = studio.patterns.find((x) => x.id === sample.clip);
      const kp = c?.kit[sample.pad];
      if (!c || !kp) return null;
      return (
        <SampleEditor
          state={{ name: `${c.name ?? "Beat"} · ${padLabel(sample.pad)}`, source: kp.source, gain: kp.gain ?? 1, pitch: kp.pitch ?? 0, free: !!kp.free }}
          locked={locked}
          peaksOf={peaksOf}
          onClose={close}
          onChange={(v, g) => {
            if (locked) return;
            const { free, mode: _m, name: _n, ...rest } = v;
            const next: KitPad = { ...kp, ...rest };
            if (free !== undefined) next.free = free || undefined;
            studio.setKitPad(c.id, sample.pad, next, g);
          }}
        />
      );
    }
    const b = studio.blocks.find((x) => x.id === sample.id);
    if (!b) return null;
    const laneName = studio.lanes.find((l) => l.id === b.lane)?.name ?? "Clip";
    return (
      <SampleEditor
        state={{ name: laneName, source: b.source, gain: b.gain ?? 1, pitch: b.pitch ?? 0 }}
        locked={locked}
        peaksOf={peaksOf}
        onClose={close}
        onWarp={b.srcBpm ? () => (setSample(null), setEditing(b.id)) : undefined}
        onSlice={
          b.srcBpm
            ? () => {
                const spec = engine.sliceSource(b.source, b.srcBpm!);
                if (!spec) return;
                let id: string | null = null;
                studio.batch(() => {
                  const lane = studio.addLane(`${laneName} · slices`);
                  id = studio.placeClip({ ...spec, lengthTicks: Math.max(spec.loopTicks, Math.round(b.lengthTicks / spec.loopTicks) * spec.loopTicks) }, { lane, startTick: b.startTick });
                });
                if (id) (setSample(null), setSel([id]), setEditing(id));
              }
            : undefined
        }
        onChange={(v, g) => !locked && studio.setClipSound(b.id, { source: v.source, gain: v.gain, pitch: v.pitch }, g)}
      />
    );
  };
  const quantizeSel = () => {
    if (locked) return;
    const pads = selBlocks.filter((b) => b.kind === "pads");
    if (pads.length) studio.batch(() => pads.forEach((b) => studio.quantizeClip(b.id)));
  };
  const editSel = () => {
    const b = selBlocks.length === 1 ? selBlocks[0] : null;
    if (b?.kind === "pads") (setSample(null), setEditing(b.id));
    else if (b?.kind === "audio") (setEditing(null), setSample({ kind: "clip", id: b.id }));
  };
  const toggleLane = (lane: string | null, field: "mute" | "solo") => {
    if (locked || !lane) return;
    const l = lanes.find((x) => x.id === lane);
    if (l) studio.setLaneMix(lane, { [field]: !l[field] });
  };
  const nudge = (d: number) => {
    if (locked || selBlocks.length === 0) return;
    const dt = Math.max(d, -Math.min(...selBlocks.map((b) => b.startTick)));
    if (dt) studio.batch(() => selBlocks.forEach((b) => studio.moveBlock(b.id, b.startTick + dt)));
  };

  // The keyboard, while the song has it (capture phase: ahead of the board's own keys, which it then
  // never sees — Space here is the SONG's play, not the deck's).
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onKey.current = (e) => {
    if (!active) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable || (t.tagName === "INPUT" && !["range", "checkbox", "button"].includes((t as HTMLInputElement).type)))) return;
    if (t?.tagName === "INPUT" && e.key.startsWith("Arrow")) return; // a focused fader takes its arrows
    const k = songKey(e);
    if (!k) return;
    e.preventDefault();
    e.stopPropagation();
    if (k === "deselect") return studio.overdubbing ? studio.stopOverdub() : editing ? setEditing(null) : setSel([]);
    if (k === "view") return;
    if (k === "loop") {
      if (locked) return;
      // Ableton's Loop Selection: the brace round the selected clips (to the bar), looping.
      if (selBlocks.length) {
        const a = Math.floor(Math.min(...selBlocks.map((b) => b.startTick)) / bar) * bar;
        const z = Math.ceil(Math.max(...selBlocks.map((b) => b.startTick + b.lengthTicks)) / bar) * bar;
        return studio.setLoopBrace({ on: true, start: a, end: Math.max(z, a + bar) });
      }
      return studio.setLoopBrace({ on: !studio.loop?.on });
    }
    if (k === "selectAll") return setSel(blocks.map((b) => b.id));
    if (k === "copy") return copySel();
    if (locked) return;
    switch (k) {
      case "play":
        return clock.playing ? studio.stop() : studio.play();
      case "delete":
        return deleteSel();
      case "duplicate":
        return duplicateSel();
      case "cut":
        copySel();
        return deleteSel();
      case "paste":
        return paste();
      case "undo":
        return void studio.undo();
      case "redo":
        return void studio.redo();
      case "nudgeLeft":
        return nudge(-unit);
      case "nudgeRight":
        return nudge(unit);
      case "nudgeLeftBar":
        return nudge(-bar);
      case "nudgeRightBar":
        return nudge(bar);
      case "split":
        return splitSel();
      case "newTrack":
        return addTrack();
      case "newBeat":
        return newBeat();
      case "quantize":
        return quantizeSel();
      case "overdub":
        return overdubSel();
      case "edit":
        return editSel();
      case "rename":
        return setRenaming(selLane());
      case "mute":
        return toggleLane(selLane(), "mute");
      case "solo":
        return toggleLane(selLane(), "solo");
      case "zoomIn":
        return zoom(1.5);
      case "zoomOut":
        return zoom(1 / 1.5);
      case "home":
        return studio.seek(0);
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, []);

  /** Right-click: which menu depends on what is under the pointer (a clip is selected first, as in
   *  Ableton, so its menu acts on what you clicked). */
  const openMenu = (e: React.MouseEvent, lane: string | null) => {
    e.preventDefault();
    e.stopPropagation();
    setActive(true);
    const el = e.target as HTMLElement;
    const clip = el.closest<HTMLElement>("[data-id]")?.dataset.id;
    if (clip) {
      if (!sel.includes(clip)) setSel([clip]);
      return setMenu({ x: e.clientX, y: e.clientY, kind: "clip", lane, tick: tickAtX(e.clientX) });
    }
    const onHead = !!el.closest(".song-lane-head");
    setMenu({ x: e.clientX, y: e.clientY, kind: onHead ? "track" : "timeline", lane, tick: Math.max(0, tickAtX(e.clientX)) });
  };

  // ── pointer gestures ──
  const capture = (e: React.PointerEvent) => {
    try {
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      /* no live pointer (a synthetic event): the scroll area's handlers still see the moves */
    }
  };
  const onBlockDown = (e: React.PointerEvent, id: string) => {
    e.stopPropagation();
    if (locked || e.button !== 0) return;
    capture(e);
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const mode = e.clientX - r.left < EDGE_PX ? "trimL" : r.right - e.clientX < EDGE_PX ? "trimR" : "move";
    const toggle = e.shiftKey || e.ctrlKey || e.metaKey;
    // Pressing an unselected clip selects it (alone, or added with a modifier) — so it is what drags.
    if (!selSet.has(id)) setSel(toggle ? [...selSet, id] : [id]);
    const rows = laneRows();
    drag.current = { mode, id, x0: e.clientX, y0: e.clientY, moved: false, copy: e.altKey || e.ctrlKey || e.metaKey, toggle: toggle && selSet.has(id), rows, laneIdx0: laneIdx.get(byId.get(id)!.lane) ?? 0 };
  };
  const onBackDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".song-lane-head, .song-addrow")) return;
    capture(e);
    drag.current = { mode: "box", x0: e.clientX, y0: e.clientY, moved: false, add: e.shiftKey || e.ctrlKey || e.metaKey, rows: laneRows() };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (!d.moved && Math.abs(e.clientX - d.x0) + Math.abs(e.clientY - d.y0) < 4) return;
    d.moved = true;
    if (d.mode === "box") {
      const c = canvas.current!.getBoundingClientRect();
      setPreview({ dTicks: 0, dLane: 0, box: { x0: d.x0 - c.left, y0: d.y0 - c.top, x1: e.clientX - c.left, y1: e.clientY - c.top } });
      return;
    }
    const raw = ((e.clientX - d.x0) / ppb) * bar;
    const u = e.shiftKey ? 1 : unit; // Shift while dragging = no snap
    const group = selSet.has(d.id) ? selBlocks : [byId.get(d.id)!];
    const primary = byId.get(d.id)!;
    if (d.mode === "move") {
      const dTicks = moveDelta(primary.startTick, raw, u, Math.min(...group.map((b) => b.startTick)));
      const dLane = laneDelta(rowAt(d.rows, e.clientY) - d.laneIdx0, group.map((b) => laneIdx.get(b.lane) ?? 0), lanes.length);
      setPreview({ dTicks, dLane, copy: d.copy });
      return;
    }
    // An edge: the dragged clip's edge snaps; the rest of the selection follows by the same amount.
    const trims: Record<string, [number, number]> = {};
    if (d.mode === "trimR") {
      const dEnd = trimRight(primary.startTick, primary.lengthTicks, raw, u) - primary.lengthTicks;
      for (const b of group) trims[b.id] = [b.startTick, Math.max(minLength(u), b.lengthTicks + dEnd)];
    } else {
      const dStart = trimLeft(primary.startTick, primary.lengthTicks, raw, u) - primary.startTick;
      for (const b of group) {
        let s = Math.max(0, Math.min(b.startTick + b.lengthTicks - minLength(u), b.startTick + dStart));
        // A one-shot (non-looping) clip cannot reach before the start of its content.
        if (!Number.isFinite(blockPhase(b).step)) s = Math.max(s, b.startTick - (b.offsetTicks ?? 0));
        trims[b.id] = [s, b.startTick + b.lengthTicks - s];
      }
    }
    setPreview({ dTicks: 0, dLane: 0, trims });
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    const p = preview;
    drag.current = null;
    setPreview(null);
    if (!d) return;
    if (d.mode === "box") {
      if (!d.moved) {
        if (!d.add) setSel([]);
        // A click on the empty timeline puts the playhead there (on the grid) while the song is stopped.
        if (!locked && !clock.playing && canvas.current) studio.seek(Math.max(0, snap(tickAtX(e.clientX), unit)));
        return;
      }
      const t0 = tickAtX(d.x0);
      const t1 = tickAtX(e.clientX);
      const hit = boxSelect(
        blocks.map((b) => ({ id: b.id, laneIdx: laneIdx.get(b.lane) ?? 0, startTick: b.startTick, lengthTicks: b.lengthTicks })),
        t0,
        t1,
        rowAt(d.rows, d.y0),
        rowAt(d.rows, e.clientY),
      );
      setSel(d.add ? [...new Set([...selSet, ...hit])] : hit);
      return;
    }
    if (!d.moved) {
      // A click: with a modifier it toggled membership; plain, it selects just this clip.
      if (d.toggle) setSel([...selSet].filter((id) => id !== d.id));
      else if (!(e.shiftKey || e.ctrlKey || e.metaKey)) setSel([d.id]);
      return;
    }
    if (locked || !p) return;
    const group = selSet.has(d.id) ? selBlocks : [byId.get(d.id)!];
    if (d.mode === "move") {
      if (!p.dTicks && !p.dLane) return;
      const laneOf = (b: { lane: string }) => lanes[(laneIdx.get(b.lane) ?? 0) + p.dLane]?.id ?? b.lane;
      if (p.copy) {
        const made = studio.batch(() => group.map((b) => studio.duplicateBlock(b.id, { startTick: b.startTick + p.dTicks, lane: laneOf(b) })).filter((id): id is string => !!id));
        setSel(made);
      } else studio.batch(() => group.forEach((b) => studio.moveBlock(b.id, b.startTick + p.dTicks, p.dLane ? laneOf(b) : undefined)));
      return;
    }
    const trims = p.trims ?? {};
    studio.batch(() => {
      for (const b of group) {
        const t = trims[b.id];
        if (!t) continue;
        if (d.mode === "trimR") studio.resizeBlock(b.id, t[1]);
        else studio.trimStart(b.id, t[0], minLength(1));
      }
    });
  };

  // ── dropping clips in: CAPTURE and deck loops ──
  /** Lay `src` down: on `at.lane`/`at.startTick`, else the armed track (or a new one) at the playhead. */
  /** A shelf card's item, read NOW (a deck's "bars from here" is where its playhead is at the drop). */
  const kitItems: ShelfItem[] = Object.entries(kit).map(([i, p]) => ({ key: `kit:${i}`, deck: "A", label: p.name ?? "sound", name: p.name ?? "sound", source: p.source, srcBpm: p.srcBpm ?? 120 }));
  const shelfItemOf = (src: string) => (src.startsWith("shelf:") ? ([...(engine.shelf?.() ?? []), ...libItems, ...kitItems].find((i) => i.key === src.slice(6)) ?? null) : null);
  /** A new track is named by its sound: the record (or the pad), and which stems — "SICKO MODE · drums". */
  const trackName = (item: ShelfItem) => {
    const base = item.key.startsWith("pad:") ? item.name : item.label;
    const what = stemsPhrase(item.source.stems);
    return what ? `${base} · ${what}` : base;
  };
  /**
   * Where a CLICKED (or "+ Track"-dropped) sound goes, so layers STACK (found making a beat: a click
   * at the playhead's bar put the drums two bars off the loop they belonged under): under the selected
   * clips, as long as they are; else into the loop brace; else under everything in the song (bar 1 of
   * an empty one).
   */
  const stackAt = (): { startTick: number; minBars: number } => {
    if (selBlocks.length) {
      const a = Math.min(...selBlocks.map((b) => b.startTick));
      const z = Math.max(...selBlocks.map((b) => b.startTick + b.lengthTicks));
      return { startTick: a, minBars: Math.max(1, Math.round((z - a) / bar)) };
    }
    const lp = studio.loop;
    if (lp?.on && lp.end > lp.start) return { startTick: lp.start, minBars: Math.max(1, Math.round((lp.end - lp.start) / bar)) };
    // Nothing selected, no loop: UNDER EVERYTHING — from the song's first clip, as long as the song
    // (found chopping in Chrome: with the playhead parked at bar 4, the chop landed there, off the beat).
    const all = [...studio.blocks, ...studio.patterns];
    if (!all.length) return { startTick: 0, minBars: 4 };
    const a = Math.floor(Math.min(...all.map((b) => b.startTick)) / bar) * bar;
    const z = Math.max(...all.map((b) => b.startTick + b.lengthTicks));
    return { startTick: a, minBars: Math.max(1, Math.round((z - a) / bar)) };
  };
  /** The first sound of a song sets its tempo to the deck's, as you hear it. */
  const tempoFrom = (item: ShelfItem) => {
    if (studio.blocks.length || studio.patterns.length || studio.sessionClips.length) return;
    studio.setTempo(Math.round(item.srcBpm * (item.key.startsWith("lib:") || item.key.startsWith("kit:") ? 1 : engine.deck(item.deck).rate) * 10) / 10);
  };
  const drop = (src: string, at: { lane?: string; startTick?: number } = {}, minBars = 1) => {
    if (locked) return;
    const item = shelfItemOf(src);
    if (item) {
      let id: string | null = null;
      studio.batch(() => {
        tempoFrom(item);
        const lane = at.lane ?? studio.addLane(trackName(item));
        const startTick = at.startTick ?? 0;
        id = studio.paste(shelfClip(item, { lane, startTick }, bar, minBars), { lane, startTick });
      });
      if (id) setSel([id]);
      return;
    }
    const id = src === "capture" ? studio.capture(at) : src === "A" || src === "B" ? engine.takeToSong(src, at) : null;
    if (id) setSel([id]);
  };
  /** A CLICK on a shelf card: a loop on its own new track, STACKED (stackAt): under the selection, in
   *  the loop, or under everything already in the song. */
  const pick = (src: string) => {
    if (locked) return;
    if (!src.startsWith("shelf:")) return drop(src);
    const at = stackAt();
    drop(src, { startTick: at.startTick }, at.minBars);
  };
  const dragSrc = (src: string) => (e: React.DragEvent) => {
    e.dataTransfer.setData(DND, src);
    e.dataTransfer.effectAllowed = "copy";
  };
  const laneDrop = (lane: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (locked || !e.dataTransfer.types.includes(DND)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (dropLane !== (lane ?? "+")) setDropLane(lane ?? "+");
    },
    onDragLeave: () => setDropLane(null),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDropLane(null);
      const src = e.dataTransfer.getData(DND);
      if (!src || locked) return;
      if (lane === null) {
        // Onto "+ Track" / the space under the tracks: a NEW track. A shelf sound names it, and lands on
        // the bar under the pointer — or, dropped on the "+ Track" button itself, stacked like a click.
        if (src.startsWith("shelf:")) {
          const t = tickAtX(e.clientX);
          const at = t >= 0 && lanes.length ? { startTick: Math.floor(t / bar) * bar, minBars: 1 } : stackAt();
          return drop(src, { startTick: at.startTick }, at.minBars);
        }
        return drop(src, { lane: studio.addLane(`Track ${lanes.length + 1}`) });
      }
      drop(src, { lane, startTick: Math.max(0, Math.floor(tickAtX(e.clientX) / bar)) * bar });
    },
  });

  const seekTo = (e: React.MouseEvent<HTMLDivElement>) => {
    if (locked) return;
    studio.seek(Math.max(0, snap(tickAtX(e.clientX), unit)));
  };

  /** An audio clip's waveform segments: per repeat, where it sits in the clip and what slice it plays. */
  const wave = (b: (typeof blocks)[number], start: number, len: number, shift: number, heightPx: number) => {
    if (b.kind !== "audio") return null;
    const peaks = engine.clipPeaks(b.source);
    if (!peaks) return null;
    const { step, offset } = blockPhase(b);
    const span = b.srcBpm ? naturalTicks(b.source, b.srcBpm) : Math.round(((b.source.end - b.source.start) * studio.bpm * PPQ) / 60);
    if (!(span > 0)) return null;
    const cs = b.startTick - offset + shift;
    const end = start + len;
    const segs: { x: number; w: number; from: number; to: number }[] = [];
    const stp = Number.isFinite(step) ? step : Infinity;
    for (let k = Number.isFinite(stp) ? Math.floor((start - cs) / stp) : 0; ; k++) {
      const base = Number.isFinite(stp) ? cs + k * stp : cs;
      if (base >= end) break;
      const a = Math.max(start, base);
      const z = Math.min(end, Number.isFinite(stp) ? base + stp : end);
      if (z > a && b.srcBpm && b.warp?.length) {
        // Warp markers: the audio bends at each — drawn piece by piece, so the waveform shows what plays.
        const dur = b.source.end - b.source.start;
        for (const p of warpPieces(b.srcBpm, b.warp, a - base, z - base)) segs.push({ x: x(base + p.t0) - x(start), w: x(base + p.t1) - x(base + p.t0), from: p.s0 / dur, to: p.s1 / dur });
      } else if (z > a) segs.push({ x: x(a) - x(start), w: x(z) - x(a), from: (a - base) / span, to: (z - base) / span });
      if (!Number.isFinite(stp)) break;
    }
    return <ClipWave peaks={peaks} width={Math.max(6, x(len) - NAME_W - 2)} height={heightPx} segs={segs} />;
  };

  /** A clip's inside: repeat lines and (for pad clips) its notes, from where its CONTENT sits on the grid. */
  const contents = (b: (typeof blocks)[number], start: number, len: number, shift: number) => {
    const { step, offset } = blockPhase(b);
    const cs = b.startTick - offset + shift; // where the content's tick 0 lands
    const end = start + len;
    const out: React.ReactNode[] = [];
    if (!Number.isFinite(step)) return out;
    const k0 = Math.floor((start - cs) / step);
    for (let k = k0; cs + k * step < end; k++) {
      const base = cs + k * step;
      if (base > start) out.push(<i key={`r${k}`} className="song-rep" style={{ left: x(base) - x(start) }} />);
      if (b.kind === "pads")
        for (const n of b.notes) {
          const t = base + n.tick;
          if (n.tick < step && t >= start && t < end) out.push(<i key={`${k}:${n.id}`} className="song-note" style={{ left: x(t) - x(start), top: `${8 + ((n.pad * 7) % 70)}%` }} />);
        }
    }
    return out;
  };

  const rowPitch = (() => {
    const r = drag.current?.rows;
    return r && r.length > 1 ? r[1].top - r[0].top : LANE_H + 1;
  })();

  return (
    // The same dock frame as every other panel: left / right / bottom / center (here a FLOATING window —
    // the board stays playable behind it) / a phone's sheet. The frame owns the size and the resize.
    <div className={`modal-backdrop dock-${dockMode} song-dock`} style={{ zIndex }}>
      <DockPlacementResizer mode={dockMode} />
    <div ref={panel} className={`panel song-panel ${active ? "active" : ""}`} role="dialog" aria-label="Song">
      {dockMode === "center" && <CenterResizeHandles panelKey="song" />}
      <div className="song-bar">
        <button className={`song-play ${clock.playing ? "on" : ""}`} onClick={() => (locked ? undefined : clock.playing ? studio.stop() : studio.play())} aria-label={clock.playing ? "Stop" : "Play"} title="Play / stop (Space, while the song has the keys)">
          {clock.playing ? "■" : "▶"}
        </button>
        <button onClick={() => (locked ? undefined : studio.seek(0))} aria-label="Back to the start">
          ⏮
        </button>
        {view === "arr" ? (
          <>
            {/* RECORD (the MPC's REC, R): the selected beat — or a new 1-bar beat — loops after a
                bar's count-in, and what you play on the pads lands in it, on the grid. */}
            <button
              className={`song-rec ${studio.overdubbing || recording ? "on" : ""}`}
              data-rec
              title={studio.overdubbing ? "Stop recording (R) — the song plays on" : "Record pads into a beat (R)"}
              aria-pressed={!!studio.overdubbing}
              onClick={() => {
                if (locked) return;
                if (recording) studio.stopRecording();
                else overdubSel();
              }}
            >
              ●
            </button>
            <button
              className={`song-metro ${metro ? "on" : ""}`}
              data-metro
              title={metro ? "Metronome on — clicks while the song plays (always while recording)" : "Metronome off (it still counts in and clicks while recording)"}
              aria-pressed={metro}
              onClick={toggleMetro}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path d="M6 1.5h4l3 13H3z M8 11.5 12 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
              </svg>
            </button>
          </>
        ) : (
          <button
            className={`song-rec ${tray.arrRec ? "on" : ""}`}
            title={tray.arrRec ? "Stop ARRANGEMENT RECORD — what was launched becomes clips on the timeline" : "ARRANGEMENT RECORD: launch clips and scenes; it is all written onto the timeline"}
            onClick={() => {
              if (locked) return;
              if (tray.arrRec) studio.stopArrangementRecord();
              else studio.startArrangementRecord();
            }}
          >
            ●
          </button>
        )}
        {tray.ov && <button
          className={`song-back ${tray.ov ? "on" : ""}`}
          title="Back to Arrangement — every track the launcher took over plays its timeline again"
          onClick={() => !locked && studio.backToArrangement()}
        >
          ↩ Arr
        </button>}
        {view === "session" && (
          <>
            <label className="song-snap" title="Global launch quantization — when a launched clip starts">
              ⏱
              <select
                value={String(studio.session.quant ?? bar)}
                disabled={locked}
                onChange={(e) => {
                  if (!locked) studio.setSession({ quant: Number(e.target.value) });
                  e.target.blur();
                }}
              >
                {QUANTS.map((q) => (
                  <option key={q.label} value={q.ticks(bar)}>
                    {q.label}
                  </option>
                ))}
              </select>
            </label>
            <button title="Stop all clips" onClick={() => !locked && studio.stopAllClips()}>
              ■ all
            </button>
            <button title="CAPTURE AND INSERT SCENE: what is playing now becomes a new scene row" onClick={() => !locked && studio.captureScene()}>
              ⊕▦
            </button>
          </>
        )}
        <button
          className={`song-loop ${studio.loop?.on ? "on" : ""}`}
          title="LOOP the arrangement between the brace (drag on the ruler to set it) · Ctrl/⌘ L: loop the selection"
          aria-pressed={!!studio.loop?.on}
          onClick={() => !locked && studio.setLoopBrace({ on: !studio.loop?.on })}
        >
          ⟳
        </button>
        <button className={`song-shelf-btn ${shelfOpen ? "on" : ""}`} title="Show or hide the SOUNDS shelf — what you can drag into the song" aria-pressed={shelfOpen} onClick={() => setShelfOpen((o) => !o)}>
          ♫
        </button>
        <div className="song-bpm">
          <button onClick={() => (locked ? undefined : studio.setTempo(Math.round(studio.bpm) - 1))} aria-label="Slower">
            −
          </button>
          <span ref={bpmEl} title={studio.tempoAutomated ? "The tempo now — following the arrangement's tempo points" : undefined}>{Math.round(studio.bpm)}</span>
          <button onClick={() => (locked ? undefined : studio.setTempo(Math.round(studio.bpm) + 1))} aria-label="Faster">
            +
          </button>
        </div>
        <button title="Undo (Ctrl/⌘ Z)" disabled={!studio.canUndo} onClick={() => (locked ? undefined : studio.undo())}>
          ↶
        </button>
        <button title="Redo (Ctrl/⌘ Shift Z)" disabled={!studio.canRedo} onClick={() => (locked ? undefined : studio.redo())}>
          ↷
        </button>
        {/* The selection's verbs live in its right-click menu and on keys (SongMenu): no row of words. */}
        {selBlocks.length > 1 && <span className="song-count">{selBlocks.length}</span>}
        <div className="song-zoom">
          <label className="song-snap" title="Snap grid — AUTO follows the zoom. Hold Shift while dragging to place freely.">
            ⊞
            <select
              value={snapMode}
              onChange={(e) => {
                const m = e.target.value as SnapMode;
                setSnapMode(m);
                save("htl:songSnap", m);
                e.target.blur(); // hand the keys back to the song
              }}
            >
              {SNAP_MODES.map((m) => (
                <option key={m} value={m}>
                  {m === "auto" ? `auto (${unit >= bar ? "bar" : unit === 960 ? "beat" : unit === 480 ? "1/8" : "1/16"})` : m}
                </option>
              ))}
            </select>
          </label>
          <button title="Zoom out (Ctrl/⌘ + wheel)" onClick={() => zoom(1 / 1.5)} disabled={ppb <= ZOOM_MIN}>
            ⊖
          </button>
          <button title="Zoom in (Ctrl/⌘ + wheel)" onClick={() => zoom(1.5)} disabled={ppb >= ZOOM_MAX}>
            ⊕
          </button>
        </div>
        <button
          className="song-export"
          title="Export the song as a WAV file"
          disabled={exporting === "…" || blocks.length === 0}
          onClick={async () => {
            if (locked) return;
            setExporting("…");
            const r = await engine.exportSong();
            if (!r.ok) {
              setExporting(`${r.missing.length} source${r.missing.length > 1 ? "s" : ""} unavailable`);
              return;
            }
            const a = document.createElement("a");
            a.href = URL.createObjectURL(r.wav);
            a.download = `htl-song-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.wav`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
            setExporting(null);
          }}
        >
          ⤓
        </button>
        {exporting && exporting !== "…" && <span className="song-msg">{exporting}</span>}
        <button className="song-close" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <div className="song-body">
      {shelfOpen && (
        <SoundShelf
          locked={locked}
          dragSrc={dragSrc}
          onPick={pick}
          library={library === null ? null : libItems}
          onForget={(key) => void removeSound(key.slice(4)).then(reloadLibrary)}
          kit={
            <KitPads
              kit={kit}
              bank={bank}
              onBank={setKitBank}
              locked={locked}
              grabDecks={grabDecks}
              grabFrom={grabFrom}
              onGrabFrom={setGrabDeck}
              dndType={DND}
              dragSrc={dragSrc}
              onPress={(i, how) => {
                if (how === "play") return engine.kitPress?.(i);
                if (how === "clear") return studio.loadPad(i, null);
                const g = grabFrom && deckGrabItem(grabFrom);
                if (g) studio.loadPad(i, padFrom(g));
              }}
              onLoad={(i, src, layer) => {
                const item = shelfItemOf(src);
                if (!item) return;
                const cur = kit[i];
                const p = padFrom(item);
                if (layer && cur) studio.loadPad(i, { ...cur, layers: [...(cur.layers ?? []), { source: p.source, srcBpm: p.srcBpm }].slice(0, 3) });
                else studio.loadPad(i, p);
              }}
              onEdit={(i) => (setEditing(null), setSample({ kind: "kit", i }))}
              onSave={(i) => {
                const p = kit[i];
                if (p) void addToLibrary({ name: p.name || "sound", source: p.source, srcBpm: p.srcBpm }).then((s) => s && reloadLibrary());
              }}
            />
          }
        />
      )}
      {view === "session" && lanes.length > 0 ? (
        <SessionGrid
          studio={studio}
          locked={locked}
          dndType={DND}
          onEdit={(id) => setEditing(id)}
          onDropSource={(src, lane, slot) => {
            if (locked) return;
            const item = shelfItemOf(src);
            if (item) studio.batch(() => (tempoFrom(item), studio.paste(shelfClip(item, { lane, startTick: 0 }, bar), { lane, slot })));
            else if (src === "capture") studio.capture({ lane, slot });
            else if (src === "A" || src === "B") engine.takeToSong(src, { lane, slot });
          }}
        />
      ) : lanes.length === 0 ? (
        <div className={`song-empty ${dropLane === "+" ? "drop" : ""}`} {...laneDrop(null)}>
          <button className="song-add" onClick={addTrack} disabled={locked}>
            + Track
          </button>
        </div>
      ) : (
        <div
          className="song-scroll"
          ref={scroller}
          onPointerDown={onBackDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={() => ((drag.current = null), setPreview(null))}
        >
          <div className="song-canvas" ref={canvas} style={{ width: NAME_W + songBars * ppb }}>
            <div
              className="song-ruler"
              title="Click: put the playhead here · drag: set the LOOP brace (drag its ends to move them)"
              onPointerDown={(e) => {
                e.stopPropagation();
                if (locked) return;
                if (e.button !== 0) return;
                capture(e);
                const t = tickAtX(e.clientX);
                const near = (tick: number) => Math.abs(x(tick) - (e.clientX - (canvas.current?.getBoundingClientRect().left ?? 0))) < 7;
                const lp = studio.loop;
                braceDrag.current = lp && near(lp.start) ? { mode: "start", x0: e.clientX, moved: false, t0: t } : lp && near(lp.end) ? { mode: "end", x0: e.clientX, moved: false, t0: t } : { mode: "new", x0: e.clientX, moved: false, t0: t };
              }}
              onPointerMove={(e) => {
                const d = braceDrag.current;
                if (!d || locked) return;
                if (!d.moved && Math.abs(e.clientX - d.x0) < 4) return;
                d.moved = true;
                const t = Math.max(0, snap(tickAtX(e.clientX), unit));
                const lp = studio.loop ?? { on: true, start: 0, end: bar };
                const next = d.mode === "start" ? { start: Math.min(t, lp.end - unit), end: lp.end } : d.mode === "end" ? { start: lp.start, end: Math.max(t, lp.start + unit) } : { start: Math.min(snap(d.t0, unit), t), end: Math.max(snap(d.t0, unit), t) };
                if (next.end > next.start) setBracePreview(next);
              }}
              onPointerUp={(e) => {
                if (locked) return;
                const d = braceDrag.current;
                braceDrag.current = null;
                const p = bracePreview;
                setBracePreview(null);
                if (!d) return;
                if (!d.moved) return void seekTo(e as unknown as React.MouseEvent<HTMLDivElement>);
                if (p) studio.setLoopBrace({ on: true, start: p.start, end: p.end });
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="song-ruler-pad" style={{ width: NAME_W }} />
              {braceShown ? <i className={`song-brace ${braceShown.on ? "on" : ""}`} style={{ left: x(braceShown.start), width: x(braceShown.end) - x(braceShown.start) }} /> : null}
              {Array.from({ length: songBars }, (_, i) =>
                i % labelEvery === 0 ? (
                  <span key={i} style={{ left: NAME_W + i * ppb }}>
                    {i + 1}
                  </span>
                ) : null,
              )}
            </div>
            <TempoRow studio={studio} locked={locked} nameW={NAME_W} width={NAME_W + songBars * ppb} x={x} tickAtX={tickAtX} bar={bar} />
            {lanes.map((l) => (
              <div
                key={l.id}
                data-lane={l.id}
                className={`song-lane ${dropLane === l.id ? "drop" : ""} ${tray.ov.split(",").includes(l.id) ? "overridden" : ""}`}
                style={{
                  height: LANE_H,
                  // Grid lines: bars strong, the snap step faint (only when it is wide enough to see).
                  backgroundImage: `linear-gradient(to right, var(--song-bar-line) 1px, transparent 1px)${(unit / bar) * ppb >= 10 && unit < bar ? ", linear-gradient(to right, var(--song-grid-line) 1px, transparent 1px)" : ""}`,
                  backgroundSize: `${ppb}px 100%${(unit / bar) * ppb >= 10 && unit < bar ? `, ${(unit / bar) * ppb}px 100%` : ""}`,
                  backgroundPosition: `${NAME_W}px 0${(unit / bar) * ppb >= 10 && unit < bar ? `, ${NAME_W}px 0` : ""}`,
                }}
                {...laneDrop(l.id)}
                onContextMenu={(e) => openMenu(e, l.id)}
              >
                <div className="song-lane-head" style={{ width: NAME_W }} onPointerDown={(e) => e.stopPropagation()}>
                  <div className="song-head-row">
                    <button
                      className={`song-arm ${armed === l.id ? "on" : ""}`}
                      title={armed === l.id ? "Armed — record goes here (click to disarm)" : "Arm this track for recording"}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (locked) return;
                        studio.arm(armed === l.id ? null : l.id);
                      }}
                    >
                      ●
                    </button>
                    {renaming === l.id ? (
                      <input
                        className="song-rename"
                        autoFocus
                        defaultValue={l.name}
                        maxLength={40}
                        onBlur={(e) => {
                          if (!locked) studio.renameLane(l.id, e.target.value);
                          setRenaming(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                          if (e.key === "Escape") setRenaming(null);
                        }}
                      />
                    ) : (
                      <span className="song-lane-name" title={`${l.name} — double-click to rename`} onDoubleClick={() => !locked && setRenaming(l.id)}>
                        {l.name}
                      </span>
                    )}
                    {l.out !== "master" && (
                      <span className="song-lane-out" title={`Plays LIVE through ${outLabel(l.out)} — its effects, its fader. Right-click the track to change.`}>
                        → {l.out.replace(":", "·")}
                      </span>
                    )}
                    <button className={`song-ms ${l.mute ? "mute" : ""}`} title={l.mute ? "Unmute" : "Mute"} aria-pressed={l.mute} onClick={() => !locked && studio.setLaneMix(l.id, { mute: !l.mute })}>
                      M
                    </button>
                    <button className={`song-ms ${l.solo ? "solo" : ""}`} title={l.solo ? "Unsolo" : "Solo"} aria-pressed={l.solo} onClick={() => !locked && studio.setLaneMix(l.id, { solo: !l.solo })}>
                      S
                    </button>
                    <button
                      className={`song-ms song-auto-btn ${autoShown.has(l.id) ? "auto" : ""}`}
                      title="AUTOMATION: show and draw this track's volume → pan → off"
                      aria-pressed={autoShown.has(l.id)}
                      onClick={() =>
                        setAutoShown((v) => {
                          const m = new Map(v);
                          const cur = m.get(l.id);
                          if (!cur) m.set(l.id, "gain");
                          else if (cur === "gain") m.set(l.id, "pan");
                          else m.delete(l.id);
                          return m;
                        })
                      }
                    >
                      {autoShown.get(l.id) === "pan" ? "Ap" : autoShown.get(l.id) === "gain" ? "Av" : "A"}
                    </button>
                    {((l.autoGain && l.autoOff) || (l.autoPan && l.autoPanOff)) && (
                      <button className="song-ms reenable" title="Re-enable automation (a hand on the fader overrode it)" onClick={() => !locked && studio.reEnableAutomation(l.id)}>
                        ↺
                      </button>
                    )}
                    <button className="song-del" title="Delete this track and its clips (undo brings them back)" onClick={() => !locked && studio.removeLane(l.id)}>
                      ✕
                    </button>
                  </div>
                  <div className="song-head-row">
                    <input
                      type="range"
                      className="song-vol"
                      min={0}
                      max={MAX_LANE_GAIN}
                      step={0.01}
                      value={fader(l.id, "gain", l.gain)}
                      disabled={locked}
                      title={`Level ${toDb(fader(l.id, "gain", l.gain))} — double-click: 0 dB`}
                      onChange={(e) => setFader(l.id, "gain", Number(e.target.value))}
                      onPointerUp={(e) => setFader(l.id, "gain", Number((e.target as HTMLInputElement).value), true)}
                      onDoubleClick={() => setFader(l.id, "gain", 1, true)}
                    />
                    <input
                      type="range"
                      className="song-pan"
                      min={-1}
                      max={1}
                      step={0.02}
                      value={fader(l.id, "pan", l.pan)}
                      disabled={locked}
                      title={`Pan ${(() => {
                        const p = fader(l.id, "pan", l.pan);
                        return Math.abs(p) < 0.01 ? "C" : `${Math.round(Math.abs(p) * 50)}${p < 0 ? "L" : "R"}`;
                      })()} — double-click: centre`}
                      onChange={(e) => setFader(l.id, "pan", Number(e.target.value))}
                      onPointerUp={(e) => setFader(l.id, "pan", Number((e.target as HTMLInputElement).value), true)}
                      onDoubleClick={() => setFader(l.id, "pan", 0, true)}
                    />
                  </div>
                </div>
                {recording && armed === l.id && <div className="song-block song-recclip" ref={recClip} />}
                {autoShown.has(l.id) && (
                  <AutomationLane
                    param={autoShown.get(l.id)}
                    studio={studio}
                    lane={l}
                    locked={locked}
                    x={x}
                    tickAtX={tickAtX}
                    snap={(t) => Math.max(0, snap(t, unit))}
                    width={songBars * ppb}
                    height={LANE_H}
                    left={NAME_W}
                  />
                )}
                {blocks
                  .filter((b) => b.lane === l.id)
                  .map((b) => {
                    const isSel = selSet.has(b.id);
                    const trim = isSel ? preview?.trims?.[b.id] : undefined;
                    const [start, len] = trim ?? [b.startTick, b.lengthTicks];
                    const moving = isSel && preview && (preview.dTicks || preview.dLane) && !preview.trims;
                    const cls = `song-block ${b.kind === "pads" ? "song-pads" : ""} ${isSel ? "sel" : ""} ${studio.overdubbing === b.id ? "overdub" : ""}`;
                    return (
                      <div key={b.id} style={{ display: "contents" }}>
                        <div
                          data-id={b.id}
                          className={`${cls} ${moving && !preview!.copy ? "moving" : ""}`}
                          style={{ left: x(start), width: Math.max(6, x(len) - NAME_W - 2), zIndex: zRank.get(b.id) }}
                          onPointerDown={(e) => onBlockDown(e, b.id)}
                          onDoubleClick={() => (b.kind === "pads" ? (setSample(null), setEditing(b.id)) : (setEditing(null), setSample({ kind: "clip", id: b.id })))}
                          title={b.kind === "pads" ? `${b.name ?? "Pad clip"} — drag to move (Ctrl/⌘-drag: copy) · edges trim` : "Drag to move (Ctrl/⌘-drag: copy) · edges trim"}
                        >
                          <span className="song-edge l" />
                          {wave(b, start, len, 0, LANE_H - 12)}
                          {contents(b, start, len, 0)}
                          {b.kind === "pads" && b.name && ppb >= 40 && <span className="song-clip-name">{b.name}</span>}
                          <span className="song-edge r" />
                        </div>
                        {moving ? (
                          <div
                            className={`${cls} ghost`}
                            style={{ left: x(b.startTick + preview!.dTicks), width: Math.max(6, x(b.lengthTicks) - NAME_W - 2), transform: `translateY(${preview!.dLane * rowPitch}px)` }}
                          >
                            {contents(b, b.startTick + preview!.dTicks, b.lengthTicks, preview!.dTicks)}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
              </div>
            ))}
            <div onContextMenu={(e) => openMenu(e, null)} className={`song-addrow ${dropLane === "+" ? "drop" : ""}`} style={{ width: NAME_W + songBars * ppb }} {...laneDrop(null)} title="Drop a sound here: it gets a new track">
              <button className="song-add" onClick={addTrack} onPointerDown={(e) => e.stopPropagation()} disabled={locked}>
                + Track
              </button>
            </div>
            {preview?.box && (
              <div
                className="song-box"
                style={{
                  left: Math.min(preview.box.x0, preview.box.x1),
                  top: Math.min(preview.box.y0, preview.box.y1),
                  width: Math.abs(preview.box.x1 - preview.box.x0),
                  height: Math.abs(preview.box.y1 - preview.box.y0),
                }}
              />
            )}
            <div className="song-head" ref={head} />
          </div>
        </div>
      )}
      {/* The clip's editor (hit grid / warp): under the timeline, or BESIDE it in a wide panel
          (song.css container query) — never over the kit. */}
      {(() => {
        const ed = (() => {
        const se = sampleEditor();
        if (se) return se;
        const clip = editing ? (studio.patterns.find((p) => p.id === editing) ?? studio.sessionClips.find((c): c is typeof c & { kind: "pads" } => c.id === editing && c.kind === "pads")) : null;
        if (clip) return <HitGrid studio={studio} clip={clip} locked={locked} padSource={(p) => engine.padSource?.(p) ?? null} onClose={() => setEditing(null)} onEditPad={(pad) => setSample({ kind: "clipPad", clip: clip.id, pad })} />;
        const audio = editing ? (studio.blocks.find((b) => b.id === editing) ?? studio.sessionClips.find((c): c is typeof c & { kind: "audio" } => c.id === editing && c.kind === "audio")) : null;
        return audio?.srcBpm ? <WarpEditor studio={studio} clip={audio as typeof audio & { srcBpm: number }} locked={locked} peaks={engine.clipPeaks(audio.source)} onsets={onsetsOf(audio.source)} onClose={() => setEditing(null)} onSample={() => (setEditing(null), setSample({ kind: "clip", id: audio.id }))} /> : null;
        })();
        // The editor in its own cell, with a SPLIT you drag (operator, 2026-12-02: "make this split
        // adjustable"): its width beside the timeline, its height under it. Remembered on this device.
        return ed ? (
          <div className="song-ed" ref={edCell}>
            <div className="song-ed-split" title="Drag to resize" {...splitProps} />
            {ed}
          </div>
        ) : null;
      })()}
      </div>
      {menu && (
        <SongMenu
          menu={menu}
          close={() => setMenu(null)}
          locked={locked}
          single={single}
          selCount={selBlocks.length}
          canSplit={selBlocks.some((b) => studio.positionTick > b.startTick && studio.positionTick < b.startTick + b.lengthTicks)}
          canPaste={!!clipboard.current?.length}
          lane={lanes.find((l) => l.id === menu.lane) ?? null}
          act={{
            edit: editSel,
            split: () => splitSel(),
            duplicate: duplicateSel,
            copy: copySel,
            cut: () => (copySel(), deleteSel()),
            del: deleteSel,
            loop: () => {
              const a = Math.floor(Math.min(...selBlocks.map((b) => b.startTick)) / bar) * bar;
              const z = Math.ceil(Math.max(...selBlocks.map((b) => b.startTick + b.lengthTicks)) / bar) * bar;
              studio.setLoopBrace({ on: true, start: a, end: Math.max(z, a + bar) });
            },
            more: () => single && studio.resizeBlock(single.id, single.lengthTicks + (single.loopTicks ?? single.lengthTicks)),
            fewer: () => single && studio.resizeBlock(single.id, single.lengthTicks - (single.loopTicks ?? single.lengthTicks)),
            quantize: quantizeSel,
            overdub: overdubSel,
            toSession: () => studio.batch(() => selBlocks.forEach((b) => studio.toSlot(b.id))),
            toScene: () => studio.rangeToScene(Math.min(...selBlocks.map((b) => b.startTick)), Math.max(...selBlocks.map((b) => b.startTick + b.lengthTicks))),
            rename: () => setRenaming(menu.lane),
            mute: () => toggleLane(menu.lane, "mute"),
            solo: () => toggleLane(menu.lane, "solo"),
            arm: () => menu.lane && studio.arm(armed === menu.lane ? null : menu.lane),
            removeTrack: () => menu.lane && studio.removeLane(menu.lane),
            // Under the tracks (no track there): the beat gets a track of its own.
            newBeat: () => newBeat(menu.lane ?? studio.addLane("Beat"), menu.kind === "timeline" ? menu.tick : undefined),
            newTrack: addTrack,
            paste: () => paste(menu.tick),
            playFrom: () => studio.play(Math.floor(menu.tick / bar) * bar),
            loopHere: () => {
              const a = Math.floor(menu.tick / bar) * bar;
              studio.setLoopBrace({ on: true, start: a, end: a + 4 * bar });
            },
            selectAll: () => setSel(blocks.map((b) => b.id)),
          }}
          armed={armed === menu.lane}
          outs={laneOuts()}
          onOut={(o) => menu.lane && studio.setLaneOut(menu.lane, o as LaneOut)}
        />
      )}
    </div>
    </div>
  );
}
