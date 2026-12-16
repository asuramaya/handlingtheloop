import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import type { Deck } from "@htl/audio";
import type { Pyramid, Palette } from "@htl/analysis";
import type { LyricsSource, LyricsLine } from "@htl/lyrics";
import type { TrackMeta } from "@htl/library";
import { gridLabel, stepSkip } from "@htl/state";
import { WaveformViewport } from "./WaveformViewport";
import { CaptionBar } from "./CaptionBar";
import type { MarkerStyle } from "./markerStyle";
import { usePhone } from "../htl/state/usePhone";
import { event } from "../htl/debug/trace";
import { TRACK_DND_MIME } from "./TrackTable";
import { displayTrack, fmtTime } from "../util/format";
import type { StemBadge, StemStatus } from "../App";
import { isStemBusy, stemProcText } from "./stemProcText";
import { MetaChip } from "./MetaChip";
import { hw } from "./hwPress";
import { isBent, useLiveRate } from "./useLiveRate";
import { canUndoGrid, deckGridEdit, describeGridEdit, isGridEditing, type GridAction } from "@htl/audio/gridShift";

export interface DeckMeta {
  name: string;
  artist: string;
  bpm: number | null;
  duration: number;
  pyramid: Pyramid | null;
  videoId?: string | null; // the loaded catalog track's id (null for local files) — drag-to-add source
  thumbnail?: string | null;
  palette?: Palette | null; // colours extracted from the album art → per-track theming (accent + band hues)
}

interface DeckLaneProps {
  id: "A" | "B";
  deck: Deck;
  accent: string;
  focused: boolean;
  onFocus: () => void;
  background: string;
  selectorColor: string;
  loopColor: string;
  markerColor: string;
  stripColor: string;
  freqColors: boolean;
  freqLow: string;
  freqMid: string;
  freqHigh: string;
  vividness: number;
  bandLayers: boolean;
  bandFromDeck: boolean;
  stemsFollowDeck: boolean;
  stemsOneLane?: boolean;
  debrick: boolean;
  glow: boolean;
  markerThickness: number;
  markerStyle?: MarkerStyle;
  /** The two waveforms meet: A keeps its header on top, B's goes below (Settings ▸ Markers). */
  lanesMeet?: boolean;
  stemColors: Record<string, string>;
  meta: DeckMeta;
  status: StemBadge | null;
  stemStatus: StemStatus | null; // full status for the on-waveform processing overlay
  captions: LyricsLine[];
  captionSource?: LyricsSource | null; // provenance tag on the ribbon (lrclib / aligned / estimated / pool)
  lyricStatus?: string | null; // lyric processing/failure tell shown on the caption bar
  windowSec: number;
  expanded: boolean; // this lane is maximized to single-deck view
  collapsed: boolean; // the OTHER lane is maximized → this one is hidden
  onToggleExpand: () => void;
  onZoom: (next: number) => void;
  wheelSeeks?: boolean; // mouse wheel over the waveform: false = zoom (default), true = seek/scrub
  refresh: () => void;
  onLoadFile: (file: File) => void;
  // Drag a track row from the library/search onto a lane to load it to that deck.
  onLoadTrack?: (track: TrackMeta) => void;
  // Shared session: stream the scrub as start / move(delta) / end so a co-DJ drives
  // the master's platter physics; onSeek is the one-shot tap (needle drop).
  onJogStart?: () => void;
  onJog?: (deltaSeconds: number) => void;
  onJogEnd?: () => void;
  onSeek?: (position: number) => void;
  // A playing bend (Shift-wheel / drag) to share with the session — the paused frame-search already
  // crosses as onSeek. Without it a guest's bend did nothing anywhere (audit 2026-11-11).
  onBend?: (deltaSeconds: number) => void;
  // Release Brake / Censor — same session-broadcast shape as the keyboard/MIDI triggers, just
  // fired from the waveform's own long-press / two-finger-tap gestures (see WaveformViewport).
  onReleaseBrake?: () => void;
  onCensorToggle?: () => void;
  // Watch-only: this deck isn't ours to drive (a follower, or a stepped-up DJ's OFF deck).
  // Blocks scrub / needle-drop / bend (control) but NOT zoom or expand — those stay live so a
  // listener can still inspect the waveform.
  locked?: boolean;
  onReprocessLyrics?: () => void;
  /** Grid edit (audio/gridShift.ts): the BPM chip toggles GRID EDIT; its toolbar and a drag send the steps. */
  onGridEdit?: (what: GridAction, arg?: number) => void;
}

// Just the time readout, self-animating via its own rAF. Isolating it here means
// playback updates ONE tiny text node per frame instead of re-rendering the whole
// lane (and its waveform) through React — the waveform animates itself imperatively.
function LaneTime({ deck, duration }: { deck: Deck; duration: number }) {
  const [, bump] = useState(0);
  useEffect(() => {
    let raf = 0;
    // Re-render only when the TEXT changes (about once a second), not every frame: a React
    // commit per frame per deck for a readout that shows whole seconds was pure overhead.
    let shown = "";
    const loop = () => {
      const now = fmtTime(deck.visualPosition());
      if ((deck.visualPlaying || deck.jogging) && now !== shown) {
        shown = now;
        bump((n) => n + 1);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [deck]);
  return (
    <>
      {fmtTime(deck.visualPosition())} <span className="muted">/ {fmtTime(duration)}</span>
    </>
  );
}

// The header tempo. At rest the fader's BPM; while the outer jog ring bends the deck, the BPM it is
// SOUNDING at, to two places, lit (operator, 2026-11-16: "when using the outer jog wheel the tempo
// and pitch react in real time"). Its own component so a bend re-renders the chip, not the lane.
function LaneBpm({ deck, onGridEdit }: { deck: Deck; onGridEdit?: (what: GridAction) => void }) {
  useLiveRate(deck);
  const bent = isBent(deck);
  const bpm = bent ? deck.liveBpm : deck.effectiveBpm;
  // ★ THE GRID'S VERDICT, VISIBLE (operator, 2026-11-18): whether the analyser gridded this track as
  // one tempo (a constant comb) or followed it beat by beat, and whether it moved the comb half a
  // beat onto the kick on its own. "~" marks a beat-by-beat grid, "½" an automatic move, "✎" a
  // correction by hand (gridShift.ts) until Reset puts the analysis back.
  const g = deck.beatgrid;
  const editing = isGridEditing(deck);
  const edited = describeGridEdit(g?.edit, g?.beatsPerBar ?? 4);
  const mark = (g?.gridMoved ? "½" : g?.gridKind === "dynamic" ? "~" : "") + (edited ? "✎" : "");
  const title = !g
    ? undefined
    : `${g.gridKind === "constant" ? "Grid: one tempo (constant)" : g.gridKind === "dynamic" ? "Grid: follows the beat (tempo varies)" : "Grid: from an older analysis"}` +
      (g.gridMoved ? " · moved half a beat onto the kick automatically" : "") +
      (edited ? ` · corrected by hand: ${edited}` : "") +
      (onGridEdit ? (editing ? " — tap to finish editing the grid" : " — tap to edit the grid") : "");
  const chip = (
    <MetaChip kind="bpm" className={`lane-bpm${bent ? " gliding" : ""}${editing ? " grid-editing" : ""}`} title={onGridEdit ? undefined : title}>
      {editing ? "GRID EDIT" : bpm != null ? bpm.toFixed(bent ? 2 : 1) : "--"}
      {!editing && <span className="mchip-unit">BPM{mark}</span>}
    </MetaChip>
  );
  // ★ THE ONE WAY INTO GRID EDIT (operator, 2026-11-19: no accidental breakage): the chip that shows
  // the grid's state is the button that opens it. A watch-only deck gets no handler and no button.
  if (!onGridEdit || !g) return chip;
  return (
    <button type="button" className="lane-bpm-btn" aria-pressed={editing} title={title} onClick={() => onGridEdit("toggle")}>
      {chip}
    </button>
  );
}

// ★ THE GRID EDIT BAR (operator, 2026-11-19: "without overwhelming the interface"): shown only while
// GRID EDIT is open, one small row over the lane. ◀ ▶ nudge (held = repeat), ½ moves the lines half
// a beat, "1 here" puts the line nearest the playhead on it as the bar's 1, Undo / Reset / Done.
// Dragging the waveform slides the lines while it is open (WaveformViewport).
function GridEditBar({ deck, onGridEdit }: { deck: Deck; onGridEdit: (what: GridAction) => void }) {
  const repeat = useRef<number | null>(null);
  const stop = () => {
    if (repeat.current != null) window.clearInterval(repeat.current);
    repeat.current = null;
  };
  useEffect(() => stop, []);
  const held = (what: GridAction) => ({
    onPointerDown: (e: ReactPointerEvent) => {
      e.preventDefault();
      onGridEdit(what);
      stop();
      const started = performance.now();
      repeat.current = window.setInterval(() => {
        if (performance.now() - started > 350) onGridEdit(what);
      }, 70);
    },
    onPointerUp: stop,
    onPointerLeave: stop,
    onPointerCancel: stop,
  });
  const edited = describeGridEdit(deckGridEdit(deck), deck.beatgrid?.beatsPerBar ?? 4);
  return (
    <div className="grid-edit-bar" role="toolbar" aria-label="Grid edit" onPointerDownCapture={(e) => e.stopPropagation()}>
      <button type="button" {...held("nudge-")} title="Lines 5 ms earlier (hold to repeat)" aria-label="Grid earlier">◀</button>
      <button type="button" {...held("nudge+")} title="Lines 5 ms later (hold to repeat)" aria-label="Grid later">▶</button>
      <button type="button" onClick={() => onGridEdit("half+")} title="Lines half a beat later (for a grid on the off-beat)">½</button>
      <button type="button" className="geb-one" onClick={() => onGridEdit("oneHere")} title="The line nearest the playhead goes exactly on it and becomes the bar's 1">1 here</button>
      <span className="geb-state" title={edited ? `Corrected: ${edited}` : "As analysed"}>{edited || "as analysed"}</span>
      <button type="button" onClick={() => onGridEdit("undo")} disabled={!canUndoGrid(deck)} title="Undo the last step">Undo</button>
      <button type="button" onClick={() => onGridEdit("reset")} disabled={!edited} title="Back to the analysed grid">Reset</button>
      <button type="button" className="geb-done" onClick={() => onGridEdit("done")} title="Finish editing">Done</button>
    </div>
  );
}

// Song title that auto-scrolls (a ticker) when it's wider than the space available
// — otherwise it sits static (truncated with an ellipsis if it only just overflows).
// Re-measures on container resize and whenever the title/artist change. This is what
// makes a long title readable in the cramped iPhone lane header.
function LaneTitle({ name, artist }: { name: string; artist: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [scroll, setScroll] = useState(0); // px the text overflows the box (0 = fits)
  useEffect(() => {
    const measure = () => {
      const box = boxRef.current;
      const inner = innerRef.current;
      if (!box || !inner) return;
      const over = inner.scrollWidth - box.clientWidth;
      setScroll(over > 6 ? over : 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (boxRef.current) ro.observe(boxRef.current);
    return () => ro.disconnect();
  }, [name, artist]);
  const style = scroll > 0 ? ({ "--scroll": `${scroll}px`, "--ticker-dur": `${Math.max(5, scroll / 45 + 2).toFixed(1)}s` } as CSSProperties) : undefined;
  return (
    <span ref={boxRef} className={`lane-title ${scroll > 0 ? "ticker" : ""}`} title={name}>
      <span ref={innerRef} className="lane-title-inner" style={style}>
        {name || "—"}
        {artist && <span className="lane-artist"> — {artist}</span>}
      </span>
    </span>
  );
}

// A full-width waveform lane. Deck A's lane sits directly above deck B's so the
// beat grids line up vertically — that's what makes aligning the two obvious.
export function DeckLane({ id, deck, accent, focused, onFocus, background, selectorColor, loopColor, markerColor, stripColor, freqColors, freqLow, freqMid, freqHigh, vividness, bandLayers, bandFromDeck, stemsFollowDeck, stemsOneLane, debrick, glow, markerThickness, markerStyle, lanesMeet, stemColors, meta, status, stemStatus, captions, captionSource, lyricStatus, windowSec, expanded, collapsed, onToggleExpand, onZoom, wheelSeeks, locked, refresh, onLoadFile, onLoadTrack, onJogStart, onJog, onJogEnd, onSeek, onBend, onReleaseBrake, onCensorToggle, onReprocessLyrics, onGridEdit }: DeckLaneProps) {
  // PHONE: the DECK header is a FOCUS control, not an expand control. Expanding solos one lane
  // by hiding the other — it buys waveform height by spending the second waveform, which is a
  // fair trade on a desktop and a bad one here: the phone already shows only ONE deck's controls
  // at a time, so the two waveforms are the only place both decks are visible at once, and that
  // is exactly what you need to see while mixing. The tap therefore switches which deck the
  // control surface is showing (the lane's own capture handler already does the focusing) and
  // leaves both lanes up. Expansion stays reachable, on the gesture this app already uses as
  // touch's alt-action everywhere else — a long press, with its haptic tick.
  // ★ A TAP, ON EVERY DEVICE (operator, 2026-11-10: "press hold on deck a/b for focus expand is too
  // clumsy and id rather leave it at normal tap"). The phone's long press is gone: tapping DECK A/B
  // focuses that deck (the lane's capture handler) and expands / restores it, as on desktop.
  const phone = usePhone();
  // The deck is showing the single mix waveform while a NEURAL split is computed or
  // fetched — surface that transition right on the lane so it's obvious stems are
  // coming (vs. just "stuck" on the big waveform). DSP/idle states show nothing.
  const stemBusy = isStemBusy(stemStatus);
  // GPU-job tells live in the deck HEADER now (no floating bubbles): stem separation/fetch %
  // takes the slot first (it gates lyrics), then the lyric transcription %. Both are plain
  // header text with a small spinner dot, on the SAME axis as BPM/key/grid. The stem wording is
  // stemProcText's, which names the download / GPU-setup stages instead of a frozen "0%".
  // ★ LYRICS ARE NOT IN THE HEADER ANY MORE. The caption bar under the waveform is always rendered
  // and always shows the lyric state, so the header fallback printed it twice per deck ("No lyrics
  // found" in the header AND the bar) and cost a row on a short screen (operator, 2026-11-03: fix
  // the double). The header keeps the stem tell, which has no other home.
  const procText = stemProcText(stemStatus);
  const procTitle = stemBusy ? stemStatus.detail : undefined;
  // Highlight the lane while a library/search track row is dragged over it.
  const [dropActive, setDropActive] = useState(false);

  // Drag the deck header OUT to a library playlist / Collection to file the loaded
  // track — the same TRACK_DND_MIME payload the table rows carry, so the existing
  // LibraryPanel drop targets accept it. Only catalog tracks (with a videoId) can be
  // filed; local-file loads have none.
  const canDrag = !!meta.videoId;
  // ★ DRAG vs HOLD, ON ONE PRESS. `.lane-head` is a native `draggable` (drag the track out to a
  // playlist) and it CONTAINS the DECK button that now expands on a long press. Those are not two
  // independent gestures: Chrome on Android and iPadOS both start a native HTML5 drag FROM a
  // long press, so a single hold would arm our 460ms expand and the browser's own drag together —
  // and once a native drag captures, it swallows the rest of the touch stream, so the loser of
  // the race isn't just ignored, it's left half-armed.
  // The app's existing answer to a shared press (see useReorderDrag) is that whichever gesture
  // commits first cancels the other. That works when both are ours. This one isn't — the native
  // drag is the browser's, starts on its own schedule and cannot be called off — so the fix is to
  // stop the two from ever sharing a press: on a phone the header is not draggable at all. That
  // costs nothing real. Dragging to a playlist needs the deck header and a drop target on screen
  // together, and on a phone the library is a full-screen panel, so the gesture was never
  // completable there in the first place.
  const headerDrag = canDrag && !phone;
  function onHeaderDragStart(e: React.DragEvent) {
    if (!meta.videoId || !headerDrag) {
      e.preventDefault();
      return;
    }
    const track: TrackMeta = {
      videoId: meta.videoId,
      title: meta.name,
      artist: meta.artist,
      duration: meta.duration,
      thumbnail: meta.thumbnail ?? null,
      views: null,
      bpm: meta.bpm ?? undefined,
    };
    e.dataTransfer.setData(TRACK_DND_MIME, JSON.stringify([track]));
    e.dataTransfer.effectAllowed = "copy";
  }

  return (
    <section
      className={`lane ${focused ? "focused" : ""} ${expanded ? "expanded" : ""} ${collapsed ? "collapsed" : ""} ${dropActive ? "drop-target" : ""} ${lanesMeet ? (id === "B" ? "meet-bottom" : "meet-top") : ""}`}
      style={{ ["--accent" as string]: accent }}
      onPointerDownCapture={onFocus}
      onDrop={(e) => {
        e.preventDefault();
        setDropActive(false);
        // Watch-only: a drop loads a track, which is driving. Guarded HERE and not left to the
        // input shield — the shield no longer covers the lanes, and a handler that only works
        // because something else happens to sit over it is not guarded at all.
        if (locked) return;
        // A dragged track row (full TrackMeta JSON) → load it to this deck.
        const raw = e.dataTransfer.getData(TRACK_DND_MIME);
        if (raw && onLoadTrack) {
          try {
            const parsed = JSON.parse(raw);
            const first = (Array.isArray(parsed) ? parsed[0] : parsed) as TrackMeta | undefined;
            if (first && first.videoId) {
              onLoadTrack(first);
              return;
            }
          } catch {
            /* fall through to a file drop */
          }
        }
        const f = e.dataTransfer.files[0];
        if (f) onLoadFile(f);
      }}
      onDragOver={(e) => {
        // Accept both track-row drags and audio files; mark the row drag for the cue.
        if (e.dataTransfer.types.includes(TRACK_DND_MIME)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDropActive(true);
        } else {
          e.preventDefault();
        }
      }}
      onDragLeave={(e) => {
        // Only clear when the pointer actually leaves the lane (not on inner children).
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropActive(false);
      }}
    >
      <div
        className="lane-info"
        // Folded (the other deck is expanded): the whole header is the swap target, not just DECK X.
        onClick={collapsed ? (e) => { if (!(e.target as Element).closest(".lane-id")) onToggleExpand(); } : undefined}
      >
        {/* ★ ONE READING ORDER, TWO SHAPES (operator, 2026-11-16: "mobile has the problem that it
            turns into 3 rows and desktop has a problem where the pills bundle on the right side and
            are hard to read at a glance"). The header is five slots: the DECK id, the READOUT (time,
            tempo, key, loop: what you glance at mid-mix), the title, the stem tell, the grid control.
            Desktop puts the readout right after DECK A/B, at a fixed width per figure, so it sits at
            the same x on both decks and A's tempo reads straight against B's, and the title takes
            what is left. A phone gets exactly two rows (board.css grid): id, title and tell on top;
            readout and grid underneath. The tell used to wrap onto a third row of its own. */}
        <button
          className={`lane-id ${expanded ? "on" : ""}`}
          onClick={() => onToggleExpand()}
          title={expanded ? "Restore both decks" : "Expand to single-deck view"}
          aria-pressed={expanded}
        >
          DECK {id}
        </button>
        {/* Scrolling title. Drag it onto a playlist to file the loaded track. */}
        <div
          className={`lane-head ${headerDrag ? "draggable" : ""}`}
          draggable={headerDrag}
          onDragStart={onHeaderDragStart}
          title={headerDrag ? "Drag to a playlist to add this track" : undefined}
        >
          {(() => {
            const dt = displayTrack(meta.name, meta.artist);
            return <LaneTitle name={dt.title || meta.name} artist={meta.artist ? dt.artist : meta.artist} />;
          })()}
          {/* No grip: the whole header is the drag handle (operator, 2026-11-19: the ⠿ "don't really
              do anything when the entire thing can be dragged"). The cursor says so on hover. */}
        </div>
        {/* One processing indicator: while stems are separating/fetching, procText owns
            the slot ("Separating 8%"); the terse stem badge (✦ Cached / ✓ Done / Failed)
            shows only when nothing's in progress, so they never double up. */}
        {status && !procText && <span className={`lane-status tone-${status.tone}`}>{status.text}</span>}
        {procText && (
          <span className="lane-proc" aria-live="polite" title={procTitle}>
            <span className="lane-proc-dot" />
            {procText}
          </span>
        )}
        <div className="lane-read">
          <span className="lane-time">
            <LaneTime deck={deck} duration={meta.duration} />
          </span>
          <LaneBpm deck={deck} onGridEdit={onGridEdit} />
          {deck.liveKey && (() => {
            // Live sounding key — tracks the keylock-off pitch glide (Smart Fader / vinyl), with the
            // sub-semitone drift shown in cents so the continuous shift `pitch` hides is visible.
            const semis = deck.livePitchSemis;
            const cents = Math.round((semis - Math.round(semis)) * 100);
            return (
              <MetaChip
                kind="key"
                keyName={deck.liveKey.camelot}
                className={`lane-key${cents !== 0 ? " gliding" : ""}`}
                title={`Key ${deck.liveKey.name} · pitch ${semis >= 0 ? "+" : ""}${semis.toFixed(2)} st`}
              >
                {deck.liveKey.camelot} <span className="mchip-unit">{deck.liveKey.name}</span>
                {cents !== 0 && <span className="lane-key-cents"> {cents > 0 ? "+" : ""}{cents}¢</span>}
              </MetaChip>
            );
          })()}
          {/* Loop state — a pulsing ⟳ chip that shows ONLY while a loop is live (its beat length in
              bars/fractions). Replaces the on-waveform pill that fought the cue flags; always visible
              here even when the loop region scrolls off at deep zoom. Coloured with the loop hue. */}
          {deck.loop?.active && (
            <span className="lane-loop" style={{ color: loopColor }} title={`Looping · ${deck.loop.beats >= 1 ? `${deck.loop.beats} bar${deck.loop.beats > 1 ? "s" : ""}` : `1/${Math.round(1 / deck.loop.beats)} beat`}`}>
              ⟳ {deck.loop.beats >= 1 ? deck.loop.beats : `1/${Math.round(1 / deck.loop.beats)}`}
            </span>
          )}
        </div>
        {/* Beat-grid size — also the beat-jump / loop-move resolution. */}
        <span className="lane-grid">
          <button
            className="grid-btn"
            onClick={() => {
              // Watch-only: the grid size is the beat-jump / loop-move resolution and the host's
              // rides the wire (the `skip` intent), so changing it here would diverge this device
              // from the board it is watching. Live since d29dcd1 narrowed the shield off the lane.
              if (locked) return;
              deck.skipBeats = stepSkip(deck.skipBeats, -1);
              refresh();
            }}
            aria-label="Smaller grid"
            data-hw={hw(id, "jumpSizeDown")}
          >
            <svg viewBox="0 0 10 10" aria-hidden="true">
              <rect x="0.5" y="4.25" width="9" height="1.5" rx="0.75" fill="currentColor" />
            </svg>
          </button>
          <span className="grid-val"><span className="grid-glyph">⊞ </span>{gridLabel(deck.skipBeats)}</span>
          <button
            className="grid-btn"
            onClick={() => {
              if (locked) return; // watch-only — see the − button above
              deck.skipBeats = stepSkip(deck.skipBeats, 1);
              refresh();
            }}
            aria-label="Larger grid"
            data-hw={hw(id, "jumpSizeUp")}
          >
            <svg viewBox="0 0 10 10" aria-hidden="true">
              <rect x="0.5" y="4.25" width="9" height="1.5" rx="0.75" fill="currentColor" />
              <rect x="4.25" y="0.5" width="1.5" height="9" rx="0.75" fill="currentColor" />
            </svg>
          </button>
        </span>
      </div>
      {onGridEdit && isGridEditing(deck) && <GridEditBar deck={deck} onGridEdit={onGridEdit} />}
      <WaveformViewport
        deck={deck}
        gridEditing={!!onGridEdit && isGridEditing(deck)}
        onGridDrag={onGridEdit}
        pyramid={meta.pyramid}
        accent={accent}
        background={background}
        selectorColor={selectorColor}
        loopColor={loopColor}
        markerColor={markerColor}
        stripColor={stripColor}
        freqColors={freqColors}
        freqLow={freqLow}
        freqMid={freqMid}
        freqHigh={freqHigh}
        vividness={vividness}
        bandLayers={bandLayers}
        bandFromDeck={bandFromDeck}
        stemsFollowDeck={stemsFollowDeck}
        stemsOneLane={stemsOneLane}
        debrick={debrick}
        markerThickness={markerThickness}
        markerStyle={markerStyle}
        glow={glow}
        stemColors={stemColors}
        gridSize={deck.skipBeats}
        separating={
          stemStatus && (stemStatus.phase === "separating" || stemStatus.phase === "downloading")
            ? stemStatus.pct ?? 0
            : null
        }
        windowSec={windowSec}
        onZoom={onZoom}
        wheelSeeks={wheelSeeks}
        onScrubStart={() => {
          if (locked || deck.adjusting) {
            // Say WHY a drag did not scrub, so a debug report can tell "watch-only" from "a loop edge
            // was armed" (operator, 2026-11-15: a viewport that sometimes cannot be scrubbed).
            event("lane.scrubRefused", { deck: id, why: locked ? "locked" : `adjust-${deck.adjusting}` });
            return; // watch-only / boundary-adjust: no platter scrub
          }
          deck.scrubBegin();
          onJogStart?.();
        }}
        onScrub={(d) => {
          if (locked) return; // watch-only: the drag does nothing (zoom + expand still work)
          if (deck.adjusting) return void deck.adjustBy(d); // move the loop edge; rAF redraws (deck.adjusting)
          deck.scrubMove(d); // deck.jogging drives the viewport's own rAF — no React churn
          onJog?.(d); // stream the finger delta so the receiver scrubs its own platter
        }}
        onScrubEnd={() => {
          if (locked || deck.adjusting) return;
          deck.scrubEnd();
          onJogEnd?.();
        }}
        onNeedleDrop={(d) => {
          if (locked) return; // watch-only: no needle-drop seek (wheel-zoom still routes via onZoom)
          if (deck.adjusting) return void deck.adjustStep(Math.sign(d)); // scroll/tap steps the edge one notch; rAF redraws
          deck.needleDrop(d);
          refresh(); // a paused tap-seek isn't "jogging" — nudge one redraw
          onSeek?.(deck.position());
        }}
        onBend={(d) => {
          if (locked) return; // watch-only: no pitch-bend
          // Shift+wheel → pitch-bend. deck.bend self-routes (playing = tempo nudge that
          // auto-reverts; paused = frame-search). deck.jogging drives the rAF while a
          // bend rides, so the playhead redraws; paused search still wants one nudge.
          const playing = deck.playing;
          deck.bend(d);
          if (!playing) {
            refresh();
            onSeek?.(deck.position());
          } else onBend?.(d);
        }}
        onReleaseBrake={() => {
          if (locked || deck.adjusting) return; // watch-only / boundary-adjust: no jog gestures
          deck.releaseBrake();
          refresh();
          onReleaseBrake?.();
        }}
        onCensorToggle={() => {
          if (locked || deck.adjusting) return;
          if (deck.reversing) deck.censorEnd();
          else deck.censorBegin();
          refresh();
          onCensorToggle?.();
        }}
      />
      {/* The lyric state goes to the CAPTION bar, where a user looking for lyrics is actually
          looking — not only to the deck header, where it competes with (and loses to) the stem
          separation tell. With no cues yet, this is the ONLY thing on screen saying it's working. */}
      <CaptionBar
        deck={deck}
        accent={accent}
        cues={captions}
        source={captionSource}
        status={lyricStatus}
        windowSec={windowSec}
        onSeek={onSeek}
        onReprocess={onReprocessLyrics}
      />
    </section>
  );
}
