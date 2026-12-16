// ★ STEMS IN ONE LANE, STACKED (operator, 2026-12-11: "show the stacked stem waveforms in the sample editor
// so the layers are visible as they are added or removed", and the same look as an option for the main
// waveform: "stems without them being split into 4 lanes").
//
// One waveform, mirrored about its centre line, made of the four stems as LAYERS: in each column the stems
// share the column's height in proportion to how loud each is there, drums nearest the centre, then bass,
// vocals, instruments outward. The column's total height is the loudness of all of them together (capped
// at the lane), so the outline is the song's own waveform and the colours inside it say what it is made
// of. A stem that is off still draws, faint, and keeps its share: switching one never makes the shape
// jump, only its layer go dark, which is exactly "visible as they are added or removed".
//
// Shared by the sample editor (SampleEditor.tsx) and the deck waveform (WaveformViewport.tsx).

export interface StemLayer {
  /** Per-column loudness, 0..1 (already through the caller's display curve). */
  amp: ArrayLike<number>;
  /** Its colour (any canvas colour). */
  color: string;
  /** Lit (1) or off (faint). */
  alpha: number;
}

/**
 * Paint `layers` stacked across `n` columns, centred on `yc`, at most `half` px above and below it.
 * `scale` (per column, optional) shrinks a column's total: the sample editor's fades and gain.
 */
export function paintStemStack(
  ctx: CanvasRenderingContext2D,
  layers: readonly StemLayer[],
  n: number,
  yc: number,
  half: number,
  scale?: ArrayLike<number>,
): void {
  if (!layers.length || n <= 0) return;
  const tot = new Float32Array(n);
  const sum = new Float32Array(n);
  for (const l of layers) for (let x = 0; x < n; x++) sum[x] += Math.max(0, l.amp[x] ?? 0);
  for (let x = 0; x < n; x++) tot[x] = Math.min(1, sum[x]) * half * (scale ? Math.max(0, scale[x] ?? 1) : 1);
  const cum = new Float32Array(n);
  ctx.save();
  for (const l of layers) {
    ctx.globalAlpha = l.alpha;
    ctx.fillStyle = l.color;
    for (let x = 0; x < n; x++) {
      const s = sum[x];
      if (!(s > 0)) continue;
      const hgt = (tot[x] * Math.max(0, l.amp[x] ?? 0)) / s;
      if (hgt <= 0) continue;
      const c = cum[x];
      ctx.fillRect(x, yc - c - hgt, 1, hgt);
      ctx.fillRect(x, yc + c, 1, hgt);
      cum[x] = c + hgt;
    }
  }
  ctx.restore();
  // A hairline through silence, so a quiet stretch still reads as a line rather than nothing.
  ctx.save();
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = layers[0].color;
  for (let x = 0; x < n; x++) if (tot[x] < 0.5) ctx.fillRect(x, yc - 0.5, 1, 1);
  ctx.restore();
}

/** Lit layers first (nearest the centre), each group in its own order: the stems a pad plays read as a
 *  solid waveform about the centre line, the rest a faint fringe outside it. */
export const litFirst = <L extends Pick<StemLayer, "alpha">>(layers: readonly L[]): L[] => [
  ...layers.filter((l) => l.alpha === 1),
  ...layers.filter((l) => l.alpha !== 1),
];

/** The four stems, in the order they stack (centre outward) — the order the deck's lanes run. */
export const STACK_ORDER = ["drums", "bass", "vocals", "other"] as const;
