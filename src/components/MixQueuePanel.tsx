import { displayTrack } from "../util/format";
import { Ticker } from "./lib/Ticker";
import { useContext, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { SpineContext } from "../App/spine";
import { peaksIn, useDeckWaves } from "../htl/state/deckWaves";
import { chooseMixOut } from "../htl/automix/mixPoints";
import { nearestDownbeat } from "../htl/analysis";
import type { Pyramid } from "../htl/analysis/analyze";
import { createPortal } from "react-dom";
import { ToolbarHostContext } from "./lib/toolbarHost";
import type { Library } from "@htl";
import { trackKey } from "@htl/library";
import {
  type AutoMixStatus,
  type EnergyArc,
  type AutoMixMirror,
  type MixQueue,
  type TrackMeta,
  type QueueSource,
  previewPlan,
  transitionLabel,
  planTier,
} from "@htl";
import { TRACK_DND_MIME, TrackTable, type TrackTableHandle } from "./TrackTable";
import type { Ref } from "react";
import { autoLine, fmtClock } from "./automixStatus";
import { Menu } from "./ContextMenu";
import { MetaChip } from "./MetaChip";

// The auto-mix "up next" panel: curate the queue, see how each pair will transition,
// and drive the auto-DJ (mix now / skip / hold). Radio mode tops itself up from the
// playing track; playlist mode seeds from a saved library playlist. The upcoming list
// renders through the shared TrackTable (same look/columns/sort as the library +
// search) — this component owns only the queue-specific chrome: the now-playing strip,
// the seed dropdown, the per-pair transition badge column, and the transport controls.

interface Props {
  queue: MixQueue;
  status: AutoMixStatus;
  library: Library;
  mirror?: AutoMixMirror | null; // in a session, the HOST's queue/status — render its tracks
  // Queue mutations route through one authority (host local, or remote → intent → host).
  // In a session the panel renders the host's mirror but edits flow back as intents, so a
  // controlling remote can add/remove/move even while mirroring.
  edit: {
    add: (t: TrackMeta) => void;
    addNext: (t: TrackMeta) => void;
    remove: (videoId: string) => void;
    move: (from: number, to: number) => void;
  };
  canEdit: boolean; // host/solo, or a controlling remote — may mutate the queue
  /** May this device ARM auto-mix? Host only (operator ruling, thread cb9000d2). Auto-mix drives
   *  both decks AND the crossfader, so a seat that cannot move the board could never complete a
   *  transition — and the automix intent carries no deck, so the server refuses it outright. Say
   *  so on the control rather than letting it look live and do nothing. */
  canAuto: boolean;
  onLoad: (deckId: "A" | "B", track: TrackMeta) => void;
  deckLoaded?: { A: string | null; B: string | null };
  deckColors?: { A: string; B: string };
  onToggleAuto: () => void;
  onMixNow: () => void;
  onSkip: () => void;
  onHold: () => void;
  onClose: () => void;
  embedded?: boolean; // rendered inside the library content area (not a floater)
  /** The library's handle on the visible table, so the board's browse encoder and LOAD buttons
   *  work on the queue too (they reach the table through this). */
  tableRef?: Ref<TrackTableHandle>;
  // The rest of the library row menu (operator, 2026-11-05: "fix the right click context menu on
  // queue songs so i can do the same actions as on the other library menus").
  playlists?: { id: string; name: string }[];
  onAddToPlaylist?: (playlistId: string, track: TrackMeta) => void;
  onCreatePlaylistWith?: (tracks: TrackMeta[]) => void;
  onAddToCollection?: (track: TrackMeta) => void;
  inCollection?: (videoId: string) => boolean;
}



// The energy shapes, each drawn as the curve it means (flat, rising, up-and-down) — a picture says
// "Build" faster than the word does — and spelled out in a sentence under the buttons.
const ARCS: { v: EnergyArc; label: string; path: string; says: string }[] = [
  { v: "ride", label: "Steady", path: "M1 6 H21", says: "Keeps the energy about where it is now." },
  { v: "build", label: "Rising", path: "M1 10 C8 10 14 6 21 2", says: "Each track a little more energetic than the last." },
  { v: "journey", label: "Peak", path: "M1 10 C6 10 8 2 11 2 C14 2 16 10 21 10", says: "Rises to a peak, then winds back down." },
];

// One side of the stage: a deck-coloured card (the colour of the deck the track is on, when it is on
// one), cover art with the deck letter on it, the title, and the numbers a DJ reads at a glance.
const mmss = (sec: number | null | undefined): string | null => {
  if (!sec || !isFinite(sec) || sec <= 0) return null;
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
};

type LaneWaves = {
  now: Pyramid;
  next: Pyramid | null;
  /** Where the incoming track is now: its cue point before the mix, its playhead during it. */
  incPos: number | null;
  /** Seconds into the blend where the bass changes hands (null: no swap). */
  swapAt: number | null;
  /** NEXT's title, drawn where its waveform would be while it is not on a deck yet. */
  nextTitle?: string | null;
};

// ★ THE TWO TRACKS ON ONE TIME AXIS (operator, 2026-11-24, on the mockup: "the overlapping waveforms
// is a good idea"). The end of NOW in its deck's colour runs into the start of NEXT in its own, laid
// where they will actually play: NEXT starts at the mix point, from its cue. The overlap is the
// blend window, outlined before and filling during the mix; the bass swap is a tick on it and the
// playhead a white line. Drawn on a canvas each time the panel redraws (every half second).
function MixLane({ now, next, incPos, swapAt, nextTitle, pos, mixAt, blendSec, progress, dur }: LaneWaves & { pos: number | null; mixAt: number | null; blendSec: number | null; progress: number | null; dur: number | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const g = c.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const cs = getComputedStyle(c);
    const nowCol = cs.getPropertyValue("--now-col").trim() || "#2fd0f0";
    const nextCol = cs.getPropertyValue("--next-col").trim() || "#ff5aa8";
    const step = 3; // px per column: a bar 2 px wide and a 1 px gap
    const cols = Math.floor(w / step);
    const mid = h / 2;
    const amp = h / 2 - 3;
    // ★ NO MIX PLANNED YET (AUTO off, or no exit chosen): the whole playing track, played part bright,
    // the rest dim, and the playhead (operator, 2026-11-24, screenshot of the lane as a bare bar).
    if (mixAt == null || !blendSec) {
      const len = dur && dur > 0 ? dur : now.length / now.sampleRate;
      const peaks = peaksIn(now, 0, len, cols);
      const playedTo = pos != null ? (pos / len) * w : 0;
      g.fillStyle = nowCol;
      for (let i = 0; i < cols; i++) {
        const v = Math.max(0.04, peaks[i]) * amp;
        g.globalAlpha = i * step < playedTo ? 0.9 : 0.35;
        g.fillRect(i * step, mid - v, step - 1, v * 2);
      }
      g.globalAlpha = 1;
      if (pos != null) {
        g.fillStyle = "#ffffff";
        g.shadowColor = "rgba(255, 255, 255, 0.6)";
        g.shadowBlur = 6;
        g.fillRect(Math.round(playedTo) - 1, 0, 2, h);
        g.shadowBlur = 0;
      }
      return;
    }
    // The view: a run-up before the window, the window, and some of NEXT after it.
    const pre = Math.max(12, blendSec * 1.1);
    const post = Math.max(8, blendSec * 0.6);
    const t0 = mixAt - pre;
    const t1 = mixAt + blendSec + post;
    const x = (t: number) => ((t - t0) / (t1 - t0)) * w;
    const drawWave = (peaks: Float32Array, from: number, col: string, alpha: (t: number) => number) => {
      g.fillStyle = col;
      for (let i = 0; i < cols; i++) {
        const t = t0 + ((i + 0.5) / cols) * (t1 - t0);
        if (t < from) continue;
        const a = alpha(t);
        if (a <= 0) continue;
        const v = Math.max(0.04, peaks[i]) * amp;
        g.globalAlpha = a;
        g.fillRect(i * step, mid - v, step - 1, v * 2);
      }
      g.globalAlpha = 1;
    };
    const end = mixAt + blendSec;
    // NOW: bright where it has played, softer ahead, fading out across the window, gone after. The
    // window reads as what it is — a crossfade — without a word drawn on it (operator, 2026-11-25:
    // "the title in the waveform does not look good, just need to show transition points").
    const ahead = (t: number) => (pos != null && t > pos ? 0.6 : 0.9);
    drawWave(peaksIn(now, t0, t1, cols), -Infinity, nowCol, (t) => (t < mixAt ? ahead(t) : t < end ? ahead(t) * (1 - (0.85 * (t - mixAt)) / blendSec) : 0));
    // NEXT: from the mix point, at its own position (its cue before the mix, its playhead during it).
    if (next && incPos != null) {
      const ref0 = progress != null && pos != null ? pos : mixAt; // the NOW-time incPos corresponds to
      const n0 = incPos + (t0 - ref0);
      const n1 = incPos + (t1 - ref0);
      g.globalCompositeOperation = "lighter";
      drawWave(peaksIn(next, n0, n1, cols), mixAt, nextCol, (t) => (t < end ? 0.25 + (0.6 * (t - mixAt)) / blendSec : 0.85));
      g.globalCompositeOperation = "source-over";
    }
    // NEXT not on a deck yet (no waveform to draw): a stand-in in its colour, fading in across the
    // window and steady after it, so the crossfade is visible before its real shape is known.
    if (!next && nextTitle) {
      g.fillStyle = nextCol;
      for (let i = 0; i < cols; i++) {
        const t = t0 + ((i + 0.5) / cols) * (t1 - t0);
        if (t < mixAt) continue;
        g.globalAlpha = t < end ? 0.08 + (0.42 * (t - mixAt)) / blendSec : 0.5;
        const v = amp * (0.5 + 0.22 * Math.sin(i * 0.9) * Math.sin(i * 0.23));
        g.fillRect(i * step, mid - v, step - 1, v * 2);
      }
      g.globalAlpha = 1;
    }
    // The window: filled up to the playhead during the mix, outlined either way.
    const wx0 = x(mixAt);
    const wx1 = x(end);
    if (progress != null) {
      const grad = g.createLinearGradient(wx0, 0, wx1, 0);
      grad.addColorStop(0, nowCol);
      grad.addColorStop(1, nextCol);
      g.globalAlpha = 0.22;
      g.fillStyle = grad;
      g.fillRect(wx0, 2, (wx1 - wx0) * progress, h - 4);
      g.globalAlpha = 1;
    }
    g.strokeStyle = nextCol;
    g.lineWidth = 1.5;
    g.beginPath();
    g.roundRect(wx0, 1.5, wx1 - wx0, h - 3, 5);
    g.stroke();
    // The bass swap: a tick on the window.
    if (swapAt != null) {
      const sx = x(mixAt + swapAt);
      g.fillStyle = "rgba(232, 233, 238, 0.55)";
      g.fillRect(Math.round(sx), 3, 1, h - 6);
    }
    // Still on its way: a small arrow at the left edge says the playhead is coming from off-screen.
    if (pos != null && pos < t0) {
      g.fillStyle = "rgba(255, 255, 255, 0.7)";
      g.beginPath();
      g.moveTo(2, mid);
      g.lineTo(8, mid - 5);
      g.lineTo(8, mid + 5);
      g.closePath();
      g.fill();
    }
    // The playhead, where it is on screen.
    if (pos != null && pos >= t0 && pos <= t1) {
      const px = x(pos);
      g.fillStyle = "#ffffff";
      g.shadowColor = "rgba(255, 255, 255, 0.6)";
      g.shadowBlur = 6;
      g.fillRect(Math.round(px) - 1, 0, 2, h);
      g.shadowBlur = 0;
    }
  });
  return <canvas ref={ref} className="mixq-lane" aria-hidden="true" />;
}

// ★ THE MIX TIMELINE (operator, 2026-11-24: the middle of the stage "is a bit uncanny, and hard to keep
// balanced, wastes a lot of space"; chose "Mix timeline" over a badge on NEXT or one joined card). The
// pill on a wire between the cards is gone. One slim strip says WHAT the move is (name, bars), WHEN
// (where it starts and ends in the playing track, drawn on that track's length) and HOW LONG until
// it starts, or how long it has left. Before the mix the window is outlined; as the blend runs it
// fills from the playing deck's colour to the incoming one's.
function MixTimeline({
  name,
  bars,
  dur,
  pos,
  mixAt,
  blendSec,
  progress,
  status,
  soon,
  title,
  lane,
}: {
  name: string;
  bars: number | null | undefined;
  dur: number | null;
  pos: number | null;
  mixAt: number | null;
  blendSec: number | null;
  progress: number | null;
  status: string | null;
  soon: boolean;
  title?: string;
  /** Both tracks' waveforms, for the overlapping lane; without them the strip draws the plain bar. */
  lane?: LaneWaves | null;
}) {
  const pct = (t: number) => (dur && dur > 0 ? `${Math.max(0, Math.min(100, (t / dur) * 100))}%` : "0%");
  const end = mixAt != null && blendSec != null && dur ? Math.min(dur, mixAt + blendSec) : null;
  return (
    <div className={`mixq-line${progress != null ? " is-mixing" : ""}${soon ? " is-soon" : ""}`} title={title}>
      <span className="mixq-line-move">
        {/* "Filter 8" → "Filter" + "8 bars": the label's number is the length, said once */}
        <span className="mixq-line-name">{bars ? name.replace(/\s+\d+$/, "") : name}</span>
        {bars ? <span className="mixq-line-bars">{bars} bars</span> : null}
      </span>
      {lane ? (
        <MixLane {...lane} pos={pos} mixAt={mixAt} blendSec={blendSec} progress={progress} dur={dur} />
      ) : (
      <span className="mixq-line-track" aria-hidden="true">
        {pos != null && dur ? <span className="mixq-line-played" style={{ width: pct(pos) }} /> : null}
        {mixAt != null && dur ? (
          <span className="mixq-line-window" style={{ left: pct(mixAt), width: end != null ? `calc(${pct(end)} - ${pct(mixAt)})` : "3px" }}>
            {progress != null && <span className="mixq-line-blend" style={{ width: `${Math.round(progress * 100)}%` }} />}
          </span>
        ) : null}
        {pos != null && dur ? <span className="mixq-line-head" style={{ left: pct(pos) }} /> : null}
      </span>
      )}
      <span className="mixq-line-when">
        {status && <span className="mixq-line-clock">{status}</span>}
        {mixAt != null && (
          <span className="mixq-line-span">
            {mmss(mixAt)}
            {end != null ? ` → ${mmss(end)}` : ""}
          </span>
        )}
      </span>
    </div>
  );
}

// One side of the stage. Both cards share ONE structure so they read as a pair (operator,
// 2026-11-05: "lots of empty space wasted in these cards, need a more standardized structured
// layout"): art · who/what · a fixed block of BPM / KEY / TIME columns, labelled, always in the same
// place — the numbers a DJ compares across the two decks line up with each other.
function TrackCard({ t, side, deck, empty }: { t: TrackMeta | null; side: "now" | "next"; deck: "A" | "B" | null; empty: string }) {
  const kicker = (
    <span className="mixq-card-kicker">
      {side === "now" ? "Now" : "Next"}
      {deck && (
        <span className="mixq-card-deck" title={`On deck ${deck}`}>
          {deck}
        </span>
      )}
    </span>
  );
  if (!t) {
    return (
      <div className={`mixq-card ${side} is-empty`}>
        <div className="mixq-card-text">
          {kicker}
          <span className="mixq-card-empty">{empty}</span>
        </div>
      </div>
    );
  }
  const d = displayTrack(t.title, t.artist);
  const stats: [string, string | null][] = [
    ["BPM", t.bpm ? String(Math.round(t.bpm)) : null],
    ["Key", t.key ?? null],
    ["Time", mmss(t.duration)],
  ];
  return (
    <div className={`mixq-card ${side}`}>
      {t.thumbnail ? <img className="mixq-card-art" src={t.thumbnail} alt="" loading="lazy" /> : <span className="mixq-card-art is-blank" aria-hidden="true" />}
      <div className="mixq-card-text">
        {kicker}
        {/* One line each, scrolling when long (the deck title's ticker), so NOW and NEXT are always
            the same height (operator, 2026-11-11: a two-line title made the cards unequal). */}
        <span className="mixq-card-title" title={t.title}>
          <Ticker>{d.title || t.videoId}</Ticker>
        </span>
        <span className="mixq-card-artist">
          <Ticker>{d.artist}</Ticker>
        </span>
      </div>
      <dl className="mixq-card-stats">
        {stats.map(([k, v]) => (
          <div key={k} className={`mixq-stat stat-${k.toLowerCase()}`}>
            <dt>{k}</dt>
            <dd>
              <MetaChip kind={k === "BPM" ? "bpm" : k === "Key" ? "key" : "time"}>{v}</MetaChip>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// What the middle of the stage says above the clock, in two or three words.
function kickerFor(tone: string, waitHeadline: string): string {
  switch (tone) {
    case "mix":
      return "Mixing";
    case "hold":
      return "Holding";
    case "manual":
      return "Your fader";
    case "wait":
      return waitHeadline;
    default:
      return "Mix in";
  }
}

export function MixQueuePanel({ queue, status, library, mirror, edit, canEdit, canAuto, onLoad, deckLoaded, deckColors, onToggleAuto, onMixNow, onSkip, onHold, onClose, embedded, tableRef, playlists, onAddToPlaylist, onCreatePlaylistWith, onAddToCollection, inCollection }: Props) {
  // `mirror` only chooses the DISPLAY source (a session renders the host's queue). Editing
  // is gated separately by `canEdit`: a controlling remote mutates the host's queue via
  // intents (routed through `edit`), so it can add/remove/move while still mirroring. Seed
  // + mode stay host-only (the radio engine), shown only when we own the queue (`!mirror`).
  const ownsSeed = !mirror; // seed/mode dropdown only where the local queue is the source
  const [dropping, setDropping] = useState(false);
  // The playlist the queue was loaded from (by this panel), so the picker can NAME it; and whether
  // the user pressed "Playlist" but has not picked one yet (nothing changes until they do).
  const [seededFrom, setSeededFrom] = useState<string | null>(null);
  // The playlist picker is the app's own menu (ContextMenu's Menu, the one the FX presets, the
  // sampler and the I/O pickers use), opened under the Playlist chip — not a native <select>,
  // which rendered as the OS's white box in the middle of a dark bar (operator, 2026-11-05).
  const [plMenu, setPlMenu] = useState<{ x: number; y: number } | null>(null);
  const seededName = seededFrom ? library.playlists.find((p) => p.id === seededFrom)?.name ?? null : null;

  // Drag a track in from the library / search / a deck to append it to the queue. The
  // payload is the shared TRACK_DND_MIME track array. Intra-list reorder drags also carry
  // ROW_INDEX_MIME and are handled by the rows themselves — skip those here so a row move
  // doesn't double as an add. Routed through `edit` so a remote's add reaches the host.
  const onDropTracks = (e: DragEvent) => {
    setDropping(false);
    if (!canEdit || e.dataTransfer.types.includes("application/x-htl-row-index")) return;
    const raw = e.dataTransfer.getData(TRACK_DND_MIME);
    if (!raw) return;
    e.preventDefault();
    try {
      const tracks = JSON.parse(raw) as TrackMeta[];
      for (const t of tracks) if (t?.videoId) edit.add(t);
    } catch {
      /* malformed payload — ignore */
    }
  };
  const st = mirror?.status ?? status;
  const mode = mirror?.mode ?? queue.mode;
  const current = mirror ? mirror.current : queue.current;
  const upcoming = mirror ? mirror.upcoming : queue.upcoming;
  const enabled = st.enabled;

  // Resolve each playlist's trackKeys against the collection so we can seed the queue.
  const byKey = useMemo(() => {
    const m = new Map<string, TrackMeta>();
    for (const t of library.collection) m.set(trackKey(t), t);
    return m;
  }, [library.collection]);

  const seedPlaylist = (playlistId: string) => {
    const pl = library.playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    const tracks = pl.trackKeys.map((k) => byKey.get(k)).filter((t): t is TrackMeta => !!t);
    if (!tracks.length) return;
    queue.loadTracks(tracks, { smartSort: queue.smartSort, mode: "playlist" });
  };

  // ★ THE QUEUE HEADER, AS SMALL AS IT CAN BE (operator, 2026-11-04: "all this auto off and big turn
  // auto on button is redundant, remove it. also remove text ... reorganize it so its more tracks
  // less slop and bloat"). The list is the instrument; the header is three thin lines at most:
  //   1. NOW → NEXT, one line each side.
  //   2. Only while AUTO runs: what it is doing (the explanation is the tooltip) and Mix now /
  //      Skip / Hold as small buttons on the same line, with the mix progress under it. AUTO off
  //      shows nothing here — the AUTO button in the top bar is the way in.
  //   3. Tracks (Suggestions | Playlist) and Energy on ONE row; what each means is its tooltip.
  const next = upcoming[0] ?? null;
  const engine = useContext(SpineContext)?.engine ?? null; // null outside the app (tests)
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!current) return;
    const id = setInterval(() => redraw((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [current]);
  const line = autoLine(st, next ? displayTrack(next.title, next.artist).title || next.videoId : null);
  const progress = st.phase === "mixing" && st.mixProgress != null ? st.mixProgress : null;
  const playlistHint =
    mode === "playlist"
      ? `Plays ${seededName ? `“${seededName}”` : "the playlist"} in order${queue.augment ? ", then keeps going with suggestions" : ""}.`
      : "Pick a playlist; it replaces the suggested tracks (tracks you added stay).";
  // ★ THE STAGE (operator, 2026-11-04: "this auto mix ui/ux needs a ton of work, does not look
  // good ... redesign this make it look cool"). NOW and NEXT are cards in the colours of their decks,
  // and the gap between them is the transition itself: its name, a big clock, and a small crossfader
  // whose knob sits on NOW until the mix starts and then slides across to NEXT as the blend runs.
  // Round two (operator: "the middle part is wasting a lot of space ... has to work on mobile ...
  // toggles are unintegrated"): the middle is a narrow column, and every control — tracks source,
  // energy, Mix now / Skip / Hold — sits in ONE bar under the stage, one chip style, icons-only on
  // phones.
  const nowDeck: "A" | "B" | null = current ? (deckLoaded?.A === current.videoId ? "A" : deckLoaded?.B === current.videoId ? "B" : null) : null;
  const nextDeck: "A" | "B" | null = next ? (deckLoaded?.A === next.videoId ? "A" : deckLoaded?.B === next.videoId ? "B" : null) : null;
  // Colour each side by its deck; a track not on a deck yet takes the deck it is heading for.
  const nowCol = nowDeck ?? st.liveDeck ?? "A";
  const nextCol = nextDeck ?? (nowCol === "A" ? "B" : "A");
  const pv = current && next ? previewPlan(current, next) : null;
  const planName = enabled && st.planLabel ? st.planLabel : pv?.plan.confident ? transitionLabel(pv.plan) : null;
  const tone = enabled ? line.tone : "idle";
  const clock = enabled && st.countdownSec != null && !st.held && tone !== "wait" && tone !== "manual" ? fmtClock(st.countdownSec) : null;
  // The timeline's numbers. The live track's length and playhead (read every half second while the
  // stage is up), the blend's length — measured once it runs, estimated from its bars until then —
  // and what the right end says: the clock, or what AUTO is waiting on.
  const liveId = (enabled ? st.liveDeck : null) ?? nowDeck;
  const liveDur = (enabled ? st.liveDuration : null) ?? current?.duration ?? null;
  const livePos = liveId && engine ? engine.deck(liveId).position() : null;
  // AUTO off still has a next track: plan the move the panel would name (8 bars when unsure).
  const planBars = st.plan?.bars ?? (pv?.plan.confident ? pv.plan.bars : next ? 8 : null);
  const liveBpm = current?.bpm ?? (liveId && engine ? engine.deck(liveId).beatgrid?.bpm ?? null : null);
  const blendSec =
    progress != null && st.countdownSec != null && progress < 0.98
      ? st.countdownSec / (1 - progress)
      : planBars && liveBpm
        ? (planBars * 4 * 60) / liveBpm
        : null;
  // ★ A TO B EVEN WITHOUT AUTO (operator, 2026-11-25: "even with no auto it should show a more lively
  // song a to song b situation for the main song and the upcoming song"). Where AUTO WOULD leave the
  // playing track for the next one: the same rule it uses (mixPoints.chooseMixOut — the last chorus's
  // end, else the latest section that leaves room), on a bar line, from the deck's own structure.
  const previewMixAt = (() => {
    if (enabled || !next || !engine || !liveId || !blendSec) return null;
    const d = engine.deck(liveId);
    const g = d.beatgrid;
    const dur = d.duration;
    if (!dur) return null;
    const lastSound = g?.lastSound && g.lastSound > dur * 0.5 ? g.lastSound : dur;
    const sections = { starts: g?.phrases ? Array.from(g.phrases) : [], labels: g?.phraseLabels ?? [], names: g?.phraseNames, firstSound: g?.firstSound ?? 0, lastSound, duration: dur };
    const floor = (livePos ?? 0) + 8;
    const t = chooseMixOut(sections, blendSec, 4, floor);
    return g ? nearestDownbeat(g, t, floor) : t;
  })();
  // The lane's waveforms: the live deck's track and, once it sits on the other deck, the next one.
  const waves = useDeckWaves();
  const incId: "A" | "B" | null = st.nextOnDeck?.deck ?? nextDeck;
  // ★ FIND THE TRACK'S WAVEFORM ON WHICHEVER DECK HOLDS IT (operator, 2026-11-25, a screenshot of AUTO
  // on with the lane fallen back to a bare bar). Matching only `liveId` against the queue's id lost it
  // whenever the two disagreed, so: the deck that holds the track, else the deck the mixer says is live
  // (for NOW) or is cueing (for NEXT).
  const waveOf = (vid: string | undefined, fallback: "A" | "B" | null) => {
    if (vid) for (const d of ["A", "B"] as const) if (waves[d].videoId === vid && waves[d].pyramid) return waves[d].pyramid;
    return fallback ? waves[fallback].pyramid : null;
  };
  const nowWave = current ? waveOf(current.videoId, liveId) : null;
  const nextWave = next ? waveOf(next.videoId, incId && incId !== liveId ? incId : null) : null;
  const barSec = current?.bpm ? 240 / current.bpm : null;
  const swapBar = st.plan?.bassSwapBar ?? (pv?.plan.confident ? pv.plan.bassSwapBar : null);
  const laneWaves: LaneWaves | null = nowWave
    ? {
        now: nowWave,
        next: nextWave,
        incPos: nextWave && incId && engine ? engine.deck(incId).position() : null,
        nextTitle: next ? displayTrack(next.title, next.artist).title || null : null,
        swapAt: swapBar != null && swapBar > 0 && barSec ? swapBar * barSec : null,
      }
    : null;
  const statusText = !enabled
    ? // AUTO off: no mix to count down to, so the time the playing track has left
      livePos != null && liveDur
      ? `−${fmtClock(Math.max(0, liveDur - livePos))}`
      : null
    : tone === "mix" && clock
      ? `${clock} left`
      : clock
        ? `in ${clock}`
        : kickerFor(tone, line.chip ?? line.headline);
  // The approach: how far the live track has come toward its mix point (0 → 1), then the blend.
  const approach =
    progress != null ? 1 : st.mixOutTime != null && st.countdownSec != null && st.mixOutTime > 0 ? Math.max(0, Math.min(1, 1 - st.countdownSec / st.mixOutTime)) : 0;
  const stageStyle = {
    ["--now-col" as string]: deckColors?.[nowCol] ?? "var(--neon-cyan)",
    ["--next-col" as string]: deckColors?.[nextCol] ?? "var(--neon-pink)",
    ["--p" as string]: String(progress ?? 0),
    ["--approach" as string]: String(approach),
  };
  const autoBtns = enabled && (
    <span className="mixq-group mixq-auto-ctl" role="group" aria-label="AUTO">
      <button className="mixq-chip" aria-label="Mix now" onClick={onMixNow} disabled={!next} title="Start the mix into the next track now, from here">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3l6 5-6 5zM8 3l6 5-6 5z" /></svg>
        <span className="mixq-chip-label">Mix now</span>
      </button>
      <button className="mixq-chip" aria-label="Skip" onClick={onSkip} disabled={!next} title="Drop the next track from the queue; the one after it moves up">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l7 5-7 5zM11 3h2v10h-2z" /></svg>
        <span className="mixq-chip-label">Skip</span>
      </button>
      <button
        className={`mixq-chip${st.held ? " on hold" : ""}`}
        aria-label="Hold"
        onClick={onHold}
        aria-pressed={!!st.held}
        title={st.held ? "Stop holding: AUTO mixes at the usual point again" : "Stay on this track: no mix until you press Hold again or Mix now"}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3h3v10H4zM9 3h3v10H9z" /></svg>
        <span className="mixq-chip-label">{st.held ? "Holding" : "Hold"}</span>
      </button>
    </span>
  );
  // ★ THE SOURCE SWITCH AND THE ENERGY ARC SIT IN THE LIBRARY'S TITLE ROW, centred between the title and − / ＋ (operator,
  // 2026-11-17: "move radio/playlist selector to the same row where the + - buttons are, middle centered").
  // The row already hosts a table's toolbar (ToolbarHostContext); the queue's table has none, so the slot
  // is free. Without a host (the queue outside the Library) it stays in the panel's own bar.
  // The energy arc (Steady / Rising / Peak) goes up there too, beside it (operator: "keep them, just move it
  // to the same place").
  const headHost = useContext(ToolbarHostContext);
  // ★ ON A WIDE DESKTOP, Mix now / Skip / Hold join that row too, in the middle between the source and
  // the energy arc (operator, 2026-11-25: "in desktop mode the mix skip hold controls can be on the same
  // row as suggestion/playlist and steady/rising/peak, in the middle. but this only works on desktop
  // wide screen"). Rendered in both places; CSS shows exactly one by viewport width.
  const headAuto = headHost && autoBtns ? <span className="mixq-head-auto">{autoBtns}</span> : null;
  const sourceSwitch = (
    <>
          {ownsSeed && (
        <span className="mixq-group mixq-source" role="group" aria-label="Where the next tracks come from">
          <button
            className={`mixq-chip${mode !== "playlist" ? " on" : ""}`}
            aria-label="Suggestions"
            aria-pressed={mode !== "playlist"}
            title="Tracks that fit what is playing, picked again as each one starts"
            onClick={() => {
              if (mode === "playlist") queue.loadTracks([], { mode: "radio" });
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM4.5 4.5a5 5 0 0 0 0 7M11.5 4.5a5 5 0 0 1 0 7M2.5 2.5a8 8 0 0 0 0 11M13.5 2.5a8 8 0 0 1 0 11" /></svg>
            <span className="mixq-chip-label">Suggestions</span>
          </button>
          <button
            className={`mixq-chip${mode === "playlist" || plMenu ? " on" : ""}`}
            aria-label={seededName && mode === "playlist" ? `Playlist: ${seededName}` : "Playlist"}
            aria-pressed={mode === "playlist"}
            aria-haspopup="menu"
            aria-expanded={!!plMenu}
            disabled={!library.playlists.length}
            title={library.playlists.length ? playlistHint : "Make a playlist in the Library first"}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setPlMenu(plMenu ? null : { x: r.left, y: r.bottom + 4 });
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h9M2 8h9M2 12h6M13 9v5M11 12.5a2 2 0 1 0 2 0" /></svg>
            <span className="mixq-chip-label">{mode === "playlist" && seededName ? seededName : "Playlist"}</span>
            <svg className="mixq-chip-caret" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" /></svg>
          </button>
        </span>
      )}
      {plMenu && (
        <Menu sheet x={plMenu.x} y={plMenu.y} head="PLAY FROM" onClose={() => setPlMenu(null)}>
          {library.playlists.map((p) => (
            <button
              key={p.id}
              className={`fx-palette-item mixq-pl-item ${mode === "playlist" && seededFrom === p.id ? "sel" : ""}`}
              role="menuitem"
              title={`Play “${p.name}” in order${queue.augment ? ", then keep going with suggestions" : ""}. Tracks you added stay.`}
              onClick={() => {
                seedPlaylist(p.id);
                setSeededFrom(p.id);
                setPlMenu(null);
              }}
            >
              <span className="mixq-pl-name">{p.name}</span>
              <span className="mixq-pl-count">{p.trackKeys.length}</span>
            </button>
          ))}
        </Menu>
      )}
      {headAuto}
      {ownsSeed && mode !== "playlist" && (
        <span className="mixq-group mixq-energy" role="group" aria-label="How the energy moves across the set">
          {ARCS.map((a) => (
            <button key={a.v} className={`mixq-chip${queue.arc === a.v ? " on" : ""}`} aria-label={a.label} aria-pressed={queue.arc === a.v} title={`${a.label}: ${a.says}`} onClick={() => queue.setArc(a.v)}>
              <svg className="mixq-arc-ico" viewBox="0 0 22 12" aria-hidden="true">
                <path d={a.path} />
              </svg>
              <span className="mixq-chip-label">{a.label}</span>
            </button>
          ))}
        </span>
      )}
    </>
  );
  const topSlot = (
    <div className={`mixq-top tone-${tone}${enabled ? " is-auto" : ""}${progress != null ? " is-mixing" : ""}`} style={stageStyle} aria-live="polite">
      {headHost && ownsSeed && createPortal(<div className="mixq-head-source">{sourceSwitch}</div>, headHost)}
      {(enabled || (ownsSeed && headHost === undefined)) && (
        // LEFT · MIDDLE · RIGHT (operator, 2026-11-05: "it should be left middle right layout.
        // hold/mix now/skip should be in the middle"): where tracks come from, what AUTO does next,
        // and how the energy moves. Three fixed cells, so each control keeps its place whether or
        // not the others are showing.
        <div className={`mixq-bar${headAuto ? " has-head-auto" : ""}`}>
          <div className="mixq-bar-left">
          {headHost === undefined && sourceSwitch}
          </div>
          <div className="mixq-bar-mid">{autoBtns}</div>
          <div className="mixq-bar-right">
          </div>
        </div>
      )}
      <div className="mixq-stage">
        <TrackCard t={current} side="now" deck={nowDeck} empty={mirror ? "Host isn’t playing yet" : "Nothing playing"} />
        <MixTimeline
          name={planName ?? (next ? "Mix" : "—")}
          bars={st.plan?.bars ?? (pv?.plan.confident ? pv.plan.bars : null)}
          dur={liveDur}
          pos={livePos}
          mixAt={enabled ? st.mixOutTime : previewMixAt}
          blendSec={blendSec}
          progress={progress}
          status={statusText}
          soon={!!clock && (st.countdownSec ?? 99) <= 8}
          title={[enabled ? line.headline : null, enabled ? line.detail : null, pv?.why ?? null].filter(Boolean).join(" — ") || undefined}
          lane={laneWaves}
        />
        <TrackCard t={next} side="next" deck={nextDeck} empty="Queue empty" />
      </div>
    </div>
  );

  // The per-pair transition. Shown only when the pair is ANALYSED: for an unanalysed pair the old
  // badge printed a guess ("Filter 12?") on nearly every radio row, and that guess was not even
  // what would play (the gesture is re-picked at mix start). Unanalysed rows say where they came
  // from instead, so "you added this" is visible next to radio's picks.
  const extraCol = {
    header: "Mix",
    render: (t: TrackMeta & { source?: QueueSource }, i: number) => {
      const prev = i === 0 ? current : upcoming[i - 1];
      // previewPlan, not pickTransition: the badge promised "Cut" for 99 → 160 BPM, which the
      // mixer would bridge or echo out — the queue said one thing and the decks did another.
      const pv = prev ? previewPlan(prev, t) : null;
      if (pv && pv.plan.confident) {
        return (
          <span
            className={`mixq-badge tier-${pv.plan.style === "tempoBridge" || pv.plan.style === "doubleDrop" ? "move" : planTier(pv.plan)}`}
            title={pv.why}
          >
            {transitionLabel(pv.plan)}
          </span>
        );
      }
      const src = t.source;
      return src ? <span className={`mixq-src src-${src}`}>{src === "user" ? "added" : src === "radio" ? "suggested" : src}</span> : null;
    },
  };

  return (
    <div
      className={`mixq ${embedded ? "embedded" : ""} ${dropping ? "drop-active" : ""}`}
      role={embedded ? undefined : "dialog"}
      aria-label="Auto-mix queue"
      onDragOver={(e) => {
        if (!canEdit || e.dataTransfer.types.includes("application/x-htl-row-index") || !e.dataTransfer.types.includes(TRACK_DND_MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        if (!dropping) setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false);
      }}
      onDrop={onDropTracks}
    >
      {/* Floating dialog keeps its own AUTO + close. Embedded in the library the header
          carries AUTO and the sidebar tabs handle "back to songs" — so no extra chrome. */}
      {!embedded && (
        <header className="mixq-head">
          <button
            className={`mixq-auto ${enabled ? "on" : ""}`}
            onClick={onToggleAuto}
            aria-pressed={enabled}
            disabled={!canAuto}
            title={canAuto ? undefined : "Auto-mix runs on the host's rig — it drives both decks and the crossfader, which this seat cannot move."}
          >
            AUTO
          </button>
          <button className="mixq-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
      )}
      <TrackTable
        ref={tableRef}
        tracks={upcoming}
        onLoad={onLoad}
        deckLoaded={deckLoaded}
        deckColors={deckColors}
        // The queue's remove is a room INTENT: its videoId crosses the wire to other devices, so
        // it keeps that id space deliberately. Take the videoId from the track here rather than
        // widening a synced protocol to carry a second kind of id.
        onRemove={canEdit ? (t) => edit.remove(t.videoId) : undefined}
        removeTitle="Remove from queue"
        onReorder={canEdit ? edit.move : undefined}
        // "Play next" on a queued row MOVES it to the top. Not addNext: that is the "a new pick, a new
        // direction" path, which would also replace every other suggestion in the list.
        onQueueNext={
          canEdit
            ? (t) => {
                const i = upcoming.findIndex((x) => x.videoId === t.videoId);
                if (i > 0) edit.move(i, 0);
                else if (i < 0) edit.addNext(t);
              }
            : undefined
        }
        playlists={playlists}
        onAddToPlaylist={onAddToPlaylist}
        onCreatePlaylistWith={onCreatePlaylistWith}
        onAddToCollection={onAddToCollection}
        inCollection={inCollection}
        extraCol={extraCol}
        topSlot={topSlot}
        stateKey="queue"
        emptyHint={
          canEdit
            ? mode === "radio"
              ? "Suggestions appear as you play — or drop tracks here"
              : "Drop tracks here, or load a playlist"
            : mirror
              ? "Host’s queue is empty"
              : mode === "radio"
                ? "Suggestions appear as you play"
                : "Load a playlist to queue tracks"
        }
      />
    </div>
  );
}
