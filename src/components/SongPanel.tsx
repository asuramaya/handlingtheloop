import { useEffect, useReducer, useRef, useState } from "react";
import type { AudioEngine } from "@htl";
import { ticksPerBar } from "@htl/clock/songClock";

// THE SONG PANEL — studio mode's timeline (docs/daw-layer.md §3.2). Lanes of blocks on a bar grid, a
// transport, a playhead. Everything it changes goes through engine.studio's edit methods, which are
// what put the edit on the wire (studio/songWire.ts): this panel has no state of its own beyond what is
// selected, so every board in the room shows the same song. It only READS the clock (§3.0): the
// playhead is drawn from the song position each frame, never pushed into anything.

const PX_PER_BAR = 56;
const LANE_H = 40;

// ★ WATCH-ONLY BOARDS CANNOT EDIT. Song edits cross as deck-A gestures (songWire.ts), which the room
// drops from a board without control — but a dropped edit would still have applied HERE, and its newer
// stamp would then outrank every snapshot: that listener's song would stay diverged for good. So every
// edit (and export, pending the operator's call on whether a listener may export) checks `locked`.
export function SongPanel({ engine, locked, onClose }: { engine: AudioEngine; locked: boolean; onClose: () => void }) {
  const studio = engine.studio;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [sel, setSel] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null); // null = idle; else a short status
  const head = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: string; x0: number; tick0: number; moved: boolean } | null>(null);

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

  // The playhead: read each frame, written to the DOM directly (no React render per frame).
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const bar = ticksPerBar(studio.clock.timeSig);
      if (head.current) head.current.style.transform = `translateX(${(Math.max(0, studio.positionTick) / bar) * PX_PER_BAR}px)`;
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [studio]);

  const clock = studio.clock;
  const bar = ticksPerBar(clock.timeSig);
  const lanes = studio.lanes;
  const blocks = studio.blocks;
  const songBars = Math.max(16, Math.ceil(blocks.reduce((m, b) => Math.max(m, b.startTick + b.lengthTicks), 0) / bar) + 4);
  const selected = blocks.find((b) => b.id === sel) ?? null;
  const toBars = (ticks: number) => ticks / bar;

  const onBlockDown = (e: React.PointerEvent, id: string, startTick: number) => {
    e.stopPropagation();
    if (locked) return;
    try {
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      /* no live pointer (a synthetic event): dragging still works through the lane handlers */
    }
    drag.current = { id, x0: e.clientX, tick0: startTick, moved: false };
    setSel(id);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (locked || !d?.moved) return;
    // Snap to the bar: a block lands where the music's "1" is.
    const bars = Math.round((d.tick0 + ((e.clientX - d.x0) / PX_PER_BAR) * bar) / bar);
    studio.moveBlock(d.id, Math.max(0, bars) * bar);
  };
  const seekTo = (e: React.MouseEvent<HTMLDivElement>) => {
    if (locked) return;
    const r = e.currentTarget.getBoundingClientRect();
    studio.seek(Math.max(0, Math.floor((e.clientX - r.left) / PX_PER_BAR)) * bar);
  };

  return (
    <div className="song-panel" role="dialog" aria-label="Song">
      <div className="song-bar">
        <button className={`song-play ${clock.playing ? "on" : ""}`} onClick={() => (locked ? undefined : clock.playing ? studio.stop() : studio.play())} aria-label={clock.playing ? "Stop" : "Play"}>
          {clock.playing ? "■" : "▶"}
        </button>
        <button onClick={() => (locked ? undefined : studio.seek(0))} aria-label="Back to the start">
          ⏮
        </button>
        <div className="song-bpm">
          <button onClick={() => (locked ? undefined : studio.setTempo(Math.round(studio.bpm) - 1))} aria-label="Slower">
            −
          </button>
          <span>{Math.round(studio.bpm)}</span>
          <button onClick={() => (locked ? undefined : studio.setTempo(Math.round(studio.bpm) + 1))} aria-label="Faster">
            +
          </button>
        </div>
        {selected && (
          <div className="song-sel">
            <button title="Copy it to right after itself" onClick={() => (locked ? undefined : setSel(studio.duplicateBlock(selected.id)))}>
              ⧉
            </button>
            <button title="One more repeat" onClick={() => (locked ? undefined : studio.resizeBlock(selected.id, selected.lengthTicks + (selected.loopTicks ?? selected.lengthTicks)))}>
              +
            </button>
            <button
              title="One repeat fewer"
              disabled={selected.lengthTicks <= (selected.loopTicks ?? selected.lengthTicks)}
              onClick={() => (locked ? undefined : studio.resizeBlock(selected.id, selected.lengthTicks - (selected.loopTicks ?? selected.lengthTicks)))}
            >
              −
            </button>
            <button
              className="danger"
              title="Remove it"
              onClick={() => {
                if (locked) return;
                studio.removeBlock(selected.id);
                setSel(null);
              }}
            >
              ✕
            </button>
          </div>
        )}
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
      {lanes.length === 0 ? (
        <div className="song-empty">A sample pad's menu sends it here: → SONG.</div>
      ) : (
        <div className="song-scroll" onPointerMove={onMove} onPointerUp={onUp} onClick={() => setSel(null)}>
          <div className="song-canvas" style={{ width: songBars * PX_PER_BAR }}>
            <div className="song-ruler" onClick={(e) => (e.stopPropagation(), seekTo(e))}>
              {Array.from({ length: songBars }, (_, i) => (
                <span key={i} style={{ left: i * PX_PER_BAR }}>
                  {i + 1}
                </span>
              ))}
            </div>
            {lanes.map((l) => (
              <div key={l.id} className="song-lane" style={{ height: LANE_H }}>
                <span className="song-lane-name">{l.name}</span>
                {blocks
                  .filter((b) => b.lane === l.id)
                  .map((b) => (
                    <div
                      key={b.id}
                      className={`song-block ${b.id === sel ? "sel" : ""}`}
                      style={{ left: toBars(b.startTick) * PX_PER_BAR, width: Math.max(6, toBars(b.lengthTicks) * PX_PER_BAR - 2) }}
                      onPointerDown={(e) => onBlockDown(e, b.id, b.startTick)}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {b.loopTicks && b.loopTicks < b.lengthTicks
                        ? Array.from({ length: Math.floor(b.lengthTicks / b.loopTicks) - 1 }, (_, k) => (
                            <i key={k} className="song-rep" style={{ left: toBars(b.loopTicks! * (k + 1)) * PX_PER_BAR }} />
                          ))
                        : null}
                    </div>
                  ))}
              </div>
            ))}
            <div className="song-head" ref={head} />
          </div>
        </div>
      )}
    </div>
  );
}

