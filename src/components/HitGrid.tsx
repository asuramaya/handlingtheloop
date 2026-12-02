import { useEffect, useRef, useState } from "react";
import { PPQ, ticksPerBar } from "@htl/clock/songClock";
import type { KitPad, PatternView } from "@htl/studio/arrangement";
import { blockPhase } from "@htl/studio/block";
import type { Studio } from "@htl/studio/studio";

// THE HIT GRID — inside a pad clip (docs/daw-layer.md §7 stage 8: "change the hat on step 7"). Ableton's
// clip view, MPC grid: one row per pad the clip has a sound for, one column per 1/16 of its loop. Click
// an empty step to add a hit, a lit one to take it out; the wheel over a lit step sets its velocity
// (brightness). Q snaps every hit to the grid (the MPC's Timing Correct, applied). "+ pad" gives the clip
// a sound it does not have yet, taken from what that pad plays now. Every change is a song edit (it
// crosses the room; a NEW hit is its own entity, so two people adding to one clip both keep theirs).

const STEP = PPQ / 4; // a 1/16
const CELL0 = 20; // a step's width, px (zoomed with Ctrl/⌘ + wheel)
const LABEL_W = 64;

/** A pad's short name: G1–G8 global, A1–A8 / B1–B8 a deck's region pads (Sampler's layout). */
export const padLabel = (pad: number) => (pad < 8 ? `G${pad + 1}` : pad < 16 ? `A${pad - 7}` : `B${pad - 15}`);

export function HitGrid({ studio, clip, locked, padSource, onClose, onEditPad }: { studio: Studio; clip: PatternView; locked: boolean; padSource: (pad: number) => KitPad | null; onClose: () => void; onEditPad?: (pad: number) => void }) {
  const bar = ticksPerBar(studio.clock.timeSig);
  const steps = Math.max(1, Math.ceil(clip.loopTicks / STEP));
  const pads = Object.keys(clip.kit)
    .map(Number)
    .sort((a, b) => a - b);
  const head = useRef<HTMLDivElement>(null);
  const [, force] = useState(0);
  // ZOOM (operator, 2026-12-02: "let zoom scroll also work on that side"): Ctrl/⌘ + wheel (a pinch)
  // widens or narrows the steps, around the step under the pointer. Native listener: React's is passive.
  const [CELL, setCell] = useState(() => {
    try {
      const v = Number(localStorage.getItem("htl:hitCell"));
      return v >= 8 && v <= 80 ? v : CELL0;
    } catch {
      return CELL0;
    }
  });
  const cellRef = useRef(CELL);
  cellRef.current = CELL;
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const on = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const old = cellRef.current;
      const n = Math.round(Math.min(80, Math.max(8, old * Math.exp(-e.deltaY * (Math.abs(e.deltaY) < 20 ? 0.02 : 0.003)))));
      if (n === old) return;
      const vx = e.clientX - el.getBoundingClientRect().left;
      const at = (el.scrollLeft + vx - LABEL_W) / old;
      cellRef.current = n;
      setCell(n);
      try {
        localStorage.setItem("htl:hitCell", String(n));
      } catch {
        /* private mode */
      }
      requestAnimationFrame(() => (el.scrollLeft = Math.max(0, LABEL_W + at * n - vx)));
    };
    el.addEventListener("wheel", on, { passive: false });
    return () => el.removeEventListener("wheel", on);
  }, []);

  // The playhead, inside the loop, while the song is in this clip (read per frame, never pushed).
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const el = head.current;
      if (el) {
        const pos = studio.positionTick;
        const inClip = studio.clock.playing && pos >= clip.startTick && pos < clip.startTick + clip.lengthTicks;
        const cs = clip.startTick - blockPhase(clip).offset;
        const into = ((((pos - cs) % clip.loopTicks) + clip.loopTicks) % clip.loopTicks) / STEP;
        el.style.display = inClip ? "block" : "none";
        el.style.transform = `translateX(${LABEL_W + into * CELL}px)`;
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [studio, clip.startTick, clip.lengthTicks, clip.loopTicks, clip.offsetTicks, CELL]);

  const notesAt = (pad: number, col: number) => clip.notes.filter((n) => n.pad === pad && n.tick >= col * STEP && n.tick < (col + 1) * STEP);
  const toggle = (pad: number, col: number) => {
    if (locked) return;
    const here = notesAt(pad, col);
    if (here.length) studio.batch(() => here.forEach((n) => studio.removeNote(clip.id, n.id)));
    else studio.addNote(clip.id, pad, col * STEP, 100);
  };
  const velocity = (pad: number, col: number, dy: number) => {
    if (locked) return;
    for (const n of notesAt(pad, col)) studio.setNoteVelocity(clip.id, n.id, n.velocity + (dy < 0 ? 8 : -8), `vel:${clip.id}:${n.id}`);
    force((x) => x + 1);
  };
  const addable = Array.from({ length: 24 }, (_, i) => i).filter((p) => !(p in clip.kit) && padSource(p));
  const bars = clip.loopTicks / bar;

  return (
    <div className="hit-grid" onPointerDown={(e) => e.stopPropagation()}>
      <div className="hit-bar">
        <b>{clip.name ?? "Pad clip"}</b>
        <span className="hit-len">
          <button title="Half the loop" disabled={locked || clip.loopTicks <= STEP * 4} onClick={() => !locked && studio.setLoop(clip.id, Math.max(STEP * 4, clip.loopTicks / 2))}>
            ÷2
          </button>
          <span>{Number.isInteger(bars) ? `${bars} bar${bars === 1 ? "" : "s"}` : `${bars.toFixed(2)} bars`}</span>
          <button title="Double the loop (its hits repeat into the new half)" disabled={locked || clip.loopTicks >= 16 * bar} onClick={() => !locked && doubleLoop(studio, clip)}>
            ×2
          </button>
        </span>
        <button title="Timing Correct: every hit onto the 1/16 grid" disabled={locked} onClick={() => !locked && studio.quantizeClip(clip.id)}>
          Q
        </button>
        <span className="hit-groove" title="GROOVE — the clip's feel, applied as it plays (its hits are never rewritten). RANDOM differs every pass, and is the same for everyone in the room.">
          <label>
            Swing
            <select value={clip.groove?.swing ?? 50} disabled={locked} onChange={(e) => !locked && studio.setGroove(clip.id, { swing: Number(e.target.value) })}>
              {[50, 54, 58, 62, 66, 70, 75].map((v) => (
                <option key={v} value={v}>
                  {v === 50 ? "off" : `${v}%`}
                </option>
              ))}
            </select>
          </label>
          <select value={clip.groove?.base ?? STEP} disabled={locked} title="The grid the groove works on" onChange={(e) => !locked && studio.setGroove(clip.id, { base: Number(e.target.value) })}>
            <option value={STEP}>1/16</option>
            <option value={STEP * 2}>1/8</option>
          </select>
          <label title="Pull each hit toward its line before the swing">
            Q
            <input type="range" min={0} max={100} step={5} value={clip.groove?.quantize ?? 0} disabled={locked} onChange={(e) => !locked && studio.setGroove(clip.id, { quantize: Number(e.target.value) })} />
          </label>
          <label title="Humanize: random timing, up to ±½ a step">
            Rnd
            <input type="range" min={0} max={100} step={5} value={clip.groove?.random ?? 0} disabled={locked} onChange={(e) => !locked && studio.setGroove(clip.id, { random: Number(e.target.value) })} />
          </label>
        </span>
        {addable.length > 0 && (
          <select
            className="hit-add"
            value=""
            disabled={locked}
            title="Give this clip a sound it does not have yet — what that pad plays now"
            onChange={(e) => {
              const p = Number(e.target.value);
              const kp = padSource(p);
              if (!locked && kp) studio.setKitPad(clip.id, p, kp);
              e.target.blur();
            }}
          >
            <option value="">+ pad</option>
            {addable.map((p) => (
              <option key={p} value={p}>
                {padLabel(p)}
              </option>
            ))}
          </select>
        )}
        <span className="hit-hint" />
        <button className="hit-close" onClick={onClose} aria-label="Close the hit grid">
          ✕
        </button>
      </div>
      <div className="hit-scroll" ref={scroller}>
        <div className="hit-canvas" style={{ width: LABEL_W + steps * CELL }}>
          {pads.map((pad) => (
            <div key={pad} className="hit-row">
              <span className="hit-label" style={{ width: LABEL_W }}>
                <button className="hit-name" title="Edit this sound (pitch, trim, fades, reverse…)" onClick={() => onEditPad?.(pad)}>
                  {padLabel(pad)}
                </button>
                <button className="hit-unpad" title="Take this sound out of the clip (its hits are kept, silent)" onClick={() => !locked && studio.setKitPad(clip.id, pad, null)}>
                  ✕
                </button>
              </span>
              {Array.from({ length: steps }, (_, col) => {
                const here = notesAt(pad, col);
                const vel = here.reduce((m, n) => Math.max(m, n.velocity), 0);
                const off = here.length ? here[0].tick - col * STEP : 0;
                return (
                  <button
                    key={col}
                    className={`hit-cell ${col % 4 === 0 ? "beat" : ""} ${Math.floor(col / 4) % 2 ? "alt" : ""} ${(col * STEP) % bar === 0 ? "bar" : ""} ${here.length ? "on" : ""}`}
                    style={{ width: CELL, ["--vel" as string]: String(0.25 + (0.75 * vel) / 127) }}
                    title={here.length ? `${padLabel(pad)} · step ${col + 1} · velocity ${vel}${off ? ` · ${off} ticks late` : ""}` : `${padLabel(pad)} · step ${col + 1}`}
                    onClick={() => toggle(pad, col)}
                    onWheel={(e) => here.length && velocity(pad, col, e.deltaY)}
                  >
                    {off ? <i className="hit-off" style={{ left: `${(off / STEP) * 100}%` }} /> : null}
                  </button>
                );
              })}
            </div>
          ))}
          {/* No sounds yet (a new beat): the pads you have, to pick from — no sentence about it. */}
          {pads.length === 0 && (
            <div className="hit-empty">
              {addable.map((p) => (
                <button key={p} className="hit-pick" disabled={locked} onClick={() => !locked && padSource(p) && studio.setKitPad(clip.id, p, padSource(p)!)}>
                  + {padLabel(p)}
                </button>
              ))}
            </div>
          )}
          <div className="hit-head" ref={head} />
        </div>
      </div>
    </div>
  );
}

/**
 * ×2 (Ableton's "duplicate loop"): the loop doubles and its hits are copied into the new half, so it
 * sounds the same until edited; a clip shorter than the new loop grows to hold it. One undo.
 */
export function doubleLoop(studio: Studio, clip: PatternView) {
  const loop = clip.loopTicks * 2;
  studio.batch(() => {
    studio.setLoop(clip.id, loop); // first: a hit is clamped into the loop it is added to
    for (const n of clip.notes) if (n.tick < clip.loopTicks) studio.addNote(clip.id, n.pad, n.tick + clip.loopTicks, n.velocity);
    if (clip.lengthTicks < loop) studio.resizeBlock(clip.id, loop);
  });
}
