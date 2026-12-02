// THE SOUNDS SHELF — what you can arrange WITH (Live 12 ch. 5, the Browser: "drag it into a track").
//
// The operator, 2026-12-01: "im not sure where to begin arranging or composition, its alien". The song
// panel opened on an empty timeline that said "Arm it ●" — the material lived somewhere else (a deck,
// the sampler's pads) and nothing pointed there. The shelf puts the material IN the song panel: each
// loaded deck (its loop, or bars from its playhead, snapped to the track's own bar lines), every cut
// region pad, and what was just played. Drag one onto a track (or a session slot), or click it to
// start a 4-bar loop on its own track.
//
// Pure: the deck's state comes in as plain values, the result is a BlockCopy for Studio.paste.

import { barAnchor, type Beatgrid } from "../analysis/analyze";
import type { BlockCopy } from "./studio";
import { normalizeSource, type SourceRef } from "./source";
import { PPQ } from "../clock/songClock";

export interface ShelfItem {
  /** Stable while the item means the same thing ("A:loop", "A:bars:4", "pad:9"). */
  key: string;
  deck: "A" | "B";
  /** Short: "A1", "Deck A". */
  label: string;
  /** What it is: the pad's name, "loop · 4 beats", "4 bars from here". */
  name: string;
  source: SourceRef;
  /** The slice's tempo, FITTED so its length is a whole number of beats (it loops seamlessly). */
  srcBpm: number;
}

/**
 * A slice of a deck's track, as you hear it now: its LOOP if it has one, else `bars` bars from the
 * bar the playhead is in (the track's own downbeats, so a grab never starts mid-beat). Seconds.
 */
export function deckGrab(g: Beatgrid, position: number, loop: { start: number; end: number } | null, duration: number, bars: number): { start: number; end: number } | null {
  if (loop && loop.end - loop.start > 0.05) return { start: loop.start, end: Math.min(duration, loop.end) };
  let first = barAnchor(g, Math.max(0, position));
  // Before the track's first downbeat (a deck at 0:00) the bar "here" starts before the audio does:
  // take the first WHOLE bar instead — a clamped one would be short, and loop short.
  if (first.start < 0) first = barAnchor(g, first.start + first.length + 1e-3);
  let start = first.start;
  let end = start;
  for (let k = 0; k < bars; k++) end += barAnchor(g, end + 1e-3).length || first.length;
  // Past the track's end (a deck that played to the end — "here" is the last instant): step back whole
  // bars until the grab fits inside the track, rather than return a sliver.
  while (end > duration + 1e-3 && start - first.length >= -1e-3) {
    start -= first.length;
    end -= first.length;
  }
  start = Math.max(0, start);
  end = Math.min(duration, end);
  return end - start > 0.05 ? { start, end } : null;
}

/**
 * The tempo a slice should play at: the track's tempo, nudged so the slice is a WHOLE number of beats
 * — a 1-bar loop on a drifting grid is 3.97 beats at the track's average tempo and would creep a few
 * ms every repeat. Slices nowhere near whole beats (a one-shot) keep the track's tempo.
 */
export function fitTempo(seconds: number, bpm: number): number {
  const beats = (seconds * bpm) / 60;
  const whole = Math.round(beats);
  return whole >= 1 && Math.abs(beats - whole) <= 0.08 * whole ? Math.round(((whole * 60) / seconds) * 1000) / 1000 : bpm;
}

export function shelfItem(key: string, deck: "A" | "B", label: string, name: string, videoId: string, span: { start: number; end: number }, bpm: number, stems?: SourceRef["stems"], fx?: SourceRef["fx"]): ShelfItem {
  return { key, deck, label, name, source: normalizeSource({ videoId, start: span.start, end: span.end, stems, fx }), srcBpm: fitTempo(span.end - span.start, bpm) };
}

const ALL_STEMS = ["drums", "bass", "vocals", "other"] as const;
/** What a slice's stems ARE, in a word or two — the card and the track name say the same thing:
 *  "drums only", "no vocals", "drums+bass"; "" for the full mix. */
export function stemsPhrase(stems: SourceRef["stems"]): string {
  if (!stems?.length || stems.length >= ALL_STEMS.length) return "";
  if (stems.length === 1) return `${stems[0]} only`;
  const missing = ALL_STEMS.filter((n) => !stems.includes(n));
  return missing.length === 1 ? `no ${missing[0]}` : stems.join("+");
}

/** An item as a clip at `at`: it LOOPS, filling at least `minBars` bars (whole repeats). */
export function shelfClip(item: ShelfItem, at: { lane: string; startTick: number }, barTicks: number, minBars = 1): BlockCopy {
  const unit = Math.max(1, Math.round(((item.source.end - item.source.start) * item.srcBpm * PPQ) / 60));
  const reps = Math.max(1, Math.ceil((minBars * barTicks) / unit - 1e-6));
  return { kind: "audio", lane: at.lane, startTick: at.startTick, lengthTicks: unit * reps, loopTicks: unit, source: item.source, srcBpm: item.srcBpm };
}

/**
 * THE CHOP (an MPC's chop, from the shelf): a slice of a deck cut at its HITS — each hit its own pad,
 * a note where it fell — so the slice comes back as a pad clip that plays the same groove and can be
 * rearranged hit by hit in the hit grid. The way to start a beat with nothing cut beforehand.
 *
 * `onsets` are seconds into the slice (this board's analysis of the audio, warp.ts detectOnsets).
 * A slice grabbed on a downbeat starts ON a hit, and an onset detector cannot see a rise at its very
 * first sample: so the slice's start is a hit unless one is found within 30 ms of it. Hits closer than
 * a 1/32 are one hit; at most `maxHits` (the pads a clip can name).
 */
export function chopPlan(onsets: readonly number[], durSec: number, srcBpm: number, maxHits = 16): { hits: { start: number; end: number }[]; ticks: number[]; loopTicks: number } {
  const secPerTick = 60 / srcBpm / PPQ;
  const minGap = (PPQ / 8) * secPerTick;
  const on = [...onsets].filter((t) => t >= 0 && t < durSec).sort((a, b) => a - b);
  if (!on.length || on[0] > 0.03) on.unshift(0);
  const merged: number[] = [];
  for (const t of on) if (!merged.length || t - merged[merged.length - 1] >= minGap) merged.push(t);
  const starts = merged.slice(0, maxHits);
  const hits = starts.map((t, i) => ({ start: t, end: i + 1 < merged.length ? merged[i + 1] : durSec }));
  return { hits, ticks: starts.map((t) => Math.round(t / secPerTick)), loopTicks: Math.max(1, Math.round(durSec / secPerTick)) };
}
