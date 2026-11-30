import type { CSSProperties } from "react";

// A two-handle range on one line: two native range inputs laid over one track, so each handle keeps
// the browser's own keyboard, touch and screen-reader behaviour. An end pulled to its extreme is OPEN
// (undefined), which is how "no lower limit" is said without a separate control. `marks` are labelled
// ticks on the track (the decks' tempos), drawn in their own colour.

type Mark = { at: number; label: string; color?: string };

/** Marks closer than `near` become ONE tick, labelled "A·B" and drawn in both colours (operator,
 *  2026-11-17: two decks at the same tempo printed "B" over "A"). */
export function mergeMarks(marks: Mark[], near: number): { at: number; label: string; colors: string[] }[] {
  const sorted = [...marks].sort((a, b) => a.at - b.at);
  const out: { at: number; label: string; colors: string[]; n: number }[] = [];
  for (const m of sorted) {
    const last = out[out.length - 1];
    const color = m.color ?? "var(--accent)";
    if (last && m.at - last.at / last.n <= near) {
      last.at += m.at;
      last.n += 1;
      last.label += `·${m.label}`;
      last.colors.push(color);
    } else {
      out.push({ at: m.at, label: m.label, colors: [color], n: 1 });
    }
  }
  return out.map((g) => ({ at: g.at / g.n, label: g.label, colors: g.colors }));
}

export function RangeSlider({
  min,
  max,
  step,
  lo,
  hi,
  onChange,
  marks = [],
  label,
}: {
  min: number;
  max: number;
  step: number;
  lo: number | undefined;
  hi: number | undefined;
  onChange: (lo: number | undefined, hi: number | undefined) => void;
  marks?: Mark[];
  label: string;
}) {
  const l = lo ?? min;
  const h = hi ?? max;
  const pct = (v: number) => ((Math.max(min, Math.min(max, v)) - min) / (max - min)) * 100;
  const open = (v: number, end: number) => (v === end ? undefined : v);
  return (
    // When the handles sit on top of each other (a narrow window: ±6 % of 128 is a sliver of 60-200),
    // only the upper input can be grabbed. Put the one that can still MOVE on top: in the right half
    // that is the low handle (it can go left), in the left half the high one.
    <span className={`rs ${l > (min + max) / 2 ? "rs-lo-top" : ""}`} style={{ ["--lo" as string]: `${pct(l)}%`, ["--hi" as string]: `${pct(h)}%` } as CSSProperties}>
      <span className="rs-track" aria-hidden="true">
        <span className="rs-fill" />
        {mergeMarks(marks.filter((m) => m.at >= min && m.at <= max), (max - min) * 0.07 /* closer than this, the two letters touch */).map((g) => (
          <span
            key={g.label}
            className={`rs-mark ${g.colors.length > 1 ? "merged" : ""}`}
            style={{ left: `${pct(g.at)}%`, ["--mark" as string]: g.colors[0], ["--mark2" as string]: g.colors[g.colors.length - 1] } as CSSProperties}
          >
            <span className="rs-mark-label">{g.label}</span>
          </span>
        ))}
      </span>
      <input
        type="range"
        className="rs-in rs-lo"
        min={min}
        max={max}
        step={step}
        value={l}
        aria-label={`${label}, lowest`}
        onChange={(e) => {
          const v = Math.min(Number(e.target.value), h);
          onChange(open(v, min), hi);
        }}
      />
      <input
        type="range"
        className="rs-in rs-hi"
        min={min}
        max={max}
        step={step}
        value={h}
        aria-label={`${label}, highest`}
        onChange={(e) => {
          const v = Math.max(Number(e.target.value), l);
          onChange(lo, open(v, max));
        }}
      />
    </span>
  );
}
