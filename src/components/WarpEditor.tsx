import { useEffect, useRef, useState } from "react";
import { PPQ, ticksPerBar } from "@htl/clock/songClock";
import { blockPhase, type Block } from "@htl/studio/block";
import { peakColumns } from "@htl/studio/peaks";
import type { Studio } from "@htl/studio/studio";
import { secAtTick, tickAtSec, warpedTicks, warpPieces } from "@htl/studio/warp";

// THE WARP VIEW — inside an audio clip (Live 12 ch. 9.2, Warp Markers). The clip's audio drawn on its
// own beat grid: what plays at each beat. A WARP MARKER pins a moment of the audio to a beat; drag one
// and the audio either side stretches to fit (a drifting take, pinned beat by beat). Double-click the
// waveform to pin the moment there (on a transient, if one is close) — that changes nothing you hear
// until you drag it; double-click a marker to take it out. AUTO pins every transient near a grid line
// onto that line. The markers are one field of the clip: the room hears the same map.

const STEP = PPQ / 4;
const H = 120;

export function WarpEditor({
  studio,
  clip,
  locked,
  peaks,
  onsets,
  onClose,
  onSample,
}: {
  /** Switch to the SAMPLE editor (trim, pitch, fades, reverse, slice). */
  onSample?: () => void;
  studio: Studio;
  clip: Block & { srcBpm: number };
  locked: boolean;
  peaks: Float32Array | null;
  onsets: number[] | null;
  onClose: () => void;
}) {
  const bar = ticksPerBar(studio.clock.timeSig);
  const dur = clip.source.end - clip.source.start;
  const markers = clip.warp ?? [];
  const len = Math.max(clip.loopTicks ?? 0, warpedTicks(clip.srcBpm, clip.warp, dur), bar);
  const [pxPerBar, setPxPerBar] = useState(240);
  const scale = pxPerBar / bar; // px per tick
  const width = Math.ceil(len * scale);
  const canvas = useRef<HTMLCanvasElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const drag = useRef<{ sec: number; x0: number; t0: number; g: string } | null>(null);
  const [grid, setGrid] = useState(STEP);

  // The waveform, piece by piece of the map, and the grid.
  const mkey = JSON.stringify(markers);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(width * dpr));
    c.height = Math.round(H * dpr);
    const g = c.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, H);
    const css = getComputedStyle(c);
    g.fillStyle = css.getPropertyValue("--grid") || "#888";
    for (let t = 0; t <= len; t += STEP) {
      g.globalAlpha = t % bar === 0 ? 0.6 : t % PPQ === 0 ? 0.3 : 0.12;
      g.fillRect(Math.round(t * scale), 0, 1, H);
    }
    g.globalAlpha = 1;
    if (!peaks) return;
    g.fillStyle = css.color;
    const mid = H / 2;
    for (const p of warpPieces(clip.srcBpm, clip.warp, 0, len)) {
      if (p.s0 >= dur) break;
      const s1 = Math.min(p.s1, dur);
      const x0 = p.t0 * scale;
      const w = ((p.t1 - p.t0) * scale * (s1 - p.s0)) / (p.s1 - p.s0);
      const n = Math.max(1, Math.round(w));
      const cols = peakColumns(peaks, p.s0 / dur, s1 / dur, n);
      for (let i = 0; i < n; i++) {
        const h = Math.max(0.5, Math.min(1, cols[i]) * (H / 2 - 2));
        g.fillRect(x0 + (i * w) / n, mid - h, Math.max(1, w / n), h * 2);
      }
    }
  }, [peaks, width, len, scale, bar, dur, clip.srcBpm, mkey]); // eslint-disable-line react-hooks/exhaustive-deps

  // The playhead, inside the clip's content, while the song is in it.
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const el = head.current;
      if (el) {
        const pos = studio.positionTick;
        const inClip = studio.clock.playing && pos >= clip.startTick && pos < clip.startTick + clip.lengthTicks;
        const { step, offset } = blockPhase(clip);
        const cs = clip.startTick - offset;
        const into = Number.isFinite(step) ? ((((pos - cs) % step) + step) % step) : pos - cs;
        el.style.display = inClip ? "block" : "none";
        el.style.transform = `translateX(${into * scale}px)`;
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [studio, clip, scale]);

  const tickOf = (e: React.PointerEvent | React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).closest(".warp-canvas")!.getBoundingClientRect();
    return Math.max(0, (e.clientX - r.left) / scale);
  };

  /** Pin the moment under the pointer — on a transient, if one is within a few pixels. */
  const pin = (e: React.MouseEvent) => {
    if (locked) return;
    const t = tickOf(e);
    let sec = secAtTick(clip.srcBpm, clip.warp, t);
    const near = (onsets ?? []).map((s) => [s, Math.abs(tickAtSec(clip.srcBpm, clip.warp, s) - t) * scale] as const).sort((a, b) => a[1] - b[1])[0];
    if (near && near[1] < 6) sec = near[0];
    studio.addWarpMarker(clip.id, sec);
  };

  const onMarkerDown = (e: React.PointerEvent, sec: number, tick: number) => {
    if (locked) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    // A gesture per DRAG (not per marker): two drags in quick succession are two undos.
    drag.current = { sec, x0: e.clientX, t0: tick, g: `warp:${clip.id}:${sec}:${e.timeStamp}` };
  };
  const onMarkerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || locked) return;
    const raw = d.t0 + (e.clientX - d.x0) / scale;
    const tick = e.shiftKey ? raw : Math.round(raw / STEP) * STEP; // Shift: off the grid
    studio.moveWarpMarker(clip.id, d.sec, tick, d.g);
  };
  const onMarkerUp = () => {
    drag.current = null;
  };

  // The tempo of each stretch of the take (Live shows it on the segment).
  const pieces = markers.length ? warpPieces(clip.srcBpm, clip.warp, 0, markers[markers.length - 1][1]) : [];

  return (
    <div className="hit-grid warp-view" onPointerDown={(e) => e.stopPropagation()}>
      <div className="hit-bar">
        <b>Warp</b>
        <span className="hit-len">{clip.srcBpm.toFixed(1)} BPM take</span>
        <span className="hit-len" title="Zoom">
          <button onClick={() => setPxPerBar((z) => Math.max(60, z / 1.5))} aria-label="Zoom out">
            −
          </button>
          <button onClick={() => setPxPerBar((z) => Math.min(2400, z * 1.5))} aria-label="Zoom in">
            +
          </button>
        </span>
        <span className="hit-len" title="AUTO-WARP — every transient near a grid line is pinned onto it (following a drifting take, marker by marker)">
          <button disabled={locked || !onsets?.length} onClick={() => !locked && onsets && studio.quantizeWarp(clip.id, onsets, grid)}>
            Auto
          </button>
          <select value={grid} disabled={locked} onChange={(e) => setGrid(Number(e.target.value))} aria-label="Auto-warp grid">
            <option value={PPQ}>beat</option>
            <option value={STEP * 2}>1/8</option>
            <option value={STEP}>1/16</option>
          </select>
        </span>
        <button disabled={locked || !markers.length} title="Take every marker out: the take plays straight at its tempo again" onClick={() => !locked && studio.setWarpMarkers(clip.id, [])}>
          Clear
        </button>
        {onSample && (
          <button title="The sample: trim, pitch, gain, fades, reverse, slice" onClick={onSample}>
            Sample
          </button>
        )}
        <span className="hit-hint" />
        <button className="hit-close" onClick={onClose} aria-label="Close the warp view">
          ✕
        </button>
      </div>
      <div className="hit-scroll">
        <div className="warp-canvas" style={{ width, height: H }} onDoubleClick={pin} data-testid="warp-canvas">
          <canvas ref={canvas} className="warp-wave" style={{ width, height: H }} />
          {(onsets ?? []).map((s) => (
            <i key={`o${s}`} className="warp-onset" style={{ left: tickAtSec(clip.srcBpm, clip.warp, s) * scale }} />
          ))}
          {pieces.map((p) => (
            <span key={`p${p.t0}`} className="warp-bpm" style={{ left: p.t0 * scale + 4 }}>
              {(((p.t1 - p.t0) / PPQ / (p.s1 - p.s0)) * 60).toFixed(1)}
            </span>
          ))}
          {markers.map(([sec, tick]) => (
            <div
              key={sec}
              className="warp-marker"
              data-sec={sec}
              style={{ left: tick * scale }}
              title={`${sec.toFixed(3)} s of the take, pinned to beat ${(tick / PPQ + 1).toFixed(2)}`}
              onPointerDown={(e) => onMarkerDown(e, sec, tick)}
              onPointerMove={onMarkerMove}
              onPointerUp={onMarkerUp}
              onPointerCancel={onMarkerUp}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (!locked) studio.removeWarpMarker(clip.id, sec);
              }}
            />
          ))}
          <div className="hit-head" ref={head} />
        </div>
      </div>
    </div>
  );
}
