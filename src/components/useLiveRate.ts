import { useEffect, useState } from "react";
import type { Deck } from "@htl/audio";

/** How far the sounding tempo must sit from the fader (%) before a readout calls it a bend. Above the
 *  sync phase-lock's trim, which nudges the rate by hundredths of a percent all the time. */
export const BEND_SHOWN_PCT = 0.1;

/** Is the deck sounding at a tempo other than its fader's (a bend from the outer jog ring)? */
export const isBent = (deck: Deck): boolean => Math.abs(deck.liveTempo - deck.tempo) >= BEND_SHOWN_PCT;

/**
 * Re-render the caller while the deck's SOUNDING tempo moves away from its fader and back (operator,
 * 2026-11-16: "when using the outer jog wheel the tempo and pitch react in real time"). A bend lives
 * in the engine and decays on its own, so nothing on the React side hears about it; this watches the
 * rate once a frame and renders only when the shown value changes (tempo to 0.01 %, so ~10-30 renders
 * across a bend, none at rest).
 */
export function useLiveRate(deck: Deck): void {
  const [, bump] = useState(0);
  useEffect(() => {
    let raf = 0;
    let shown = "";
    const loop = () => {
      const now = isBent(deck) ? deck.liveTempo.toFixed(2) : "rest";
      if (now !== shown) {
        shown = now;
        bump((n) => n + 1);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [deck]);
}
