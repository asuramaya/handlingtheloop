import { useEffect, useRef } from "react";
import type { Deck } from "@htl/audio";
import type { LyricsSource, LyricsLine } from "@htl/lyrics";

// The four sources are NOT interchangeable and the badge must not pretend they are — you should be
// able to tell at a glance whether these words are GROUND TRUTH aligned to this track's own vocal,
// or a caption file somebody typed. That distinction is most of "can I trust what I'm reading".
// A short text tag, not an emoji: it sits at the strip's edge in the muted colour and only says
// more in its tooltip (operator, 2026-11-19: the strip "is probably the weakest link the way it
// looks and breaks"; the 🎯 floated mid-ribbon).
const SOURCE_TAG: Record<LyricsSource, { icon: string; label: string }> = {
  aligned: { icon: "SYNC", label: "every word placed on this track's own vocal onsets" },
  lrclib: { icon: "LRC", label: "line-synced lyrics — turn on stem separation for word-level timing" },
  estimated: { icon: "EST", label: "right words, but no synced file existed — timing derived from the vocal alone" },
  pool: { icon: "POOL", label: "aligned by someone else's device, shared to the community pool" },
  youtube: { icon: "YT", label: "YouTube captions (no word timing, and only as good as the uploader)" },
};

// ★ ONE LAYER AT A TIME, LABELS THAT NEVER COLLIDE (operator, 2026-11-19, with two screenshots: the
// line chip drawn on top of the word labels doubled words ("…inside" "inside", "Must be a morning"
// + "orning"), labels ran into each other because the room test was a fixed 34 px gap rather than
// the word's own width, and every word wore a tick plus an underline that read as red brackets).
//   • WORD mode: each word's text at its exact onset. A label shows only if it fits before the next
//     shown label (real measured widths, greedy left to right); a word without room is a small dot,
//     so the rhythm stays readable. The word being sung lights in the deck accent with a fill under
//     its own text for how long it is held. The first word of each line carries a faint line mark.
//   • LINE mode, when zoomed out so far that most words would be dots: each line's text at its
//     start, cut with an ellipsis before the next line, the line being sung lit. Never both.
const LABEL_GAP = 8; // px between one shown label and the next
export const WORD_MODE_MIN = 0.4; // below this share of words with room, the strip reads by lines

/** Which labels show: left to right, a label shows when it starts at least LABEL_GAP past the end
 *  of the last one shown (x = its onset, px; w = its measured width). Pure, so it is tested. */
export function placeLabels(x: number[], w: number[], gap = LABEL_GAP): { show: boolean[]; shown: number } {
  const show = new Array<boolean>(x.length).fill(false);
  let shown = 0;
  let lastRight = -Infinity;
  for (let i = 0; i < x.length; i++) {
    if (x[i] >= lastRight + gap) {
      show[i] = true;
      lastRight = x[i] + w[i];
      shown++;
    }
  }
  return { show, shown };
}

// A per-deck LYRIC TIMELINE on the SAME time axis as the waveform above. Every WORD is a tick
// at its EXACT time (the musical cheat — see precisely when each word lands vs the beats);
// LOD collapses them into phrases as you zoom:
//   • zoomed in  → word labels at each tick; the sung word lights the deck accent.
//   • zoomed out → labels collapse; the line/phrase text shows, ticks fade to a vocal-rhythm
//                  comb, and the line being sung stays readable as a chip.
// Past/future words are normal text colour — only the current word is deck-coloured. Tap a
// word (or phrase) to jump to that exact moment.
export function CaptionBar({
  deck,
  accent,
  cues,
  source,
  status,
  windowSec,
  onSeek,
  onReprocess,
}: {
  deck: Deck;
  accent: string;
  cues: LyricsLine[];
  source?: LyricsSource | null;
  status?: string | null; // live lyric state — model download, decode %, waiting for the vocal stem
  windowSec: number;
  onSeek?: (position: number) => void;
  onReprocess?: (engine: "lrclib" | "youtube") => void; // wrong lyrics → re-resolve from scratch
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const phrasesRef = useRef<HTMLDivElement>(null);
  const wordsRef = useRef<HTMLDivElement>(null);
  const widthRef = useRef(0);
  const windowRef = useRef(windowSec);
  windowRef.current = windowSec;

  // Flat word list (chronological) — built in render so JSX + the rAF index identically.
  const words: { t: number; w: string; d?: number }[] = [];
  const lineStarts = new Set<number>(); // index of each line's first word (a faint line mark)
  for (const c of cues) {
    if (c.words?.length) lineStarts.add(words.length);
    if (c.words) for (const wd of c.words) words.push(wd);
  }

  useEffect(() => {
    const wrap = wrapRef.current;
    const track = trackRef.current;
    const phrasesEl = phrasesRef.current;
    const wordsEl = wordsRef.current;
    if (!wrap || !track || !phrasesEl || !wordsEl || cues.length === 0) return;

    // Measure HERE (re-runs when cues land) — a mount-only observer would attach before the
    // null-until-lyrics node exists and width would stay 0.
    const measure = () => (widthRef.current = wrap.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    track.classList.toggle("has-words", words.length > 0); // youtube fallback (no words) lights whole lines

    const wordT: number[] = words.map((w) => w.t);
    const wordD: number[] = words.map((w) => w.d ?? 0); // held duration → the fill under the label
    // Label widths, measured once per lyric set in the strip's own font (a canvas, no layout).
    const measureCtx = document.createElement("canvas").getContext("2d");
    const cs = getComputedStyle(wordsEl);
    if (measureCtx) measureCtx.font = `${cs.fontWeight} 11px ${cs.fontFamily}`;
    const textW = (t: string) => (measureCtx ? measureCtx.measureText(t).width : t.length * 6);
    const wordW = words.map((w) => textW(w.w));
    const lineW = cues.map((c) => textW(c.text) + 8);

    let raf = 0;
    let laidPps = -1;
    let laidW = -1;
    let activeWord = -2;
    let activePhrase = -2;
    let lineModeNow = false;

    const loop = () => {
      let w = widthRef.current;
      if (w <= 0) w = widthRef.current = wrap.clientWidth;
      if (w > 0) {
        const rate = Math.max(deck.rate, 0.01);
        const window = Math.max(0.1, windowRef.current * rate);
        const pps = w / window; // px per second — identical scale to the waveform's toX
        const pos = deck.visualPosition();

        // Layout (positions + which labels show) only when the scale changes — not per frame.
        if (Math.abs(pps - laidPps) > 1e-4 || w !== laidW) {
          const placed = placeLabels(wordT.map((t) => t * pps), wordW);
          for (let i = 0; i < wordT.length; i++) {
            const el = wordsEl.children[i] as HTMLElement | undefined;
            if (!el) continue;
            el.style.left = `${wordT[i] * pps}px`;
            el.classList.toggle("no-label", !placed.show[i]);
          }
          const lineMode = wordT.length === 0 || placed.shown / wordT.length < WORD_MODE_MIN;
          track.classList.toggle("line-mode", lineMode);
          lineModeNow = lineMode;
          // Lines: at their start, never past the next line's start.
          for (let i = 0; i < cues.length; i++) {
            const el = phrasesEl.children[i] as HTMLElement | undefined;
            if (!el) continue;
            const left = cues[i].start * pps;
            const next = i + 1 < cues.length ? cues[i + 1].start * pps : left + lineW[i];
            el.style.left = `${left}px`;
            const room = next - left - LABEL_GAP;
            el.style.width = `${Math.max(0, Math.min(lineW[i], room))}px`;
            el.classList.toggle("no-label", room < 28);
          }
          laidPps = pps;
          laidW = w;
        }

        // Scroll so NOW sits at centre — one transform write per frame.
        track.style.transform = `translateX(${w / 2 - pos * pps}px)`;

        // Current WORD (exact times) → deck-accent tick + label, and its duration bar FILLS
        // as the playhead sweeps it: a long word takes a long time to fill (the "long word"
        // cue), a quick word snaps full.
        let wi = -1;
        for (let i = 0; i < wordT.length; i++) {
          if (wordT[i] <= pos) wi = i;
          else break;
        }
        const fillOf = (i: number) => (wordsEl.children[i] as HTMLElement | undefined)?.querySelector<HTMLElement>(".cw-fill") ?? null;
        if (wi !== activeWord) {
          (wordsEl.children[activeWord] as HTMLElement | undefined)?.classList.remove("cw-on");
          const oldFill = fillOf(activeWord);
          if (oldFill) oldFill.style.width = "0%"; // reset the previous word's fill
          (wordsEl.children[wi] as HTMLElement | undefined)?.classList.add("cw-on");
          activeWord = wi;
        }
        if (activeWord >= 0) {
          const d = wordD[activeWord];
          const pct = d > 0 ? Math.max(0, Math.min(1, (pos - wordT[activeWord]) / d)) : 1;
          const fill = fillOf(activeWord);
          if (fill) fill.style.width = `${pct * 100}%`;
        }
        // Current PHRASE → readable chip (the zoom-out grace).
        let pi = -1;
        for (let i = 0; i < cues.length; i++) {
          if (cues[i].start <= pos) pi = i;
          else break;
        }
        if (pi !== activePhrase) {
          const prev = phrasesEl.children[activePhrase] as HTMLElement | undefined;
          if (prev) {
            prev.classList.remove("on");
            prev.style.transform = "";
            prev.style.width = `${Math.max(0, Math.min(lineW[activePhrase], (activePhrase + 1 < cues.length ? cues[activePhrase + 1].start * pps : Infinity) - cues[activePhrase].start * pps - LABEL_GAP))}px`;
          }
          (phrasesEl.children[pi] as HTMLElement | undefined)?.classList.add("on");
          activePhrase = pi;
        }
        // ★ THE LINE BEING SUNG STAYS IN VIEW. Zoomed in, a line's start scrolls off the left long
        // before it ends, and the strip went blank mid-line. The active line slides to the view's
        // left edge (never past where the next line starts), like a sticky header.
        if (lineModeNow && activePhrase >= 0) {
          const el = phrasesEl.children[activePhrase] as HTMLElement | undefined;
          if (el) {
            const viewLeft = pos * pps - w / 2 + 4;
            const start = cues[activePhrase].start * pps;
            const end = activePhrase + 1 < cues.length ? cues[activePhrase + 1].start * pps - LABEL_GAP : start + lineW[activePhrase];
            const shift = Math.max(0, Math.min(viewLeft - start, end - start - 28));
            el.style.transform = shift > 0 ? `translateX(${shift}px)` : "";
            el.style.width = `${Math.max(0, Math.min(lineW[activePhrase], end - start - shift))}px`;
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck, cues]);

  const tag = source ? SOURCE_TAG[source] : null;
  const tools = (
    <span className="caption-tools">
      {tag && (
        <span className="caption-source" title={tag.label} aria-label={tag.label}>
          {tag.icon}
        </span>
      )}
      {onReprocess && (
        <span className="caption-reprocess">
          <button
            className="caption-redo"
            aria-label="Re-fetch and re-align lyrics"
            onClick={() => onReprocess("lrclib")}
          >
            ↻ LRC
          </button>
          <button
            className="caption-redo"
            aria-label="Reload YouTube captions"
            onClick={() => onReprocess("youtube")}
          >
            ↻ YT
          </button>
        </span>
      )}
    </span>
  );

  // ★ THE BAR MUST EXIST WHILE IT IS WORKING. It used to `return null` on zero cues, so for the
  // entire time Whisper was downloading a model, waiting for the vocal stem, decoding, or failing,
  // there was NOTHING ON SCREEN AT ALL — which is precisely why "I can't tell when or if they're
  // firing". Now: no cues + no state → genuinely idle, render nothing. No cues but something IS
  // happening → render the state, with the retry buttons in reach.
  if (cues.length === 0) {
    if (!status) return null;
    return (
      <div className="caption-bar caption-idle" ref={wrapRef} style={{ ["--accent" as string]: accent }}>
        <span className="caption-state" aria-live="polite">
          <span className="lane-proc-dot" />
          {status}
        </span>
        {tools}
      </div>
    );
  }

  return (
    <div className="caption-bar beatlock" ref={wrapRef} style={{ ["--accent" as string]: accent }}>
      {/* Keep the state visible even once lyrics ARE showing — a re-decode (🎤↻) or a Whisper pass
          upgrading a stale pooled transcript is otherwise completely invisible. */}
      {status && (
        <span className="caption-state over" aria-live="polite">
          <span className="lane-proc-dot" />
          {status}
        </span>
      )}
      <div className="caption-track" ref={trackRef}>
        <div className="caption-phrases" ref={phrasesRef}>
          {cues.map((c, i) => (
            <button key={i} className="caption-phrase" title={c.text} onClick={() => onSeek?.(c.start)}>
              <span className="cp-text">{c.text}</span>
            </button>
          ))}
        </div>
        <div className="caption-words" ref={wordsRef}>
          {words.map((wd, i) => (
            <button key={i} className={`caption-word${lineStarts.has(i) ? " cw-line" : ""}`} title={wd.w} onClick={() => onSeek?.(wd.t)}>
              <span className="cw-dot" />
              <span className="cw-label">
                {wd.w}
                <span className="cw-fill" />
              </span>
            </button>
          ))}
        </div>
      </div>
      {tools}
    </div>
  );
}
