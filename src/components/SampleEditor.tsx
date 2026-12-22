import { useEffect, useRef, useState } from "react";
import type { SourceRef } from "@htl/studio/source";
import { peakColumns } from "@htl/studio/peaks";
import { kitRouteChain, kitRouteDeck, type KitRoute } from "@htl/studio/arrangement";
import { ValueCell } from "./ValueCell";
import { StemPicker, STEMS } from "./StemPicker";
import { litFirst, paintStemStack, STACK_ORDER, type StemLayer } from "./stemStack";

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
  /** Kit pads: where it sounds ("own" = the pressing deck's channel; "A:<chain>" = into one of its chains).
   *  Undefined = not offered. */
  route?: KitRoute;
}

/** A deck's chain as the route menu sees it: its name and the stems it takes (chain bits; 0 = none). */
export interface RouteChain {
  name: string;
  stems: number;
}

/** Can a pad playing `padMask` (StemPicker bits; 0 = the whole mix) go into a chain taking `chainStems`?
 *  A chain that takes no stems is a send and takes anything; a whole-mix pad holds every stem; otherwise
 *  they must share one. */
export const chainTakesPad = (chainStems: number, padMask: number): boolean => chainStems === 0 || padMask === 0 || (chainStems & padMask) !== 0;

const MODES = [
  { m: "oneshot", word: "One-shot", label: "Plays to its end" },
  { m: "gate", word: "Gate", label: "Plays while held" },
  { m: "loop", word: "Loop", label: "Loops until pressed again" },
  { m: "bounce", word: "Bounce", label: "Loops forward, then back" },
] as const;

export function SampleEditor({
  state,
  locked,
  peaksOf,
  onChange,
  onPlay,
  onClose,
  stems,
  clipLen,
  source,
  chains,
  ownDeck,
  onBack,
  onMove,
  onRestore,
  onKeep,
  onClear,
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
  /** A CLIP's whole length (seconds): the window is the clip, no margin, and nothing drags past its ends. */
  clipLen?: number;
  /** Where the sound comes from (PadSource), given the callback that reports a recording's live label. */
  source?: (onRec: (label: string | null) => void) => React.ReactNode;
  /** Each deck's chains (its FX rack, the master chain left out) with the stems each takes (chain bits,
   *  0 = none): the route's second row, filtered to the chains this pad's stems match. */
  chains?: { A: readonly RouteChain[]; B: readonly RouteChain[] };
  /** The deck whose pad this is: what "own" (the default route) lights. */
  ownDeck?: "A" | "B";
  /** ‹ at the start of the name row: leave the editor (it sits in a menu with no foot). */
  onBack?: () => void;
  /** Pick the pad up: the next pad pressed is where it goes (padPick.ts). */
  onMove?: () => void;
  /** Host only, and only while this pad differs from the board before the session. */
  onRestore?: () => void;
  /** On someone else's board: copy it into your own pads (KeepPadGrid). */
  onKeep?: () => void;
  /** Clear the pad, at the end of the name row. */
  onClear?: () => void;
}) {
  // Which chip is open (its choices fill the chip line), and a recording's live label for the source chip.
  const [open, setOpen] = useState<null | "source" | "mode" | "route">(null);
  const [recLabel, setRecLabel] = useState<string | null>(null);
  const s = state.source;
  const len = s.end - s.start;
  // A new sound on the pad (a grab, a take, a file) is the source row's answer: the line goes back.
  useEffect(() => {
    setOpen((o) => (o === "source" && !recLabel ? null : o));
  }, [s.videoId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Where it sounds: the lit deck ("own" lights the pad's own), its chain, and the chains it can go into.
  const routeDeck = kitRouteDeck(state.route) ?? (state.route === "own" ? ownDeck ?? null : null);
  const routeChain = kitRouteChain(state.route);
  // ★ ONLY THE CHAINS THIS PAD'S STEMS MATCH (operator, 2026-12-16: a drum sample into a vocal-only chain
  // "is a bit confusing" whether or not it plays; "Only matching chains" chosen). A chain lists what it takes
  // from its deck's track; a pad playing other stems has no business in it, so it is not offered.
  const padMask = stems?.mask ?? 0;
  const names = (d: "A" | "B", mask: number) => (chains?.[d] ?? []).filter((c) => chainTakesPad(c.stems, mask)).map((c) => c.name);
  // The pad's own chain stays listed (struck) under its deck if it is gone.
  const chainsUnder = (d: "A" | "B") => {
    const have = names(d, padMask);
    return routeDeck === d && routeChain && !have.includes(routeChain) ? [...have, routeChain] : have;
  };
  // A stem pick that leaves the pad in a chain it no longer matches takes it back to that deck's channel.
  const commitStems = (m: number) => {
    if (locked || !stems) return;
    stems.onCommit(m);
    if (routeDeck && routeChain && (chains?.[routeDeck] ?? []).some((c) => c.name === routeChain) && !names(routeDeck, m).includes(routeChain)) onChange({ route: routeDeck });
  };
  const pickRoute = (r: KitRoute) => {
    setOpen(null);
    if (r !== state.route) onChange({ route: r });
  };
  // The window: the sample with a margin either side, so an edge can be dragged OUT. Re-centred when
  // the slice changes (after a drag), never during one.
  const winFor = () => (clipLen !== undefined ? { a: 0, b: Math.max(clipLen, s.end) } : { a: Math.max(0, s.start - len * 0.5), b: s.end + len * 0.5 });
  const [win, setWin] = useState(winFor);
  // A drag: one EDGE (t = where it is now), or the whole sample MOVED, grabbed in its middle (t = by how
  // many seconds, from the press at `from`).
  const [drag, setDrag] = useState<{ edge: "start" | "end" | "move"; t: number; from?: number } | null>(null);
  useEffect(() => {
    if (!drag) setWin(winFor());
  }, [s.videoId, s.start, s.end, clipLen]); // eslint-disable-line react-hooks/exhaustive-deps
  const winSrc: SourceRef = { videoId: s.videoId, start: win.a, end: win.b, ...(s.stems ? { stems: s.stems } : {}) };
  // ★ NEVER BLANK WHILE A NEW VIEW IS MADE (operator, 2026-12-11: "making changes makes the waveform briefly
  // disappear"). A changed slice re-centres the window and a picked stem changes the source: either is a
  // new bake, and peaksOf says null until it lands. Until then the last picture stays up.
  // It is drawn against the window it was MADE for (`span`), so the old picture sits where its sound is.
  const lastPeaks = useRef<{ p: Float32Array; a: number; b: number } | null>(null);
  const lastStacked = useRef<{ p: Float32Array[]; a: number; b: number } | null>(null);
  const freshPeaks = peaksOf(winSrc);
  if (freshPeaks) lastPeaks.current = { p: freshPeaks, a: win.a, b: win.b };
  const peaks = lastPeaks.current?.p ?? null;
  // ★ THE STEMS AS LAYERS (operator, 2026-12-11: "show the stacked stem waveforms in the sample editor so
  // the layers are visible as they are added or removed"). With stems on the deck the waveform is the four
  // stems stacked (stemStack.ts), the ones this pad plays lit and the rest faint, so picking a stem lights
  // its layer in place. Each stem's own peaks over the same window; until all four are made, the mix.
  const stemPeaks = stems ? STACK_ORDER.map((n) => peaksOf({ videoId: s.videoId, start: win.a, end: win.b, stems: [n] })) : null;
  const freshStacked = stemPeaks && stemPeaks.every(Boolean) ? (stemPeaks as Float32Array[]) : null;
  if (freshStacked) lastStacked.current = { p: freshStacked, a: win.a, b: win.b };
  const stacked = stems ? lastStacked.current?.p ?? null : null;
  const stemMaskNow = stems?.mask ?? 0;
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // ★ DRAWN AT THE SIZE IT IS SHOWN (operator, 2026-12-15: "looks low res when closed and opened again,
  // sometimes blacks out"). On a reopen the peaks are already made, so the first draw happens while the
  // menu is still opening and the canvas is a fraction of its size (measured 56×96 in a 422×147 box), or 0
  // (nothing at all). Nothing else changes after that, so the picture stayed stretched or empty. The
  // canvas's own size is part of what is drawn: it redraws whenever the box settles at a new size.
  const [px, setPx] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const read = () => {
      const w = Math.round(c.clientWidth * devicePixelRatio);
      const h = Math.round(c.clientHeight * devicePixelRatio);
      setPx((o) => (o.w === w && o.h === h ? o : { w, h }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  const start = drag?.edge === "start" ? drag.t : drag?.edge === "move" ? s.start + drag.t : s.start;
  const end = drag?.edge === "end" ? drag.t : drag?.edge === "move" ? s.end + drag.t : s.end;
  const W = win.b - win.a;
  // ★ REVERSED, THE WHOLE VIEW TURNS AROUND (operator, 2026-12-11: "reverse is a bit weird, backwards, it
  // reverses the selected area instead of the whole sample and the in/out are flipped"). Left to right is
  // always the order you HEAR it: reversed, the track runs right to left across the box, margins included,
  // so the sample still continues into its surroundings, and its START (the track's earlier edge) sits on
  // the right where the reversed sound ends. Every position goes through this one mapping.
  const rev = !!s.rev;
  const fx = (t: number) => (rev ? (win.b - t) / W : (t - win.a) / W); // 0..1 across the box
  const xOf = (t: number) => `${fx(t) * 100}%`;
  const lo = Math.min(fx(start), fx(end));
  const hi = Math.max(fx(start), fx(end));

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const { w, h } = px;
    if (!w || !h) return; // not laid out yet: the observer draws it once it is
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    if (!g) return;
    g.clearRect(0, 0, w, h);
    if (!peaks && !stacked) return;
    // Columns over THIS window from peaks made over theirs (the same window, once the new bake lands).
    const over = (p: Float32Array, at: { a: number; b: number } | null) => {
      const S = at ? at.b - at.a : W;
      const f0 = at ? (win.a - at.a) / S : 0;
      const f1 = at ? (win.b - at.a) / S : 1;
      const c = peakColumns(p, f0, f1, w);
      for (let i = 0; i < w && f0 < 0; i++) if (f0 + ((f1 - f0) * (i + 1)) / w <= 0) c[i] = 0; // before what it covers
      return c;
    };
    const cols = peaks ? over(peaks, lastPeaks.current) : new Float32Array(w);
    const mid = h / 2;
    const css = getComputedStyle(c);
    const L = end - start;
    const fi = Math.min(s.fadeIn ?? 0, L);
    const fo = Math.min(s.fadeOut ?? 0, L);
    // The fades are drawn INTO the waveform (what you will hear), not as a separate curve. They sit on the
    // sound as it PLAYS (after a reverse, as the bake applies them): `o` is time from the first thing heard.
    const env = (t: number) => {
      const o = rev ? end - t : t - start;
      let k = 1;
      if (fi > 0 && o < fi) k = Math.min(k, o / fi);
      if (fo > 0 && L - o < fo) k = Math.min(k, (L - o) / fo);
      return Math.max(0, k);
    };
    const cin = css.getPropertyValue("--samp-in").trim() || "#cfd6e4";
    const cout = css.getPropertyValue("--samp-out").trim() || "#3a4150";
    // At its GAIN too, so the knob shows on the picture.
    const gainK = Math.min(2, Math.max(0, state.gain));
    if (stacked) {
      // Per column: which track time it shows (mirrored when reversed), and how loud it plays there.
      const scale = new Float32Array(w);
      const idx = new Int32Array(w);
      for (let i = 0; i < w; i++) {
        const u = i / w;
        const t = rev ? win.b - u * W : win.a + u * W;
        idx[i] = Math.max(0, Math.min(w - 1, Math.round(((t - win.a) / W) * w)));
        scale[i] = t >= start && t <= end ? env(t) * gainK : 1;
      }
      const all: StemLayer[] = STACK_ORDER.map((n, k) => {
        const c = over(stacked[k], lastStacked.current);
        const amp = new Float32Array(w);
        for (let i = 0; i < w; i++) amp[i] = c[idx[i]];
        const st = STEMS.find((x) => x.name === n)!;
        // Lit when this pad plays it: an empty set is the whole mix, so every layer.
        return { amp, color: st.color, alpha: !stemMaskNow || stemMaskNow & st.bit ? 1 : 0.16 };
      });
      // ★ THE STEMS THIS PAD PLAYS SIT ON THE CENTRE LINE (operator, 2026-12-15, of VOICE picked: "looks
      // weird"). In the fixed drums-bass-vocals-other order a picked vocal was a thin shell around faint
      // drums and bass. Lit layers stack first, so what you will hear is a solid waveform about the centre
      // and the rest is a faint fringe outside it. The outline (all four together) does not change.
      const layers = litFirst(all);
      paintStemStack(g, layers, w, mid, mid - 2, scale);
      // Outside the sample, faded back, as the single waveform is: the slice must read at a glance.
      g.save();
      g.globalCompositeOperation = "destination-out";
      g.globalAlpha = 0.6;
      g.fillRect(0, 0, Math.floor(lo * w), h);
      g.fillRect(Math.ceil(hi * w), 0, w - Math.ceil(hi * w), h);
      g.restore();
    }
    if (!stacked)
    for (let i = 0; i < w; i++) {
      const u = i / w;
      const t = rev ? win.b - u * W : win.a + u * W; // the track time drawn in this column
      const col = cols[Math.max(0, Math.min(w - 1, Math.round(((t - win.a) / W) * w)))] ?? 0;
      const inside = t >= start && t <= end;
      const a = Math.min(1, col * (inside ? gainK : 1)) * (mid - 2);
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
    // The fade ramps themselves: a thin line from silence up to full, at the top edge, in playing order.
    const pps = w / W;
    const x0 = lo * w;
    const x1 = hi * w;
    g.strokeStyle = css.getPropertyValue("--samp-edge").trim() || "#b07cff";
    g.lineWidth = Math.max(1, devicePixelRatio);
    g.beginPath();
    g.moveTo(x0, h - 1);
    g.lineTo(x0 + fi * pps, 1);
    g.lineTo(x1 - fo * pps, 1);
    g.lineTo(x1, h - 1);
    if (fi > 0 || fo > 0) g.stroke();
  }, [px, peaks, stacked?.[0], stacked?.[1], stacked?.[2], stacked?.[3], stemMaskNow, win.a, win.b, start, end, s.fadeIn, s.fadeOut, s.rev, state.gain]); // eslint-disable-line react-hooks/exhaustive-deps

  const tAt = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    const u = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    return rev ? win.b - u * W : win.a + u * W;
  };
  const MIN = 0.01;
  const down = (edge: "start" | "end") => (e: React.PointerEvent) => {
    if (locked) return;
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ edge, t: edge === "start" ? s.start : s.end });
  };
  // ★ THE SAMPLE MOVES WHOLE, grabbed in the middle (operator, 2026-12-11: "let the sample area be dragged
  // from the middle too"): the same length, another place in the track.
  const grab = (e: React.PointerEvent) => {
    if (locked) return;
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ edge: "move", t: 0, from: tAt(e.clientX) });
  };
  const move = (e: React.PointerEvent) => {
    if (!drag) return;
    const t = tAt(e.clientX);
    const top = clipLen ?? Infinity; // a clip ends where it ends
    if (drag.edge === "move") return setDrag({ ...drag, t: Math.min(top - s.end, Math.max(-s.start, t - (drag.from ?? t))) });
    setDrag({ edge: drag.edge, t: drag.edge === "start" ? Math.min(t, s.end - MIN) : Math.min(top, Math.max(t, s.start + MIN)) });
  };
  const up = () => {
    if (!drag) return;
    setDrag(null);
    if (drag.edge === "move") {
      if (Math.abs(drag.t) > 1e-4) onChange({ source: { ...s, start: s.start + drag.t, end: s.end + drag.t } });
      return;
    }
    const next = { ...s, [drag.edge]: Math.max(0, drag.t) };
    if (next.end - next.start <= 30) onChange({ source: next });
  };
  const st = Math.trunc(state.pitch);
  const cents = Math.round((state.pitch - st) * 100);
  const db = state.gain > 0 ? 20 * Math.log10(state.gain) : -60;
  const shape = (v: Partial<Pick<SourceRef, "rev" | "fadeIn" | "fadeOut">>, gesture?: string) => onChange({ source: { ...s, ...v } }, gesture);

  return (
    <div className="samp" onPointerDown={(e) => e.stopPropagation()} data-sample-editor>
      <div className="samp-bar">
        {onBack && (
          <button className="samp-back" onClick={onBack} aria-label="Back" title="Back">
            ‹
          </button>
        )}
        <SampleName name={state.name} locked={locked} onRename={(name) => onChange({ name })} />
        <span className="samp-hint" />
        {/* Where it sounds, in the name row (operator, 2026-12-15: the chain selector "cuts out terribly maybe
            move to header lots of space"); its choices still open in the chip line below. */}
        {state.route !== undefined && (
          <button className="samp-chip samp-chip-route" disabled={locked} title={`Where it sounds${s.fx && state.route !== "master" ? " (its deck's effects are already printed in: a deck's add on top)" : ""}`} aria-expanded={open === "route"} onClick={() => setOpen((o) => (o === "route" ? null : "route"))}>
            <span className="samp-chip-text">→ {state.route === "master" ? "Master" : routeChain ? `${routeDeck} · ${routeChain}` : `Deck ${routeDeck ?? ""}`}</span>
            <span className="samp-more">▾</span>
          </button>
        )}
        {onPlay && (
          <button className="samp-play" title="Play it" aria-label="Play it" onClick={onPlay}>
            ▶
          </button>
        )}
        {onKeep && (
          <button className="samp-keep" title="Keep it: copy it into your own pads" aria-label="Keep it" onClick={onKeep}>
            ＋
          </button>
        )}
        {onMove && (
          <button className="samp-move" title="Move it: then tap the pad it goes to" aria-label="Move it" onClick={onMove}>
            ⇄
          </button>
        )}
        {onRestore && (
          <button className="samp-restore" title="Put this pad back as it was before this session" aria-label="Restore this pad" onClick={onRestore}>
            ⟲
          </button>
        )}
        {onClear && (
          <button className="samp-clear" onClick={onClear} aria-label="Clear this pad" title="Clear this pad">
            ✕
          </button>
        )}
        {onClose && (
          <button className="samp-close" onClick={onClose} aria-label="Close the sample editor">
            ✕
          </button>
        )}
        {open === "route" && state.route !== undefined && (
          <div className="samp-drop" role="menu" aria-label="Where it sounds" data-ctl="route">
          {(["A", "B"] as const).map((d) => (
            <div key={d} className="samp-drop-group">
              <button role="menuitemradio" aria-checked={routeDeck === d && !routeChain} className={routeDeck === d && !routeChain ? "active" : ""} disabled={locked} title={`Through deck ${d}'s channel: its effects, EQ and fader`} onClick={() => pickRoute(d)}>
                Deck {d}
              </button>
              {chainsUnder(d).map((n) => {
                const gone = !(chains?.[d] ?? []).some((c) => c.name === n);
                const on = routeDeck === d && routeChain === n;
                return (
                  <button
                    key={n}
                    role="menuitemradio"
                    aria-checked={on}
                    className={`samp-drop-chain ${on ? "active" : ""} ${gone ? "gone" : ""}`}
                    disabled={locked}
                    title={gone ? `${n}: deck ${d} has no chain by this name now, so it plays through the channel` : `Into ${n}, then deck ${d}'s master chain and fader`}
                    onClick={() => pickRoute(`${d}:${n}`)}
                  >
                    {n}
                  </button>
                );
              })}
            </div>
          ))}
          <div className="samp-drop-group">
            <button role="menuitemradio" aria-checked={state.route === "master"} className={state.route === "master" ? "active" : ""} disabled={locked} title="Straight to the room, past both decks (the master limiter still on it)" onClick={() => pickRoute("master")}>
              Master
            </button>
          </div>
        </div>
        )}
      </div>
      {/* ★ WHERE IT SOUNDS, A DROPDOWN FROM ITS CHIP (operator, 2026-12-16: "the deck/chain selector is a bit
          disorienting, needs work so it lives on the top strip somehow"). It hangs from the chip it was opened
          by, over the waveform, so nothing below moves; each deck with its chains under it, then Master. */}
      {open === "route" && state.route !== undefined && (
        <div className="samp-drop-shade" onPointerDown={() => setOpen(null)} />
      )}
      <div className="samp-wave" ref={box} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}>
        <canvas ref={canvas} />
        {!peaks && !stacked && <span className="samp-wait">…</span>}
        <i className="samp-shade" style={{ left: 0, width: `${lo * 100}%` }} />
        <i className="samp-shade" style={{ left: `${hi * 100}%`, right: 0 }} />
        <i className={`samp-body ${drag?.edge === "move" ? "held" : ""}`} style={{ left: `${lo * 100}%`, width: `${(hi - lo) * 100}%` }} title="Drag to move the sample along the track" onPointerDown={grab} data-edge="move" />
        <button className="samp-edge start" style={{ left: xOf(start) }} title={`START${rev ? " (reversed: heard last)" : ""} — drag (out to take more of the track)`} onPointerDown={down("start")} data-edge="start" />
        <button className="samp-edge end" style={{ left: xOf(end) }} title={`END${rev ? " (reversed: heard first)" : ""} — drag`} onPointerDown={down("end")} data-edge="end" />
      </div>
      <div className="samp-ctl">
        <Cell label="Pitch" value={st} min={-24} max={24} step={1} pivot={0} fmt={(v) => `${v > 0 ? "+" : ""}${v} st`} locked={locked} onChange={(v, g) => onChange({ pitch: v + cents / 100 }, g)} id="st" />
        <Cell label="Fine" value={cents} min={-50} max={50} step={1} pivot={0} fmt={(v) => `${v > 0 ? "+" : ""}${v} ct`} locked={locked} onChange={(v, g) => onChange({ pitch: st + v / 100 }, g)} id="ct" />
        <Cell label="Gain" value={Math.round(db * 2) / 2} min={-36} max={12} step={0.5} pivot={0} fmt={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`} locked={locked} onChange={(v, g) => onChange({ gain: 10 ** (v / 20) }, g)} id="db" />
        <Cell label="Fade in" value={Math.round((s.fadeIn ?? 0) * 1000)} min={0} max={Math.max(1, Math.min(2000, Math.round(len * 1000)))} step={1} fmt={(v) => `${v} ms`} locked={locked} onChange={(v, g) => shape({ fadeIn: v / 1000 }, g)} id="fi" />
        <Cell label="Fade out" value={Math.round((s.fadeOut ?? 0) * 1000)} min={0} max={Math.max(1, Math.min(4000, Math.round(len * 1000)))} step={1} fmt={(v) => `${v} ms`} locked={locked} onChange={(v, g) => shape({ fadeOut: v / 1000 }, g)} id="fo" />
      </div>
      {/* ★ MORE SAMPLE, LESS GRID (operator, 2026-12-15: "get rid of this grid its not very attractive, more
          sample less grid"; the one-line layout chosen). Every choice is one CHIP showing only what is set:
          where the sound comes from, the stems it plays (dots, one tap each), how a press plays it, and where
          it sounds. A chip tapped opens its choices in this same line; a pick (or ‹) puts the line back. The
          source row stays mounted while closed, so a recording keeps running and its chip shows the time. */}
      {source && (
        <div className="samp-line samp-open" data-ctl="source" hidden={open !== "source"}>
          <button className="samp-shut" aria-label="Back" title="Back" onClick={() => setOpen(null)}>
            ‹
          </button>
          {source(setRecLabel)}
        </div>
      )}
      {open === "mode" && state.mode !== undefined && (
        <div className="samp-line samp-open" data-ctl="mode">
          <button className="samp-shut" aria-label="Back" title="Back" onClick={() => setOpen(null)}>
            ‹
          </button>
          <span className="smp-modes" role="group" aria-label="How a press plays it">
            {MODES.map((x) => (
              <button key={x.m} className={state.mode === x.m ? "active" : ""} disabled={locked} title={x.label} onClick={() => { setOpen(null); if (state.mode !== x.m) onChange({ mode: x.m }); }}>
                {x.word}
              </button>
            ))}
          </span>
        </div>
      )}
      {(open === null || open === "route") && (
        <div className="samp-line samp-chips" data-ctl="chips">
          {/* ★ THREE SECTIONS, EVENLY SPACED (operator, 2026-12-16: the shot selector "next to input selector",
              the stems "next to rev/sync, spaced equally in sections"): where it comes from and how a press
              plays it | which stems | Rev, Sync. */}
          <span className="samp-chipset">
          {source && (
            <button className={`samp-chip ${recLabel ? "rec-live" : ""}`} disabled={locked && !recLabel} title="Where the sound comes from: this deck, the mic, the room, a file" onClick={() => setOpen("source")}>
              {recLabel ?? (clipLen !== undefined ? "Clip" : "Deck")}
              <span className="samp-more">▾</span>
            </button>
          )}
          {state.mode !== undefined && (
            <button className="samp-chip" disabled={locked} title="How a press plays it" onClick={() => setOpen("mode")}>
              {MODES.find((x) => x.m === state.mode)?.word ?? "One-shot"}
              <span className="samp-more">▾</span>
            </button>
          )}
          </span>
          {stems && (
            <span className="samp-dots">
              <StemPicker mask={stems.mask} onCommit={commitStems} />
            </span>
          )}
          {/* Reverse and tempo: two quiet toggles at the line's end, lit when on (operator, 2026-12-15:
              "its cluttered"; one row fewer, no boxes). */}
          <span className="samp-flags">
            <button className={`samp-flag ${s.rev ? "on" : ""}`} aria-pressed={!!s.rev} disabled={locked} onClick={() => shape({ rev: !s.rev })} title="Reverse: play it backwards" data-ctl="rev">
              Rev
            </button>
            {state.free !== undefined && clipLen === undefined /* a clip has no tempo to follow */ && (
              <button className={`samp-flag ${!state.free ? "on" : ""}`} aria-pressed={!state.free} disabled={locked} onClick={() => onChange({ free: !state.free })} title={state.free ? "Free: at its own speed (tap to follow the song's tempo)" : "Sync: stretched to the song's tempo (tap to play at its own speed)"} data-ctl="sync">
                Sync
              </button>
            )}
          </span>
        </div>
      )}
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
