import { useEffect, useRef, useState } from "react";
import type { SourceRef } from "@htl/studio/source";
import { peakColumns } from "@htl/studio/peaks";

// THE SAMPLE EDITOR (operator, 2026-12-02: "nuanced, powerful sample controls, that i can tap into
// whether sequenced or dropped raw into the playlist … take inspiration from ableton live audio
// tweaking and sampler controller for each pad"). Ableton's Simpler / clip view, one surface for every
// sample: a KIT PAD, a sound inside a BEAT, an AUDIO CLIP on the timeline.
//
//   the waveform, with START and END you drag — out as well as in (a sample is a reference into its
//     track, so there is always more of it either side)
//   TRANSPOSE · DETUNE (varispeed, as a sampler pitches) · GAIN
//   FADE IN · FADE OUT · REVERSE (rendered into the sample, the same for everyone)
//   pads: TEMPO (synced to the song, or free at its own speed) · MODE (one-shot / gate / loop)
//
// Every change is an edit of the song (the room gets it; a drag is one undo).

export interface SampleState {
  name: string;
  source: SourceRef;
  gain: number; // linear
  pitch: number; // semitones (+ cents)
  /** Pads: tempo-free (own speed). Undefined = not offered (an audio clip follows its warp). */
  free?: boolean;
  /** Kit pads: how a press plays it. Undefined = not offered. */
  mode?: "oneshot" | "gate" | "loop";
}

export function SampleEditor({
  state,
  locked,
  peaksOf,
  onChange,
  onPlay,
  onSlice,
  onWarp,
  onClose,
}: {
  /** Audio clips with a tempo: open the WARP view (markers pinned to beats). */
  onWarp?: () => void;
  state: SampleState;
  locked: boolean;
  /** The waveform of any slice of the track (null while it is being made). */
  peaksOf: (s: SourceRef) => Float32Array | null;
  /** Apply a change; `gesture` joins a drag into one undo. */
  onChange: (next: Partial<SampleState>, gesture?: string) => void;
  onPlay?: () => void;
  /** Audio clips: SLICE it at its hits into a pad beat (Ableton's "Slice to new MIDI track"). */
  onSlice?: () => void;
  onClose: () => void;
}) {
  const s = state.source;
  const len = s.end - s.start;
  // The window: the sample with a margin either side, so an edge can be dragged OUT. Re-centred when
  // the slice changes (after a drag), never during one.
  const [win, setWin] = useState(() => ({ a: Math.max(0, s.start - len * 0.5), b: s.end + len * 0.5 }));
  const [drag, setDrag] = useState<{ edge: "start" | "end"; t: number } | null>(null);
  useEffect(() => {
    if (!drag) setWin({ a: Math.max(0, s.start - len * 0.5), b: s.end + len * 0.5 });
  }, [s.videoId, s.start, s.end]); // eslint-disable-line react-hooks/exhaustive-deps
  const winSrc: SourceRef = { videoId: s.videoId, start: win.a, end: win.b, ...(s.stems ? { stems: s.stems } : {}) };
  const peaks = peaksOf(winSrc);
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const start = drag?.edge === "start" ? drag.t : s.start;
  const end = drag?.edge === "end" ? drag.t : s.end;
  const W = win.b - win.a;
  const xOf = (t: number) => `${((t - win.a) / W) * 100}%`;

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const w = (c.width = c.clientWidth * devicePixelRatio);
    const h = (c.height = c.clientHeight * devicePixelRatio);
    const g = c.getContext("2d");
    if (!g) return;
    g.clearRect(0, 0, w, h);
    if (!peaks) return;
    const cols = peakColumns(peaks, 0, 1, w);
    const mid = h / 2;
    const css = getComputedStyle(c);
    for (let i = 0; i < w; i++) {
      const t = win.a + (i / w) * W;
      const inside = t >= start && t <= end;
      g.fillStyle = inside ? css.getPropertyValue("--samp-in") || "#cfd6e4" : css.getPropertyValue("--samp-out") || "#3a4150";
      const amp = Math.max(0.5, Math.min(1, cols[i]) * (mid - 2));
      g.fillRect(i, mid - amp, 1, amp * 2);
    }
  }, [peaks, win.a, win.b, start, end]); // eslint-disable-line react-hooks/exhaustive-deps

  const tAt = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    return win.a + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * W;
  };
  const MIN = 0.01;
  const down = (edge: "start" | "end") => (e: React.PointerEvent) => {
    if (locked) return;
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ edge, t: edge === "start" ? s.start : s.end });
  };
  const move = (e: React.PointerEvent) => {
    if (!drag) return;
    const t = tAt(e.clientX);
    setDrag({ edge: drag.edge, t: drag.edge === "start" ? Math.min(t, s.end - MIN) : Math.max(t, s.start + MIN) });
  };
  const up = () => {
    if (!drag) return;
    const next = { ...s, [drag.edge]: Math.max(0, drag.t) };
    setDrag(null);
    if (next.end - next.start <= 30) onChange({ source: next });
  };
  const ms = (x: number) => `${Math.round(x * 1000)} ms`;
  const st = Math.trunc(state.pitch);
  const cents = Math.round((state.pitch - st) * 100);
  const db = state.gain > 0 ? 20 * Math.log10(state.gain) : -60;
  const shape = (v: Partial<Pick<SourceRef, "rev" | "fadeIn" | "fadeOut">>, gesture?: string) => onChange({ source: { ...s, ...v } }, gesture);

  return (
    <div className="hit-grid samp" onPointerDown={(e) => e.stopPropagation()} data-sample-editor>
      <div className="hit-bar">
        <b>{state.name}</b>
        <span className="samp-len">{ms(end - start)}</span>
        {onPlay && (
          <button title="Play it" onClick={onPlay}>
            ▶
          </button>
        )}
        {onWarp && (
          <button title="Warp: pin moments of the audio to beats" onClick={onWarp}>
            Warp
          </button>
        )}
        {onSlice && (
          <button title="Slice it at its hits into a pad beat (Ableton's Slice to new MIDI track)" disabled={locked} onClick={onSlice}>
            Slice to beat
          </button>
        )}
        <span className="hit-hint" />
        <button className="hit-close" onClick={onClose} aria-label="Close the sample editor">
          ✕
        </button>
      </div>
      <div className="samp-wave" ref={box} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}>
        <canvas ref={canvas} />
        {!peaks && <span className="samp-wait">…</span>}
        <i className="samp-shade" style={{ left: 0, width: xOf(start) }} />
        <i className="samp-shade" style={{ left: xOf(end), right: 0 }} />
        <button className="samp-edge start" style={{ left: xOf(start) }} title="START — drag (out to take more of the track)" onPointerDown={down("start")} data-edge="start" />
        <button className="samp-edge end" style={{ left: xOf(end) }} title="END — drag" onPointerDown={down("end")} data-edge="end" />
      </div>
      <div className="samp-ctl">
        <Knob label="Transpose" value={st} min={-24} max={24} step={1} fmt={(v) => `${v > 0 ? "+" : ""}${v} st`} locked={locked} onChange={(v, g) => onChange({ pitch: v + cents / 100 }, g)} id="st" />
        <Knob label="Detune" value={cents} min={-50} max={50} step={1} fmt={(v) => `${v > 0 ? "+" : ""}${v} ct`} locked={locked} onChange={(v, g) => onChange({ pitch: st + v / 100 }, g)} id="ct" />
        <Knob label="Gain" value={Math.round(db * 10) / 10} min={-36} max={12} step={0.5} fmt={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`} locked={locked} onChange={(v, g) => onChange({ gain: 10 ** (v / 20) }, g)} id="db" />
        <Knob label="Fade in" value={Math.round((s.fadeIn ?? 0) * 1000)} min={0} max={Math.min(2000, Math.round(len * 1000))} step={1} fmt={(v) => `${v} ms`} locked={locked} onChange={(v, g) => shape({ fadeIn: v / 1000 }, g)} id="fi" />
        <Knob label="Fade out" value={Math.round((s.fadeOut ?? 0) * 1000)} min={0} max={Math.min(4000, Math.round(len * 1000))} step={1} fmt={(v) => `${v} ms`} locked={locked} onChange={(v, g) => shape({ fadeOut: v / 1000 }, g)} id="fo" />
        <button className={`samp-tog ${s.rev ? "on" : ""}`} aria-pressed={!!s.rev} disabled={locked} onClick={() => shape({ rev: !s.rev })} data-ctl="rev">
          Reverse
        </button>
        {state.free !== undefined && (
          <span className="samp-seg" role="group" aria-label="Tempo">
            <button className={!state.free ? "on" : ""} disabled={locked} onClick={() => onChange({ free: false })} title="Stretched to the song's tempo">
              Sync
            </button>
            <button className={state.free ? "on" : ""} disabled={locked} onClick={() => onChange({ free: true })} title="At its own speed (only Transpose changes it)">
              Free
            </button>
          </span>
        )}
        {state.mode !== undefined && (
          <span className="samp-seg" role="group" aria-label="Mode">
            {(["oneshot", "gate", "loop"] as const).map((m) => (
              <button key={m} className={state.mode === m ? "on" : ""} disabled={locked} onClick={() => onChange({ mode: m })} title={m === "oneshot" ? "Plays to its end" : m === "gate" ? "Plays while held" : "Loops until pressed again"}>
                {m === "oneshot" ? "One-shot" : m === "gate" ? "Gate" : "Loop"}
              </button>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

/** A slider with its label and value: drag (one undo), double-click to reset. */
function Knob({ label, value, min, max, step, fmt, locked, onChange, id }: { label: string; value: number; min: number; max: number; step: number; fmt: (v: number) => string; locked: boolean; onChange: (v: number, gesture?: string) => void; id: string }) {
  const def = Math.min(max, Math.max(min, 0));
  return (
    <label className="samp-knob" onDoubleClick={() => !locked && onChange(def)} title="Double-click: reset">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} disabled={locked} onChange={(e) => !locked && onChange(Number(e.target.value), `samp:${id}`)} data-ctl={id} />
      <b>{fmt(value)}</b>
    </label>
  );
}
