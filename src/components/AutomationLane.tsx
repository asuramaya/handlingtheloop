import { useRef, useState } from "react";
import type { LaneView } from "@htl/studio/arrangement";
import { AUTO, type AutoParam } from "@htl/studio/automation";
import type { Studio } from "@htl/studio/studio";

// A track's VOLUME AUTOMATION, drawn over its lane (Ableton's envelopes, studio/automation.ts). Click to
// add a breakpoint, drag one to move it (on the snap grid), double-click to remove it. The line is the
// level the track will be at; while a hand on the fader has overridden it, it is drawn dashed (and the
// track header offers ↺ to re-enable). Every change is a song edit — the room rides the same envelope.

export function AutomationLane({
  studio,
  lane,
  locked,
  x,
  tickAtX,
  snap,
  width,
  height,
  left,
  param = "gain",
}: {
  /** Which envelope: the track's volume or its pan. */
  param?: AutoParam;
  studio: Studio;
  lane: LaneView;
  locked: boolean;
  /** Tick → px in the lane (incl. the header column). */
  x: (tick: number) => number;
  /** Client x → tick. */
  tickAtX: (clientX: number) => number;
  snap: (tick: number) => number;
  width: number;
  height: number;
  left: number;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ from: number } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const P = AUTO[param];
  const pts = lane[P.field] ?? [];
  const off = lane[P.off];
  const y = (v: number) => 4 + (1 - (v - P.min) / (P.max - P.min)) * (height - 8);
  const levelAtY = (clientY: number) => {
    const r = svg.current!.getBoundingClientRect();
    return Math.max(P.min, Math.min(P.max, P.min + (1 - (clientY - r.top - 4) / (height - 8)) * (P.max - P.min)));
  };
  const path = pts.length ? [`M ${left} ${y(pts[0][1])}`, ...pts.map(([t, v]) => `L ${x(t)} ${y(v)}`), `L ${left + width} ${y(pts[pts.length - 1][1])}`].join(" ") : "";
  const key = `auto:${lane.id}:${param}`;
  return (
    <svg
      ref={svg}
      className={`song-auto ${param} ${off ? "off" : ""}`}
      style={{ left: 0, width: left + width, height }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (locked) return;
        if (e.button !== 0 || (e.target as Element).tagName === "circle") return;
        (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
        const t = snap(tickAtX(e.clientX));
        studio.setAutoPoint(lane.id, t, levelAtY(e.clientY), key, param);
        drag.current = { from: t };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || locked) return;
        const t = snap(tickAtX(e.clientX));
        studio.moveAutoPoint(lane.id, d.from, t, levelAtY(e.clientY), key, param);
        d.from = t;
      }}
      onPointerUp={() => void (drag.current = null)}
    >
      {path && <path d={path} />}
      {pts.map(([t, v]) => (
        <circle
          key={t}
          cx={x(t)}
          cy={y(v)}
          r={hover === t ? 5 : 3.5}
          onPointerEnter={() => setHover(t)}
          onPointerLeave={() => setHover(null)}
          onPointerDown={(e) => {
            e.stopPropagation();
            if (locked) return;
            (e.currentTarget.ownerSVGElement as Element | null)?.setPointerCapture?.(e.pointerId);
            drag.current = { from: t };
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (!locked) studio.setAutoPoint(lane.id, t, null, undefined, param);
          }}
        >
          <title>{`${param === "gain" ? `${(20 * Math.log10(Math.max(1e-4, v))).toFixed(1)} dB` : Math.abs(v) < 0.01 ? "C" : `${Math.round(Math.abs(v) * 50)}${v < 0 ? "L" : "R"}`} — drag to move · double-click to remove`}</title>
        </circle>
      ))}
    </svg>
  );
}
