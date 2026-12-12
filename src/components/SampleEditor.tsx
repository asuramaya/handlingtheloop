import { useEffect, useRef, useState } from "react";
import type { SourceRef } from "@htl/studio/source";
import { peakColumns } from "@htl/studio/peaks";
import { ValueCell } from "./ValueCell";
import { StemPicker } from "./StemPicker";

// THE SAMPLE EDITOR (operator, 2026-12-02: "nuanced, powerful sample controls … take inspiration from
// ableton live audio tweaking and sampler controller for each pad"). Ableton's Simpler for a deck's SMP
// pad (the song arranger it was born in is retired, 2026-12-05: "the sample editor and the technology
// for that could be useful within the dj setting").
//
//   the waveform, with START and END you drag — out as well as in (a sample is a reference into its
//     track, so there is always more of it either side)
//   TRANSPOSE · DETUNE (varispeed, as a sampler pitches) · GAIN
//   FADE IN · FADE OUT · REVERSE (rendered into the sample, the same for everyone)
//   pads: TEMPO (synced to the song, or free at its own speed) · MODE (one-shot / gate / loop)
//
// Every change is an edit of the kit pad (the room gets it; a drag is one undo).

export interface SampleState {
  name: string;
  source: SourceRef;
  gain: number; // linear
  pitch: number; // semitones (+ cents)
  /** Pads: tempo-free (own speed). Undefined = not offered (an audio clip follows its warp). */
  free?: boolean;
  /** Kit pads: how a press plays it. Undefined = not offered. */
  mode?: "oneshot" | "gate" | "loop" | "bounce";
}

export function SampleEditor({
  state,
  locked,
  peaksOf,
  onChange,
  onPlay,
  onClose,
  stems,
}: {
  state: SampleState;
  locked: boolean;
  /** The waveform of any slice of the track (null while it is being made). */
  peaksOf: (s: SourceRef) => Float32Array | null;
  /** Apply a change; `gesture` joins a drag into one undo. */
  onChange: (next: Partial<SampleState>, gesture?: string) => void;
  onPlay?: () => void;
  /** Its own ✕. Absent when the editor sits in a menu, whose foot closes it. */
  onClose?: () => void;
  /** ★ THE PAD'S STEMS, here and not in a second menu (operator, 2026-12-11: the pad menu "is probably moot
   *  if we roll it all up into the sample editor"). Absent when the deck has no stems: the question does
   *  not apply. A filter: empty = the full mix. */
  stems?: { mask: number; onCommit: (mask: number) => void };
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
    const fi = Math.min(s.fadeIn ?? 0, end - start);
    const fo = Math.min(s.fadeOut ?? 0, end - start);
    // The fades are drawn INTO the waveform (what you will hear), not as a separate curve.
    const env = (t: number) => {
      let k = 1;
      if (fi > 0 && t < start + fi) k = Math.min(k, (t - start) / fi);
      if (fo > 0 && t > end - fo) k = Math.min(k, (end - t) / fo);
      return Math.max(0, k);
    };
    const cin = css.getPropertyValue("--samp-in").trim() || "#cfd6e4";
    const cout = css.getPropertyValue("--samp-out").trim() || "#3a4150";
    // ★ WHAT YOU WILL HEAR (operator, 2026-12-11: "reverse and the full button set dont reflect on the
    // waveform in real time"). Inside the sample the picture is its output: REVERSED (the column mirrored
    // across the sample) and at its GAIN, with the fades on top, as the bake makes it (shapeChannels:
    // reverse first, then the fades over the result). Outside it, the track as it is.
    const colAt = (i: number) => cols[Math.max(0, Math.min(w - 1, Math.round(i)))] ?? 0;
    const xi = (t: number) => ((t - win.a) / W) * w;
    const gainK = Math.min(2, Math.max(0, state.gain));
    for (let i = 0; i < w; i++) {
      const t = win.a + (i / w) * W;
      const inside = t >= start && t <= end;
      const src = inside && s.rev ? xi(start + end - t) : i;
      const a = Math.min(1, colAt(src) * (inside ? gainK : 1)) * (mid - 2);
      if (inside) {
        const k = env(t);
        if (k < 1) {
          g.fillStyle = cout;
          g.fillRect(i, mid - a, 1, a * 2);
        }
        g.fillStyle = cin;
        const ak = Math.max(0.5, a * k);
        g.fillRect(i, mid - ak, 1, ak * 2);
      } else {
        g.fillStyle = cout;
        const ao = Math.max(0.5, a);
        g.fillRect(i, mid - ao, 1, ao * 2);
      }
    }
    // The fade ramps themselves: a thin line from silence up to full, at the top edge.
    const xs = (t: number) => ((t - win.a) / W) * w;
    g.strokeStyle = css.getPropertyValue("--samp-edge").trim() || "#b07cff";
    g.lineWidth = Math.max(1, devicePixelRatio);
    g.beginPath();
    g.moveTo(xs(start), h - 1);
    g.lineTo(xs(start + fi), 1);
    g.lineTo(xs(end - fo), 1);
    g.lineTo(xs(end), h - 1);
    if (fi > 0 || fo > 0) g.stroke();
  }, [peaks, win.a, win.b, start, end, s.fadeIn, s.fadeOut, s.rev, state.gain]); // eslint-disable-line react-hooks/exhaustive-deps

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
    <div className="samp" onPointerDown={(e) => e.stopPropagation()} data-sample-editor>
      <div className="samp-bar">
        <SampleName name={state.name} locked={locked} onRename={(name) => onChange({ name })} />
        <span className="samp-len">{ms(end - start)}</span>
        {onPlay && (
          <button title="Play it" onClick={onPlay}>
            ▶
          </button>
        )}
        <span className="samp-hint" />
        {onClose && (
          <button className="samp-close" onClick={onClose} aria-label="Close the sample editor">
            ✕
          </button>
        )}
      </div>
      <div className="samp-wave" ref={box} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}>
        <canvas ref={canvas} />
        {!peaks && <span className="samp-wait">…</span>}
        <i className="samp-shade" style={{ left: 0, width: xOf(start) }} />
        <i className="samp-shade" style={{ left: xOf(end), right: 0 }} />
        <button className="samp-edge start" style={{ left: xOf(start) }} title="START — drag (out to take more of the track)" onPointerDown={down("start")} data-edge="start" />
        <button className="samp-edge end" style={{ left: xOf(end) }} title="END — drag" onPointerDown={down("end")} data-edge="end" />
      </div>
      {stems && (
        <div className="samp-line" data-ctl="stems">
          <span className="samp-lbl">Stems</span>
          <StemPicker mask={stems.mask} onCommit={(m) => !locked && stems.onCommit(m)} />
        </div>
      )}
      {state.mode !== undefined && (
        // One letter each, as the deck's other pad rows: S(hot) G(ate) L(oop) B(ounce).
        <div className="samp-line" data-ctl="mode">
          <span className="samp-lbl">Mode</span>
          <span className="smp-modes" role="group" aria-label="Mode">
            {([
              { m: "oneshot", ch: "S", label: "One-shot: plays to its end" },
              { m: "gate", ch: "G", label: "Gate: plays while held" },
              { m: "loop", ch: "L", label: "Loop: until pressed again" },
              { m: "bounce", ch: "B", label: "Bounce: loops forward, then back" },
            ] as const).map((x) => (
              <button key={x.m} className={state.mode === x.m ? "active" : ""} disabled={locked} title={x.label} aria-label={x.label} onClick={() => onChange({ mode: x.m })}>
                {x.ch}
              </button>
            ))}
          </span>
        </div>
      )}
      <div className="samp-ctl">
        <Cell label="Transpose" value={st} min={-24} max={24} step={1} pivot={0} fmt={(v) => `${v > 0 ? "+" : ""}${v} st`} locked={locked} onChange={(v, g) => onChange({ pitch: v + cents / 100 }, g)} id="st" />
        <Cell label="Detune" value={cents} min={-50} max={50} step={1} pivot={0} fmt={(v) => `${v > 0 ? "+" : ""}${v} ct`} locked={locked} onChange={(v, g) => onChange({ pitch: st + v / 100 }, g)} id="ct" />
        <Cell label="Gain" value={Math.round(db * 2) / 2} min={-36} max={12} step={0.5} pivot={0} fmt={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`} locked={locked} onChange={(v, g) => onChange({ gain: 10 ** (v / 20) }, g)} id="db" />
        <Cell label="Fade in" value={Math.round((s.fadeIn ?? 0) * 1000)} min={0} max={Math.max(1, Math.min(2000, Math.round(len * 1000)))} step={1} fmt={(v) => `${v} ms`} locked={locked} onChange={(v, g) => shape({ fadeIn: v / 1000 }, g)} id="fi" />
        <Cell label="Fade out" value={Math.round((s.fadeOut ?? 0) * 1000)} min={0} max={Math.max(1, Math.min(4000, Math.round(len * 1000)))} step={1} fmt={(v) => `${v} ms`} locked={locked} onChange={(v, g) => shape({ fadeOut: v / 1000 }, g)} id="fo" />
      </div>
      <div className="samp-row">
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

      </div>
    </div>
  );
}

/** One control: the board's own knob cell (drag up/down or wheel; double-click resets). A drag is
 *  one undo (`samp:<id>` joins its edits). */
function Cell({ label, value, min, max, step, pivot, fmt, locked, onChange, id }: { label: string; value: number; min: number; max: number; step: number; pivot?: number; fmt: (v: number) => string; locked: boolean; onChange: (v: number, gesture?: string) => void; id: string }) {
  return (
    <div className="samp-cell" data-ctl={id}>
      <ValueCell label={label} value={value} min={min} max={max} step={step} pivot={pivot} reset={min} disabled={locked} format={fmt} onChange={(v) => !locked && onChange(v, `samp:${id}`)} />
    </div>
  );
}

/** The sample's NAME, renamed in place (operator, 2026-12-11: "i cannot rename the sample"): it reads as
 *  the title and is a field. Enter or leaving it saves; Escape puts it back (and does not close the editor). */
function SampleName({ name, locked, onRename }: { name: string; locked: boolean; onRename: (name: string) => void }) {
  const [draft, setDraft] = useState(name);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(name);
  }, [name]);
  const commit = () => {
    editing.current = false;
    const v = draft.trim();
    if (v && v !== name) onRename(v);
    else setDraft(name);
  };
  return (
    <input
      className="samp-name"
      value={draft}
      disabled={locked}
      aria-label="Sample name"
      maxLength={40}
      spellCheck={false}
      onFocus={(e) => {
        editing.current = true;
        e.currentTarget.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          editing.current = false;
          setDraft(name);
          requestAnimationFrame(() => (document.activeElement as HTMLElement | null)?.blur?.());
        }
      }}
    />
  );
}
