// The ribbon's cue shape: one line of text over a span of track time.
//
// YouTube captions used to be fetched here (/api/captions) as a lyrics source. They are gone
// (operator, 2026-11-19: "clear them out and take out youtube lyrics"): lyrics come from LRCLIB only,
// timed by its line clock or by a vocal stem. Only the shape remains.
export interface CaptionCue {
  start: number; // seconds
  end: number;
  text: string;
}
