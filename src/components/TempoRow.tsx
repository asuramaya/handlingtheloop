import { useRef, useState } from "react";
import type { Studio } from "@htl/studio/studio";
import { tempoAt } from "@htl/studio/tempo";

// THE TEMPO ROW — the arrangement's tempo points (studio/tempo.ts; Live 12: the song tempo automated on
// the master track). A step on a bar line, held until the next. Double-click the row to add a point
// on that bar (the first one also pins today's tempo to bar 1, so nothing before it changes); drag a
// point up/down for its tempo (Shift: fine) and sideways to another bar; the wheel nudges it; double-
// click it to take it out. A hand on the tempo (or a scene's tempo) overrides the points for the room:
// ↺ brings them back.

const H = 26;
const PX_PER_BPM = 3;

export function TempoRow({
  studio,
  locked,
  nameW,
  width,
  x,
  tickAtX,
  bar,
}: {
  studio: Studio;
  locked: boolean;
  nameW: number;
  width: number;
  x: (tick: number) => number;
  tickAtX: (clientX: number) => number;
  bar: number;
}) {
  const points = studio.tempoPoints;
  const drag = useRef<{ tick: number; from: number; bpm: number; x0: number; y0: number; key: string } | null>(null);
  const [, force] = useState(0);
  const overridden = studio.tempoOverridden;
  // The step line's height follows the tempo (within the points' own range), so the curve reads at a glance.
  const lo = Math.min(...points.map(([, b]) => b));
  const hi = Math.max(...points.map(([, b]) => b));
  const yOf = (bpm: number) => (hi > lo ? 4 + (1 - (bpm - lo) / (hi - lo)) * (H - 10) : H / 2 - 1);
  const barOf = (clientX: number) => Math.max(0, Math.floor(tickAtX(clientX) / bar) * bar);

  const add = (e: React.MouseEvent) => {
    if (locked) return;
    const t = barOf(e.clientX);
    const bpm = points.length ? tempoAt(points, t) : Math.round(studio.bpm * 10) / 10;
    studio.batch(() => {
      if (!points.length && t > 0) studio.setTempoPoint(0, bpm); // pin today's tempo first: nothing before it moves
      studio.setTempoPoint(t, bpm);
    });
    force((n) => n + 1);
  };

  const onDown = (e: React.PointerEvent, tick: number, bpm: number) => {
    if (locked) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { tick, from: tick, bpm, x0: e.clientX, y0: e.clientY, key: `tempo:${tick}:${e.timeStamp}` };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || locked) return;
    const dy = d.y0 - e.clientY;
    const bpm = Math.round((d.bpm + (e.shiftKey ? dy / (PX_PER_BPM * 10) : dy / PX_PER_BPM)) * (e.shiftKey ? 10 : 1)) / (e.shiftKey ? 10 : 1);
    // Sideways: to another bar — but never onto (and so over) another point.
    let to = d.from === 0 ? 0 : Math.max(bar, Math.round((d.from + tickAtX(e.clientX) - tickAtX(d.x0)) / bar) * bar); // bar 1's point stays on bar 1
    if (to !== d.tick && points.some(([t]) => t === to)) to = d.tick;
    studio.moveTempoPoint(d.tick, to, bpm, d.key);
    d.tick = to;
  };
  const onUp = () => {
    drag.current = null;
  };

  return (
    // The row owns its gestures: a click here never seeks or starts a box select on the timeline.
    <div className="song-tempo" style={{ height: H, width }} onDoubleClick={add} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} data-testid="tempo-row">
      <div className="song-tempo-head" style={{ width: nameW }} onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <span title="The arrangement's tempo: double-click the row to add a change on a bar">Tempo</span>
        {overridden && (
          <button className="song-ms reenable" title="Re-enable the tempo points (a hand or a scene's tempo overrode them)" onClick={() => !locked && studio.reEnableAutomation()}>
            ↺
          </button>
        )}
      </div>
      {points.map(([tick, bpm], i) => {
        const next = points[i + 1]?.[0];
        return (
          <div key={tick}>
            <i className={`song-tempo-span ${overridden ? "off" : ""}`} style={{ left: x(tick), top: yOf(bpm), width: next !== undefined ? x(next) - x(tick) : Math.max(0, width - x(tick)) }} />
            <span
              className={`song-tempo-pt ${overridden ? "off" : ""}`}
              data-tick={tick}
              style={{ left: x(tick) }}
              title={`${bpm} BPM from bar ${tick / bar + 1} — drag: tempo (Shift: fine) and bar · wheel: ±1 · double-click: remove`}
              onPointerDown={(e) => onDown(e, tick, bpm)}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              onWheel={(e) => {
                if (locked) return;
                studio.setTempoPoint(tick, bpm + (e.deltaY < 0 ? 1 : -1), `tempo-wheel:${tick}`);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (!locked) studio.setTempoPoint(tick, null);
              }}
            >
              {Number.isInteger(bpm) ? bpm : bpm.toFixed(1)}
            </span>
          </div>
        );
      })}
    </div>
  );
}
