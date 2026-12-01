import { useEffect, useReducer, useRef, useState } from "react";
import type { AudioEngine } from "@htl";
import { ticksPerBar } from "@htl/clock/songClock";

// THE SONG PANEL — studio mode's timeline (docs/daw-layer.md §3.2). Lanes of blocks on a bar grid, a
// transport, a playhead. Everything it changes goes through engine.studio's edit methods, which are
// what put the edit on the wire (studio/songWire.ts): this panel has no state of its own beyond what is
// selected and how it is VIEWED, so every board in the room shows the same song. It only READS the
// clock (§3.0): the playhead is drawn from the song position each frame, never pushed into anything.
//
// ★ ROOM TO WORK (operator, 2026-12-01: "there is not enough space to work a song inside the little
// pop up"). The sheet RESIZES from its top edge (a thin strip up to nearly the whole screen, the decks
// still reachable above it, since their pads are what you slice and send), MAXIMIZES with one press, and
// ZOOMS horizontally (whole-song overview ↔ a few bars in detail; also Ctrl/⌘ + wheel). Size and zoom
// are this device's view, not the song, so they live in localStorage and never cross the room.

const NAME_W = 150; // the track-header column (name + arm), pinned while the timeline scrolls under it
const LANE_H = 56;
const ZOOM_MIN = 12; // px per bar: a long song at a glance
const ZOOM_MAX = 320; // a few bars, beat-level detail
const H_MIN = 140;
const GAP = 8;
/** Drag payload: what is being dropped onto the timeline ("capture" | "A" | "B" = that deck's loop). */
const DND = "application/x-htl-clip";

/**
 * Where the sheet may live: the viewport minus the CHIN bar, which sits at the TOP on a desk and at the
 * BOTTOM on a phone. Measured, not assumed — a sheet that assumed a bottom chin slid its own transport
 * under the desk's top bar when maximized.
 */
function dockArea(): { top: number; bottom: number } {
  if (typeof window === "undefined") return { top: GAP, bottom: GAP };
  const chin = document.querySelector(".chin")?.getBoundingClientRect();
  const vh = window.innerHeight;
  if (!chin || chin.height === 0) return { top: GAP, bottom: GAP };
  const atTop = chin.top + chin.height / 2 < vh / 2;
  return atTop ? { top: chin.bottom + GAP, bottom: GAP } : { top: GAP, bottom: vh - chin.top + GAP };
}

const load = (k: string, d: number) => {
  try {
    const v = Number(localStorage.getItem(k));
    return Number.isFinite(v) && v > 0 ? v : d;
  } catch {
    return d;
  }
};
const save = (k: string, v: number) => {
  try {
    localStorage.setItem(k, String(Math.round(v)));
  } catch {
    /* private mode: the view just isn't remembered */
  }
};
const maxH = () => {
  if (typeof window === "undefined") return 800;
  const d = dockArea();
  return window.innerHeight - d.top - d.bottom;
};

// ★ WATCH-ONLY BOARDS CANNOT EDIT. Song edits cross as deck-A gestures (songWire.ts), which the room
// drops from a board without control — but a dropped edit would still have applied HERE, and its newer
// stamp would then outrank every snapshot: that listener's song would stay diverged for good. So every
// edit (and export, pending the operator's call on whether a listener may export) checks `locked`.
export function SongPanel({ engine, locked, onClose }: { engine: AudioEngine; locked: boolean; onClose: () => void }) {
  const studio = engine.studio;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [sel, setSel] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null); // null = idle; else a short status
  const [ppb, setPpb] = useState(() => load("htl:songZoom", 72)); // px per bar
  const [height, setHeight] = useState(() => Math.min(maxH(), load("htl:songH", Math.round((typeof window === "undefined" ? 800 : window.innerHeight) * 0.6))));
  const [full, setFull] = useState(false);
  const [dock, setDock] = useState(dockArea);
  useEffect(() => {
    const on = () => setDock(dockArea());
    window.addEventListener("resize", on);
    on();
    return () => window.removeEventListener("resize", on);
  }, []);
  const head = useRef<HTMLDivElement>(null);
  const recClip = useRef<HTMLDivElement>(null); // the clip growing while a take records
  const ppbRef = useRef(ppb);
  ppbRef.current = ppb;
  const drag = useRef<{ id: string; x0: number; tick0: number; moved: boolean } | null>(null);
  const grip = useRef<{ y0: number; h0: number } | null>(null);
  // What can be dropped in: CAPTURE (the phrase just played) and each deck's take loop. Polled in the
  // frame loop (they change on every pad hit — no push needed, and none re-renders the app).
  const [tray, setTray] = useState({ cap: 0, A: 0, B: 0 });
  const trayKey = useRef("");
  const [dropLane, setDropLane] = useState<string | null>(null);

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
      if (head.current) head.current.style.transform = `translateX(${NAME_W + (Math.max(0, studio.positionTick) / bar) * ppbRef.current}px)`;
      const from = studio.recordingFrom;
      if (recClip.current && from !== null) {
        const start = Math.floor(from / bar) * bar;
        recClip.current.style.left = `${NAME_W + (start / bar) * ppbRef.current}px`;
        recClip.current.style.width = `${Math.max(4, ((Math.max(start, studio.positionTick) - start) / bar) * ppbRef.current)}px`;
      }
      const t = { cap: studio.captured, A: engine.takes.A.events.length, B: engine.takes.B.events.length };
      const k = `${t.cap}|${t.A}|${t.B}`;
      if (k !== trayKey.current) {
        trayKey.current = k;
        setTray(t);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [studio, engine]);

  const zoom = (f: number) =>
    setPpb((p) => {
      const n = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, p * f));
      save("htl:songZoom", n);
      return n;
    });

  const clock = studio.clock;
  const bar = ticksPerBar(clock.timeSig);
  const lanes = studio.lanes;
  const regionBlocks = studio.blocks;
  const clips = studio.patterns;
  // Audio blocks and pad clips share the timeline's moves (select, drag, copy, repeat, delete).
  const blocks = [...regionBlocks.map((b) => ({ ...b, kind: "audio" as const })), ...clips.map((c) => ({ ...c, kind: "pads" as const }))];
  const armed = studio.armed;
  const recording = studio.recording;
  const songBars = Math.max(32, Math.ceil(blocks.reduce((m, b) => Math.max(m, b.startTick + b.lengthTicks), 0) / bar) + 8);
  const addTrack = () => {
    if (locked) return;
    const id = studio.addLane(`Track ${lanes.length + 1}`);
    if (!armed) studio.arm(id); // a new track is ready to record into
  };
  const selected = blocks.find((b) => b.id === sel) ?? null;
  const x = (ticks: number) => NAME_W + (ticks / bar) * ppb;
  // Ruler labels thin out when zoomed far out, so numbers never collide.
  const labelEvery = ppb >= 40 ? 1 : ppb >= 20 ? 2 : 4;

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
    const bars = Math.round((d.tick0 + ((e.clientX - d.x0) / ppb) * bar) / bar);
    studio.moveBlock(d.id, Math.max(0, bars) * bar);
  };
  // ── dropping clips in: CAPTURE and deck loops ──
  /** Lay `src` down: on `at.lane`/`at.startTick`, else the armed track (or a new one) at the playhead. */
  const drop = (src: string, at: { lane?: string; startTick?: number } = {}) => {
    if (locked) return;
    const id = src === "capture" ? studio.capture(at) : src === "A" || src === "B" ? engine.takeToSong(src, at) : null;
    if (id) setSel(id);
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
      if (lane === null) return drop(src, { lane: studio.addLane(`Track ${lanes.length + 1}`) }); // onto "+ Track": a new one
      const r = e.currentTarget.getBoundingClientRect();
      drop(src, { lane, startTick: Math.max(0, Math.floor((e.clientX - r.left - NAME_W) / ppb)) * bar });
    },
  });

  const seekTo = (e: React.MouseEvent<HTMLDivElement>) => {
    if (locked) return;
    const r = e.currentTarget.getBoundingClientRect();
    studio.seek(Math.max(0, Math.floor((e.clientX - r.left - NAME_W) / ppb)) * bar);
  };

  // Resize from the top edge.
  const onGripDown = (e: React.PointerEvent) => {
    try {
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      /* synthetic */
    }
    grip.current = { y0: e.clientY, h0: full ? maxH() : height };
    setFull(false);
  };
  const onGripMove = (e: React.PointerEvent) => {
    const g = grip.current;
    if (!g) return;
    setHeight(Math.min(maxH(), Math.max(H_MIN, g.h0 + (g.y0 - e.clientY))));
  };
  const onGripUp = () => {
    if (!grip.current) return;
    grip.current = null;
    save("htl:songH", height);
  };

  return (
    <div className="song-panel" role="dialog" aria-label="Song" style={{ bottom: dock.bottom, height: Math.min(full ? maxH() : height, maxH()) }}>
      <div className="song-grip" onPointerDown={onGripDown} onPointerMove={onGripMove} onPointerUp={onGripUp} title="Drag to resize" />
      <div className="song-bar">
        <button className={`song-play ${clock.playing ? "on" : ""}`} onClick={() => (locked ? undefined : clock.playing ? studio.stop() : studio.play())} aria-label={clock.playing ? "Stop" : "Play"}>
          {clock.playing ? "■" : "▶"}
        </button>
        <button onClick={() => (locked ? undefined : studio.seek(0))} aria-label="Back to the start">
          ⏮
        </button>
        <button
          className={`song-rec ${recording ? "on" : ""}`}
          disabled={!armed && !recording}
          title={recording ? "Stop recording (keeps playing)" : armed ? "Record into the armed track" : "Arm a track (●) to record into it"}
          onClick={() => {
            if (locked) return;
            if (recording) studio.stopRecording();
            else studio.record();
          }}
        >
          ●
        </button>
        <div className="song-tray">
          <button
            className={`song-cap ${tray.cap ? "ready" : ""}`}
            disabled={!tray.cap}
            draggable={!!tray.cap && !locked}
            onDragStart={dragSrc("capture")}
            onClick={() => drop("capture")}
            title={tray.cap ? `CAPTURE the ${tray.cap} hit${tray.cap > 1 ? "s" : ""} you just played — click: onto the armed track at the playhead · drag: onto any track and bar` : "CAPTURE: play some pads, then press this to keep what you played — no record needed"}
          >
            ⟲{tray.cap ? <b>{tray.cap}</b> : null}
          </button>
          {(["A", "B"] as const).map((d) =>
            tray[d] ? (
              <button key={d} className="song-chip" draggable={!locked} onDragStart={dragSrc(d)} onClick={() => drop(d)} title={`Deck ${d}'s loop (${tray[d]} hits) — click: onto the armed track at the playhead · drag: onto any track and bar`}>
                {d}⟳
              </button>
            ) : null,
          )}
        </div>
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
        <div className="song-zoom">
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
        <button title={full ? "Restore" : "Maximize"} onClick={() => setFull((f) => !f)} aria-pressed={full}>
          {full ? "⤡" : "⤢"}
        </button>
        <button className="song-close" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      {lanes.length === 0 ? (
        <div className={`song-empty ${dropLane === "+" ? "drop" : ""}`} {...laneDrop(null)}>
          <button className="song-add" onClick={addTrack} disabled={locked}>
            + Track
          </button>
          <span>Arm it ●, press record, play the pads — or just play, then ⟲ capture it.</span>
        </div>
      ) : (
        <div
          className="song-scroll"
          onPointerMove={onMove}
          onPointerUp={onUp}
          onClick={() => setSel(null)}
          onWheel={(e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
          }}
        >
          <div className="song-canvas" style={{ width: NAME_W + songBars * ppb }}>
            <div className="song-ruler" onClick={(e) => (e.stopPropagation(), seekTo(e))}>
              <span className="song-ruler-pad" style={{ width: NAME_W }} />
              {Array.from({ length: songBars }, (_, i) =>
                i % labelEvery === 0 ? (
                  <span key={i} style={{ left: NAME_W + i * ppb }}>
                    {i + 1}
                  </span>
                ) : null,
              )}
            </div>
            {lanes.map((l) => (
              <div
                key={l.id}
                className={`song-lane ${dropLane === l.id ? "drop" : ""}`}
                style={{ height: LANE_H, backgroundSize: `${ppb}px 100%`, backgroundPosition: `${NAME_W}px 0` }}
                {...laneDrop(l.id)}
              >
                <div className="song-lane-head" style={{ width: NAME_W }}>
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
                  <span className="song-lane-name" title={l.name}>
                    {l.name}
                  </span>
                </div>
                {recording && armed === l.id && <div className="song-block song-recclip" ref={recClip} />}
                {blocks
                  .filter((b) => b.lane === l.id)
                  .map((b) => (
                    <div
                      key={b.id}
                      className={`song-block ${b.kind === "pads" ? "pads" : ""} ${b.id === sel ? "sel" : ""}`}
                      style={{ left: x(b.startTick), width: Math.max(6, x(b.lengthTicks) - NAME_W - 2) }}
                      onPointerDown={(e) => onBlockDown(e, b.id, b.startTick)}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {b.loopTicks && b.loopTicks < b.lengthTicks
                        ? Array.from({ length: Math.floor(b.lengthTicks / b.loopTicks) - 1 }, (_, k) => (
                            <i key={k} className="song-rep" style={{ left: x(b.loopTicks! * (k + 1)) - NAME_W }} />
                          ))
                        : null}
                      {b.kind === "pads"
                        ? Array.from({ length: Math.max(1, Math.ceil(b.lengthTicks / b.loopTicks)) }, (_, k) =>
                            b.notes
                              .filter((n) => k * b.loopTicks + n.tick < b.lengthTicks)
                              .map((n) => (
                                <i key={`${k}:${n.id}`} className="song-note" style={{ left: x(k * b.loopTicks + n.tick) - NAME_W, top: `${8 + ((n.pad * 7) % 70)}%` }} />
                              )),
                          )
                        : null}
                    </div>
                  ))}
              </div>
            ))}
            <div className={`song-addrow ${dropLane === "+" ? "drop" : ""}`} style={{ width: NAME_W }} {...laneDrop(null)}>
              <button className="song-add" onClick={addTrack} disabled={locked}>
                + Track
              </button>
            </div>
            <div className="song-head" ref={head} />
          </div>
        </div>
      )}
    </div>
  );
}
