import { useContext, useEffect, useRef } from "react";
import { SpineContext } from "../App/spine";
import type { Deck } from "@htl/audio";
import type { LyricsSource, LyricsLine } from "@htl/lyrics";

// The four sources are NOT interchangeable and the badge must not pretend they are — you should be
// able to tell at a glance whether these words are timed to this track's own vocal or only line by
// line. (There is no YT tag any more: YouTube captions are not a lyrics source, 2026-11-19.)
// A short text tag, not an emoji: it sits at the strip's edge in the muted colour and only says
// more in its tooltip (operator, 2026-11-19: the strip "is probably the weakest link the way it
// looks and breaks"; the 🎯 floated mid-ribbon).
const SOURCE_TAG: Record<LyricsSource, { icon: string; label: string }> = {
  aligned: { icon: "SYNC", label: "every word placed on this track's own vocal onsets" },
  lrclib: { icon: "LRC", label: "line-synced lyrics — turn on stem separation for word-level timing" },
  estimated: { icon: "EST", label: "right words, but no synced file existed — timing derived from the vocal alone" },
  pool: { icon: "POOL", label: "from the community pool: words another device looked up and timed" },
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

// ★ EVERY WORD, NONE ON TOP OF ANOTHER (operator, 2026-11-23, with screenshots: words went missing,
// "All this running around" read "♪ this running around", and the dots left for the dropped words
// "fight for space with the lyrics"). Words FLOW like text: each starts at its onset, or just after
// the word before it when that one is still in the way, so a dense run of words reads as a phrase a
// little behind the beat instead of losing half of itself. The drift is how far a word was pushed.
const WORD_SPACE = 4; // px between words of one line
const LINE_SPACE = 10; // px before a new line's first word (room for its line mark)
export const WORD_DRIFT_MAX = 36; // px a word may sit after its own onset and still read as "on it"
export const WORD_DRIFT_SHARE = 0.15; // past this share of words drifted further, the strip reads by lines

/** Word positions, flowed: x = onsets (px), w = widths, lineStart = whether a word begins a line. */
export function flowWords(x: number[], w: number[], lineStart: boolean[]): { left: number[]; drift: number[]; drifted: number } {
  const left = new Array<number>(x.length);
  const drift = new Array<number>(x.length);
  let right = -Infinity;
  let drifted = 0;
  for (let i = 0; i < x.length; i++) {
    const l = Math.max(x[i], right + (lineStart[i] ? LINE_SPACE : WORD_SPACE));
    left[i] = l;
    drift[i] = l - x[i];
    if (drift[i] > WORD_DRIFT_MAX) drifted++;
    right = l + w[i];
  }
  return { left, drift, drifted };
}

// ★ WHOLE LINES OR NONE (same day: zoomed out, every line was cut to "All this runni…", "Tryin' to
// cove…", which reads as nothing). The line being sung always shows in full; working out from it,
// a line shows in full where it fits before the next shown one, and is left out where it does not.
/** Which lines show: s = line starts (px), w = full widths, active = the line being sung (-1: none). */
export function placeLines(s: number[], w: number[], active: number, gap = LABEL_GAP): boolean[] {
  const show = new Array<boolean>(s.length).fill(false);
  const a = active >= 0 && active < s.length ? active : -1;
  if (a >= 0) show[a] = true;
  let right = a >= 0 ? s[a] + w[a] : -Infinity;
  for (let i = a + 1; i < s.length; i++) {
    if (s[i] >= right + gap) {
      show[i] = true;
      right = s[i] + w[i];
    }
  }
  let left = a >= 0 ? s[a] : Infinity;
  for (let i = a - 1; i >= 0; i--) {
    if (s[i] + w[i] + gap <= left) {
      show[i] = true;
      left = s[i];
    }
  }
  return show;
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
  status?: string | null; // live lyric state — looking up, waiting for the vocal stem, aligning
  windowSec: number;
  onSeek?: (position: number) => void;
  onReprocess?: () => void; // wrong lyrics → re-resolve from scratch (LRCLIB again, then the vocal stem)
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  // null outside the app (tests): no engine, no latency to take off.
  const spine = useContext(SpineContext);
  const engineRef = useRef(spine?.engine ?? null);
  engineRef.current = spine?.engine ?? null;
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
    track.classList.toggle("has-words", words.length > 0); // a line-timed copy (no words) lights whole lines

    const wordT: number[] = words.map((w) => w.t);
    const wordD: number[] = words.map((w) => w.d ?? 0); // held duration → the fill under the label
    // Label widths, measured once per lyric set in the strip's own font (a canvas, no layout).
    const measureCtx = document.createElement("canvas").getContext("2d");
    const cs = getComputedStyle(wordsEl);
    if (measureCtx) measureCtx.font = `${cs.fontWeight} 11px ${cs.fontFamily}`;
    const textW = (t: string) => (measureCtx ? measureCtx.measureText(t).width : t.length * 6);
    const wordW = words.map((w) => textW(w.w));
    // Lines are measured BOLD: the one being sung is drawn bold, and measured in the regular weight it
    // came out a word short ("…as soon as I stepped in the …"). The rest just get a hair more room.
    if (measureCtx) measureCtx.font = `700 11px ${cs.fontFamily}`;
    const lineW = cues.map((c) => Math.ceil(textW(c.text)) + 10); // + the 4 px pad, the mark, a hair

    let raf = 0;
    let laidPps = -1;
    let laidW = -1;
    let activeWord = -2;
    let activePhrase = -2;
    let lineModeNow = false;
    let laidLines = -2;
    let lineShow: boolean[] = [];
    let lineFull: number[] = [];
    const wordIsLineStart = words.map((_, i) => lineStarts.has(i));

    const loop = () => {
      let w = widthRef.current;
      if (w <= 0) w = widthRef.current = wrap.clientWidth;
      if (w > 0) {
        const rate = Math.max(deck.rate, 0.01);
        const window = Math.max(0.1, windowRef.current * rate);
        const pps = w / window; // px per second — identical scale to the waveform's toX
        const pos = deck.visualPosition();

        // ★ THE KARAOKE FOLLOWS WHAT YOU HEAR, NOT WHAT IS COMPUTED (operator, 2026-11-23: "at detail
        // level the karaoke is off timing"). The playhead is the audio clock, which runs ahead of the
        // speaker by the output latency, the stretch cushion and any Bluetooth offset (audibleLatency);
        // on a wireless output that lit each word a fifth of a second before it was sung. The strip
        // still scrolls with the waveform; only WHICH word is lit, and its fill, come from `heard`.
        const lat = deck.playing ? (engineRef.current?.audibleLatency() ?? 0) * rate : 0;
        const heard = Math.max(0, pos - lat);

        // Current PHRASE (the line being sung) — the line layout is laid out around it.
        let pi = -1;
        for (let i = 0; i < cues.length; i++) {
          if (cues[i].start <= heard) pi = i;
          else break;
        }

        // Layout only when the scale (or, in line mode, the line being sung) changes — not per frame.
        if (Math.abs(pps - laidPps) > 1e-4 || w !== laidW) {
          const flowed = flowWords(wordT.map((t) => t * pps), wordW, wordIsLineStart);
          for (let i = 0; i < wordT.length; i++) {
            const el = wordsEl.children[i] as HTMLElement | undefined;
            if (el) el.style.left = `${flowed.left[i]}px`;
          }
          const lineMode = wordT.length === 0 || flowed.drifted / wordT.length > WORD_DRIFT_SHARE;
          track.classList.toggle("line-mode", lineMode);
          lineModeNow = lineMode;
          for (let i = 0; i < cues.length; i++) {
            const el = phrasesEl.children[i] as HTMLElement | undefined;
            if (el) el.style.left = `${cues[i].start * pps}px`;
          }
          laidPps = pps;
          laidW = w;
          laidLines = -2; // re-place the lines at the new scale
        }
        if (lineModeNow && pi !== laidLines) {
          const cap = Math.max(40, w * 0.9); // one line never wider than the strip
          lineFull = lineW.map((lw) => Math.min(lw, cap));
          lineShow = placeLines(cues.map((c) => c.start * pps), lineFull, pi);
          for (let i = 0; i < cues.length; i++) {
            const el = phrasesEl.children[i] as HTMLElement | undefined;
            if (!el) continue;
            el.classList.toggle("no-label", !lineShow[i]);
            el.style.width = `${lineFull[i]}px`;
            el.style.transform = "";
          }
          laidLines = pi;
        }

        // Scroll so NOW sits at centre — one transform write per frame.
        track.style.transform = `translateX(${w / 2 - pos * pps}px)`;

        // Current WORD (exact times) → deck-accent tick + label, and its duration bar FILLS
        // as the playhead sweeps it: a long word takes a long time to fill (the "long word"
        // cue), a quick word snaps full.
        let wi = -1;
        for (let i = 0; i < wordT.length; i++) {
          if (wordT[i] <= heard) wi = i;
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
          const pct = d > 0 ? Math.max(0, Math.min(1, (heard - wordT[activeWord]) / d)) : 1;
          const fill = fillOf(activeWord);
          if (fill) fill.style.width = `${pct * 100}%`;
        }
        if (pi !== activePhrase) {
          (phrasesEl.children[activePhrase] as HTMLElement | undefined)?.classList.remove("on");
          (phrasesEl.children[pi] as HTMLElement | undefined)?.classList.add("on");
          activePhrase = pi;
        }
        // ★ THE LINE BEING SUNG STAYS IN VIEW. Zoomed in, a line's start scrolls off the left long
        // before it ends, and the strip went blank mid-line. The active line slides to the view's
        // left edge, like a sticky header, never into the next line that is showing.
        if (lineModeNow && activePhrase >= 0) {
          const el = phrasesEl.children[activePhrase] as HTMLElement | undefined;
          if (el) {
            const viewLeft = pos * pps - w / 2 + 4;
            const start = cues[activePhrase].start * pps;
            let next = Infinity;
            for (let i = activePhrase + 1; i < cues.length; i++) {
              if (lineShow[i]) {
                next = cues[i].start * pps;
                break;
              }
            }
            const full = lineFull[activePhrase] ?? lineW[activePhrase];
            const shift = Math.max(0, Math.min(viewLeft - start, next - LABEL_GAP - start - 28));
            el.style.transform = shift > 0 ? `translateX(${shift}px)` : "";
            el.style.width = `${Math.max(0, Math.min(full, next - LABEL_GAP - start - shift))}px`;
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

  // `?? null`: a source this build doesn't know (a stale "youtube" from an old session host) shows no tag.
  const tag = source ? (SOURCE_TAG[source] ?? null) : null;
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
            onClick={() => onReprocess()}
          >
            ↻ LRC
          </button>
        </span>
      )}
    </span>
  );

  // ★ THE BAR MUST EXIST WHILE IT IS WORKING. It used to `return null` on zero cues, so for the
  // entire time lyrics were being looked up, waiting for the vocal stem, aligning, or failing (in the
  // Whisper era: downloading a model and decoding),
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
      {/* Keep the state visible even once lyrics ARE showing — a re-derive (🎤↻) or a pass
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
