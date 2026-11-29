import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useEmit } from "../App/spine";
import type { Deck } from "@htl/audio";
import { EQ_MIN_DB, EQ_MAX_DB, EQ_OUT_DB, EQ_HP, EQ_LP, EQ_Q_MIN, EQ_Q_MAX, EQ_SHAPE_TYPES, EQ_SHAPE_LABELS, EQ_SHAPE_DEFAULT, qToFrac } from "@htl/audio";
import { drawReadout, READOUT_H } from "./Readout";
import { clamp } from "../util/math";
import { fmtHz, fmtDb } from "../util/format";

// A pro parametric EQ surface — a simplified FabFilter Pro-Q built on the deck's real
// biquad chain. Up to five nodes you drag in 2D over a live spectrum:
//   HP-cut · LOW shelf · MID bell · HIGH shelf · LP-cut
// Shelves/bell: drag X = frequency, Y = gain (MID wheel/drag-Y peers = bell width).
// Cut nodes: drag X = cutoff, Y = resonance (Q), wheel = Q. The curve is read straight
// off the filters (getFrequencyResponse), so it IS the filter. Extras: the OTHER
// deck's post spectrum overlaid faintly (clash view), always-on peak-hold, harmonic
// guides from the detected key, a cursor freq/dB readout, and a BYPASS / RESET / COPY
// toolbar UNDER the curve.
//
// Rendering is imperative (canvas + rAF, like the waveform) so dragging and the
// animating spectrum never churn React.
//
// The top strip is the SHARED Readout (Delay/Reverb/Sat/Crush/Gate/Mod all wear it): LEFT = what
// the device is (the selected band and its shape), MIDDLE = what you're touching, RIGHT = its
// secondary info (output trim / bypass). It replaces the old floating cursor tooltip, which was
// the same two numbers in a per-device pill that hovered over the spectrum — one law for FX status
// text, in the same place on every panel, instead of one more thing to hunt for.
// The graph is drawn BELOW it (the canvas is translated by READOUT_H and every y measured against
// the remaining height), so pointer maths and the absolutely-positioned handles subtract it back.

const F_MIN = 20;
const F_MAX = 20000;
const F_SPAN = Math.log10(F_MAX / F_MIN);
// Symmetric window so 0 dB sits dead centre (flat curve = line through the middle).
const DB_TOP = 12;
const DB_BOT = -12;
const Q_TOP_PAD = 0.14; // fraction of height reserved above centre for max resonance
const GRID_HZ = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

type Vert = "gain" | "q";
interface NodeDef {
  key: "hp" | "low" | "mid" | "high" | "lp";
  label: string;
  color: string;
  vert: Vert;
  fMin: number;
  fMax: number;
  fDefault: number;
  getFreq: (d: Deck) => number;
  setFreq: (d: Deck, hz: number) => void;
  getGain: (d: Deck) => number;
  setGain: (d: Deck, db: number) => void;
  getQ: (d: Deck) => number;
  setQ: (d: Deck, q: number) => void;
  // SHAPE (LOW/MID/HIGH only): the band's filter character (bell / lo-shelf / hi-shelf).
  // Q is live only in bell mode, so the Q cell greys out otherwise.
  getShape?: (d: Deck) => number;
  setShape?: (d: Deck, i: number) => void;
  sDefault?: number;
  // room-sync param ids
  fParam: "eqLowFreq" | "eqMidFreq" | "eqHighFreq" | "eqHpFreq" | "eqLpFreq";
  gParam?: "eqLow" | "eqMid" | "eqHigh";
  qParam?: "eqMidQ" | "eqLowQ" | "eqHighQ" | "eqHpQ" | "eqLpQ";
  sParam?: "eqLowShape" | "eqMidShape" | "eqHighShape";
}

const NODES: NodeDef[] = [
  { key: "hp", label: "HP", color: "#9aa7ff", vert: "q", fMin: EQ_HP.min, fMax: EQ_HP.max, fDefault: EQ_HP.freq, getFreq: (d) => d.eqHpFreq, setFreq: (d, v) => d.setEqHpFreq(v), getGain: () => 0, setGain: () => {}, getQ: (d) => d.eqHpQ, setQ: (d, v) => d.setEqHpQ(v), fParam: "eqHpFreq", qParam: "eqHpQ" },
  { key: "low", label: "LOW", color: "#ff6b9d", vert: "gain", fMin: 40, fMax: 500, fDefault: 200, getFreq: (d) => d.eqLowFreq, setFreq: (d, v) => d.setEqLowFreq(v), getGain: (d) => d.eqLow, setGain: (d, v) => d.setEqLow(v), getQ: (d) => d.eqLowQ, setQ: (d, v) => d.setEqLowQ(v), getShape: (d) => d.eqLowShape, setShape: (d, v) => d.setEqLowShape(v), sDefault: EQ_SHAPE_DEFAULT.low, fParam: "eqLowFreq", gParam: "eqLow", qParam: "eqLowQ", sParam: "eqLowShape" },
  { key: "mid", label: "MID", color: "#ffd250", vert: "gain", fMin: 200, fMax: 6000, fDefault: 1000, getFreq: (d) => d.eqMidFreq, setFreq: (d, v) => d.setEqMidFreq(v), getGain: (d) => d.eqMid, setGain: (d, v) => d.setEqMid(v), getQ: (d) => d.eqMidQ, setQ: (d, v) => d.setEqMidQ(v), getShape: (d) => d.eqMidShape, setShape: (d, v) => d.setEqMidShape(v), sDefault: EQ_SHAPE_DEFAULT.mid, fParam: "eqMidFreq", gParam: "eqMid", qParam: "eqMidQ", sParam: "eqMidShape" },
  { key: "high", label: "HI", color: "#36c2ff", vert: "gain", fMin: 1500, fMax: 16000, fDefault: 3200, getFreq: (d) => d.eqHighFreq, setFreq: (d, v) => d.setEqHighFreq(v), getGain: (d) => d.eqHigh, setGain: (d, v) => d.setEqHigh(v), getQ: (d) => d.eqHighQ, setQ: (d, v) => d.setEqHighQ(v), getShape: (d) => d.eqHighShape, setShape: (d, v) => d.setEqHighShape(v), sDefault: EQ_SHAPE_DEFAULT.high, fParam: "eqHighFreq", gParam: "eqHigh", qParam: "eqHighQ", sParam: "eqHighShape" },
  { key: "lp", label: "LP", color: "#7dffd6", vert: "q", fMin: EQ_LP.min, fMax: EQ_LP.max, fDefault: EQ_LP.freq, getFreq: (d) => d.eqLpFreq, setFreq: (d, v) => d.setEqLpFreq(v), getGain: () => 0, setGain: () => {}, getQ: (d) => d.eqLpQ, setQ: (d, v) => d.setEqLpQ(v), fParam: "eqLpFreq", qParam: "eqLpQ" },
];

const fmtQ = (q: number) => q.toFixed(1);
// ★ THE CONTROLS ARE IN THE NODES (operator, 2026-11-29: "i want these buttons to go away, and somehow
// build the controls into the eq nodes"). The band-edit row under the curve (SHAPE · FREQ · GAIN · Q)
// is gone; everything it did is on the node itself:
//   drag             frequency (x) and gain (y), down to the full cut (EQ_MIN_DB) in the graph's
//                    compressed KILL STRIP at the bottom
//   SHIFT + drag     fine: a fifth of the movement
//   tap the selected node   next SHAPE (bell → lo-shelf → hi-shelf → notch); the node's own glyph
//                    says which it is (operator, 2026-11-29: "the inside of the node shows a glyph to
//                    represent the type")
//   width handles    the selected bell / notch shows two small handles ON THE CURVE at its band
//                    edges; drag one out to widen, in to narrow — the width you see is the width you
//                    set, no floating menu ("a clever way to handle q without needing the floaty menu")
//   wheel on a node  width too, no modifier needed
//   keys             a focused node: ←/→ a semitone, ↑/↓ 0.5 dB, [ / ] width; SHIFT = finer
//   double-click / right-click   reset the band
// The node's glyph: the band's response in miniature (16×16, stroked).
const GLYPH: Record<string, string> = {
  peaking: "M2 11 C5 11 6 4 8 4 C10 4 11 11 14 11",
  lowshelf: "M2 5 H5 C7 5 8 11 10 11 H14",
  highshelf: "M2 11 H6 C8 11 9 5 11 5 H14",
  notch: "M2 5 C5 5 7 13 8 13 C9 13 11 5 14 5",
  hp: "M2 13 C4 13 5 5 8 5 H14",
  lp: "M2 5 H8 C11 5 12 13 14 13",
};
// Q ↔ bandwidth in octaves (the RBJ cookbook relation the biquads use): the width handles sit at the
// band's edges, f·2^(±BW/2), and dragging one sets BW, hence Q.
const bwOfQ = (q: number) => (2 / Math.LN2) * Math.asinh(1 / (2 * q));
const qOfBw = (bw: number) => 1 / (2 * Math.sinh((Math.LN2 / 2) * bw));
const xFromFreq = (hz: number, w: number) => (Math.log10(hz / F_MIN) / F_SPAN) * w;
const freqFromX = (x: number, w: number) => F_MIN * Math.pow(10, (x / w) * F_SPAN);
// ★ THE KILL STRIP (operator, 2026-11-29: "at extreme low dbs the notch stops at the edge of the menu
// but the db can continue to drop changing the curve"). The graph showed ±12 dB, but a band goes down
// to EQ_MIN_DB (-40): past -12 the node pinned to the floor while the drag went on cutting, and the
// curve fell out of the box. The bottom KILL_FRAC of the height is now a compressed strip for
// -12 … -40 dB, so the node keeps following its value all the way down and the curve's full depth is
// drawn. Above it the scale is unchanged (linear ±12 dB).
// The strip ENDS where a node can still sit whole (EQ_MIN_DB at h − killPad, the node's inset): a
// node at the full cut is exactly at its value, not stopped short of it. Only the curve goes below
// that (a notch's centre, a cut's skirt): that last band of pixels is "deeper than -40".
const KILL_FRAC = 0.2;
let killPad = 17; // = the node inset (dot radius + ring + air); set on resize
const yFromDb = (db: number, h: number) => {
  const hk = h * (1 - KILL_FRAC);
  if (db >= DB_BOT) return ((DB_TOP - db) / (DB_TOP - DB_BOT)) * hk;
  const end = Math.max(hk + 1, h - killPad);
  if (db >= EQ_MIN_DB) return hk + ((DB_BOT - db) / (DB_BOT - EQ_MIN_DB)) * (end - hk);
  return Math.min(h, end + (EQ_MIN_DB - db) * 0.5); // deeper than the full cut: the curve only
};
const dbFromY = (y: number, h: number) => {
  const hk = h * (1 - KILL_FRAC);
  if (y <= hk) return DB_TOP - (y / hk) * (DB_TOP - DB_BOT);
  const end = Math.max(hk + 1, h - killPad);
  return DB_BOT - (Math.min(1, (y - hk) / (end - hk)) * (DB_BOT - EQ_MIN_DB));
};
// ★ THE CUT NODES HANG ON THE CURVE, and resonance is the whole height above it.
//
// They used to sit at h/2 on an abstract Q axis — which is NOT where the curve is (0 dB draws at
// 12/24 of the height, not the middle), so the HP/LP handles floated below the line they belong
// to. Worse, their resting resonance IS their minimum: flat. So dragging DOWN did nothing at all —
// half the vertical axis was dead, and the first instinct on grabbing a handle is to pull it
// somewhere. It read as "this one only goes sideways".
//
// Resonance is genuinely UNIPOLAR — there is no "less than flat" — so the honest design is not to
// invent a downward meaning. It's to stop the handle pretending to be a 2D one. A cut node now
// rides a visible RESONANCE RAIL: a track from the flat line up to full resonance, drawn whenever
// you're near it. The handle sits at the bottom of its own rail, which is exactly what "flat"
// means, and the rail says plainly which way there is to go. (It also hangs on the OUTPUT baseline
// rather than a hardcoded h/2, so it stays on the curve when the trim moves it.)
const qNorm = (q: number) => qToFrac(q, EQ_Q_MIN, EQ_Q_MAX);
const yFromQ = (q: number, h: number, baseY: number) => baseY - clamp(qNorm(q), 0, 1) * (baseY - h * Q_TOP_PAD);
const qFromY = (y: number, h: number, baseY: number) => {
  const n = clamp((baseY - y) / Math.max(1, baseY - h * Q_TOP_PAD), 0, 1);
  return EQ_Q_MIN * Math.pow(EQ_Q_MAX / EQ_Q_MIN, n);
};

interface EqCurveProps {
  deck: Deck;
  id: "A" | "B";
  accent: string;
  otherDeck: Deck;
  otherAccent: string;
  /** Watch-only (a listener in someone's session): the curve is shown, nothing on it moves. */
  locked?: boolean;
}

/** Does this band's width (Q) do anything right now? A cut always (it is its resonance); a bell or a
 *  notch yes; a shelf no. */
function isNotch(n: NodeDef, d: Deck): boolean {
  return !!n.getShape && EQ_SHAPE_TYPES[clamp(Math.round(n.getShape(d)), 0, EQ_SHAPE_TYPES.length - 1)] === "notch";
}

function qLive(n: NodeDef, d: Deck): boolean {
  if (!n.qParam) return false;
  if (!n.getShape) return true;
  const t = EQ_SHAPE_TYPES[clamp(Math.round(n.getShape(d)), 0, EQ_SHAPE_TYPES.length - 1)];
  return t === "peaking" || t === "notch";
}

export function EqCurve({ deck, id, accent, otherDeck, otherAccent, locked = false }: EqCurveProps) {
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const emit = useEmit();
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readingLast = useRef(false); // is the readout's middle showing (the KNOBS tag hides)
  const outRef = useRef<HTMLDivElement>(null); // the draggable output baseline (the graph's zero)
  const outLast = useRef<{ top: string; txt: string; trimmed: boolean | null }>({ top: "", txt: "", trimmed: null });
  const outPillRef = useRef<HTMLSpanElement>(null);
  const handleRefs = useRef<(HTMLButtonElement | null)[]>([]);
  // h = the element box; vh = the GRAPH's height (the readout strip owns the top READOUT_H px).
  // inset: how far a node's CENTRE must stay from the graph's edges for the whole dot (ring and glow
  // included) to show — the dot's radius from the CSS that sizes it, measured on resize.
  const size = useRef({ w: 0, h: 0, vh: 0, dpr: 1, inset: 14 });
  // What the pointer is over, for the readout's middle zone when nothing is being dragged.
  const hover = useRef<{ hz: number; db: number } | null>(null);
  const freqs = useRef<Float32Array>(new Float32Array(0));
  const magBuf = useRef<Float32Array>(new Float32Array(0));
  const specBuf = useRef<Uint8Array>(new Uint8Array(0));
  const otherSpec = useRef<Uint8Array>(new Uint8Array(0));
  const peakBuf = useRef<Uint8Array>(new Uint8Array(0));
  const dirty = useRef(true);
  const eqSig = useRef(0); // cheap signature of the EQ params → redraw when it changes (e.g. a MIDI knob while paused)
  // active gesture on a node: a drag (sweep).
  // vx/vy: the VIRTUAL pointer (client px) the node follows — it moves a fifth as far while SHIFT is
  // held, so a fine adjustment never jumps when SHIFT goes down or up. px/py: the real one, last seen.
  // moved / wasSel: a press that never moved, on a node that was ALREADY selected, is a tap — it
  // steps the shape. (A first tap only selects: a node you meant to grab never changes type.)
  const drag = useRef<{ i: number; vx: number; vy: number; px: number; py: number; x0: number; y0: number; moved: boolean; wasSel: boolean } | null>(null);
  // The selected bell / notch's two width handles (left, right edge), placed in the draw loop.
  const widthRefs = useRef<(HTMLButtonElement | null)[]>([null, null]);
  const widthDrag = useRef<{ side: 0 | 1; vx: number; px: number } | null>(null);
  const outDrag = useRef(false); // dragging the output baseline
  const [sel, setSel] = useState(2); // the band whose tag is shown (default MID)
  // The rAF draw loop is created once (deps: deck/accent), so it would close over the FIRST `sel`
  // forever — the resonance rail drew for whatever band happened to be selected at mount. Mirror it
  // in a ref: the loop is imperative, so it must read live values, not render-time snapshots.
  const selRef = useRef(sel);
  selRef.current = sel;
  const [, bump] = useState(0);

  // The canvas repaints itself in its own rAF loop, but the numeric cells are REACT — so a drag
  // that only marked the canvas dirty left FREQ/GAIN/Q frozen until pointer-up, and the numbers
  // visibly lagged the node you were holding. Re-render them live, but COALESCE to one render per
  // frame: a pointermove can fire several times per frame and each would otherwise be its own
  // React pass.
  const bumpPending = useRef(0);
  const bumpNow = () => {
    if (bumpPending.current) return;
    bumpPending.current = requestAnimationFrame(() => {
      bumpPending.current = 0;
      bump((x) => x + 1);
    });
  };
  useEffect(() => () => { if (bumpPending.current) cancelAnimationFrame(bumpPending.current); }, []);

  // (Re)size canvas + per-pixel buffers to the element box.
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(wrap.clientWidth));
      const h = Math.max(1, Math.round(wrap.clientHeight));
      const dot = parseFloat(getComputedStyle(wrap).getPropertyValue("--eq-dot")) || 22;
      size.current = { w, h, vh: Math.max(1, h - READOUT_H), dpr, inset: dot / 2 + 6 }; // the dot, its 2 px ring, and air
      killPad = dot / 2 + 6;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      const f = new Float32Array(w);
      for (let i = 0; i < w; i++) f[i] = freqFromX(i, w);
      freqs.current = f;
      magBuf.current = new Float32Array(w);
      specBuf.current = new Uint8Array(deck.spectrumBins);
      otherSpec.current = new Uint8Array(otherDeck.spectrumBins);
      peakBuf.current = new Uint8Array(deck.spectrumBins);
      dirty.current = true;
      bump((n) => n + 1);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [deck, otherDeck]);

  // SHIFT + wheel over the curve reshapes the nearest band's Q (bell width / cut
  // resonance) live. Plain wheel is left alone so it still scrolls. Native
  // non-passive listener so preventDefault works under the gesture. Note: many
  // platforms turn a Shift-held vertical wheel into horizontal, so read deltaX too.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => {
      if (lockedRef.current) return;
      // Over a node (or the selected node's tag) the wheel IS that node's width. Elsewhere on the
      // curve plain wheel still scrolls the page, and SHIFT+wheel reaches the nearest band.
      const t = e.target as HTMLElement | null;
      const onNode = t?.closest<HTMLElement>("[data-eq-node]");
      const onTag = !!t?.closest(".eq-width");
      if (!onNode && !onTag && !e.shiftKey) return;
      const { w } = size.current;
      if (w === 0) return;
      const delta = e.deltaY || e.deltaX;
      if (!delta) return;
      let best: NodeDef | null = null;
      if (onNode) best = NODES[Number(onNode.dataset.eqNode)] ?? null;
      else if (onTag) best = NODES[selRef.current] ?? null;
      else {
        const rect = wrap.getBoundingClientRect();
        const hz = freqFromX(clamp(e.clientX - rect.left, 0, w), w);
        let bestD = Infinity;
        for (const n of NODES) {
          if (!n.qParam) continue;
          const d = Math.abs(Math.log(n.getFreq(deck)) - Math.log(hz));
          if (d < bestD) {
            bestD = d;
            best = n;
          }
        }
      }
      if (!best || !best.qParam || !qLive(best, deck)) return;
      e.preventDefault();
      const q = clamp(best.getQ(deck) * (delta < 0 ? 1.12 : 0.89), EQ_Q_MIN, EQ_Q_MAX);
      best.setQ(deck, q);
      emit({ kind: "control", deck: id, param: best.qParam, value: q });
      dirty.current = true;
      bumpNow();
    };
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => wrap.removeEventListener("wheel", onWheel);
  }, [deck, id, emit]);

  // Imperative draw loop.
  useEffect(() => {
    let raf = 0;
    const eqSigOf = () =>
      deck.eqLow + deck.eqMid * 7 + deck.eqHigh * 13 + deck.eqLowFreq + deck.eqMidFreq * 3 + deck.eqHighFreq * 5 + deck.eqMidQ * 17 + deck.eqLowQ * 19 + deck.eqHighQ * 29 + deck.eqHpQ * 31 + deck.eqLpQ * 37 + deck.eqLowShape * 41 + deck.eqMidShape * 43 + deck.eqHighShape * 47 + deck.eqHpFreq + deck.eqLpFreq + deck.eqOut * 23 + (deck.eqBypassed ? 1e6 : 0);
    // ★ THE CURVE ONLY CHANGES WHEN THE EQ DOES. While either deck plays this panel redraws every
    // frame for the live spectrum, and it used to re-ask the filter chain for its whole frequency
    // response (getFrequencyResponse per pixel column, every filter) on each of those frames: the
    // largest single main-thread cost in a headless profile of one playing deck, for a curve that
    // had not moved. Cached against the params signature and the buffer it filled (the buffer is
    // re-made on resize). The node dots' DOM writes are skipped the same way.
    let magSig = NaN;
    let magFor: Float32Array | null = null;
    let dotsKey = "";
    const tick = () => {
      // While paused the spectrum is static, so also redraw when the EQ params change
      // (a MIDI knob / sync-copy moves the curve with no pointer event or playback).
      const sig = eqSigOf();
      if (deck.playing || otherDeck.playing || dirty.current || sig !== eqSig.current) {
        draw();
        dirty.current = false;
        eqSig.current = sig;
      }
      raf = requestAnimationFrame(tick);
    };
    const specToY = (v: number, h: number) => h - v * h * 0.92;
    const drawSpectrum = (ctx: CanvasRenderingContext2D, buf: Uint8Array, color: string, w: number, h: number, fill: boolean, alpha: number) => {
      const bins = buf.length;
      const nyq = deck.sampleRate / 2;
      ctx.beginPath();
      if (fill) ctx.moveTo(0, h);
      for (let x = 0; x < w; x++) {
        const bin = clamp(Math.round((freqs.current[x] / nyq) * (bins - 1)), 0, bins - 1);
        const y = specToY(buf[bin] / 255, h);
        if (x === 0 && !fill) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      if (fill) {
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.globalAlpha = alpha;
        ctx.fill();
      } else {
        ctx.strokeStyle = color;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };
    const draw = () => {
      const canvas = canvasRef.current;
      // ★ `h` below IS the graph height (vh) — everything in this function draws inside the
      // translated frame, so the readout strip can never be drawn over.
      const { w, h: boxH, vh: h, dpr } = size.current;
      if (!canvas || w === 0) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, boxH);
      ctx.save();
      ctx.translate(0, READOUT_H);

      // grid
      ctx.lineWidth = 1;
      for (const hz of GRID_HZ) {
        const x = Math.round(xFromFreq(hz, w)) + 0.5;
        ctx.strokeStyle = "rgba(255,255,255,0.05)";
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      // the kill strip: shaded a touch darker, a dashed edge at -12 dB, and its depth marked
      {
        const yk = Math.round(yFromDb(DB_BOT, h)) + 0.5;
        ctx.fillStyle = "rgba(0,0,0,0.22)";
        ctx.fillRect(0, yk, w, h - yk);
        ctx.strokeStyle = "rgba(255,255,255,0.12)";
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(0, yk);
        ctx.lineTo(w, yk);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "rgba(255,255,255,0.28)";
        ctx.font = "600 9px Inter, system-ui, sans-serif";
        ctx.textBaseline = "bottom";
        // at the RIGHT edge: the low end is where shelves and cuts run along the strip
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(`−${Math.abs(EQ_MIN_DB)}`, w - 6, yFromDb(EQ_MIN_DB, h));
        ctx.textBaseline = "top";
        ctx.fillText(`−${Math.abs(DB_BOT)}`, w - 6, yk + 2);
        ctx.textAlign = "left";
      }
      for (const db of [9, 6, 3, 0, -3, -6, -9]) {
        const y = Math.round(yFromDb(db, h)) + 0.5;
        ctx.strokeStyle = db === 0 ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.05)";
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      // harmonic guides from the detected key (tonic + octaves)
      const key = deck.effectiveKey;
      if (key) {
        const base = 16.3516 * Math.pow(2, key.tonic / 12); // C0-relative tonic
        ctx.strokeStyle = `color-mix(in srgb, ${accent} 40%, transparent)`;
        for (let oct = 1; oct <= 9; oct++) {
          const f = base * Math.pow(2, oct);
          if (f < F_MIN || f > F_MAX) continue;
          const x = Math.round(xFromFreq(f, w)) + 0.5;
          ctx.setLineDash([2, 4]);
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      // clash view: the other deck's post spectrum, faint, in its accent
      otherDeck.spectrum(otherSpec.current, "post");
      drawSpectrum(ctx, otherSpec.current, otherAccent, w, h, false, 0.4);

      // this deck's post spectrum, filled
      deck.spectrum(specBuf.current, "post");
      drawSpectrum(ctx, specBuf.current, accent, w, h, true, 0.14);

      // peak-hold overlay (always on)
      const pk = peakBuf.current;
      for (let i = 0; i < pk.length; i++) pk[i] = Math.max(specBuf.current[i], pk[i] > 2 ? pk[i] - 2 : 0);
      drawSpectrum(ctx, pk, accent, w, h, false, 0.5);

      // The real combined EQ response curve, filled to the OUTPUT BASELINE — not to 0 dB.
      // `eqMagnitude` already draws the curve sitting on the output trim, so the trim IS where
      // zero is; filling to it means the shaded area reads as the EQ's SHAPING, independent of
      // how loud the whole curve was pushed. (Fill to a hard 0 dB and a flat curve trimmed +6
      // would show a solid block of "boost" that isn't shaping anything.)
      const sigNow = eqSigOf();
      if (sigNow !== magSig || magFor !== magBuf.current) {
        deck.eqMagnitude(freqs.current, magBuf.current);
        magSig = sigNow;
        magFor = magBuf.current;
      }
      const y0 = yFromDb(deck.eqOut, h);
      const curveY = (x: number) => clamp(yFromDb(magBuf.current[x], h), -6, h + 6);
      ctx.beginPath();
      for (let x = 0; x < w; x++) {
        const y = curveY(x);
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.lineTo(w - 1, y0);
      ctx.lineTo(0, y0);
      ctx.closePath();
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.12;
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      for (let x = 0; x < w; x++) {
        const y = curveY(x);
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.strokeStyle = deck.eqBypassed ? "rgba(255,255,255,0.25)" : accent;
      ctx.lineWidth = 2;
      ctx.shadowColor = accent;
      ctx.shadowBlur = deck.eqBypassed ? 0 : 6;
      ctx.stroke();
      ctx.shadowBlur = 0;

      // THE RESONANCE RAIL — the cut nodes' one honest axis, made visible. Only drawn for the cut
      // you're actually working (selected or being dragged), so it never clutters the curve.
      for (let i = 0; i < NODES.length; i++) {
        const n = NODES[i];
        if (n.vert !== "q") continue;
        const live = drag.current?.i === i || selRef.current === i;
        if (!live) continue;
        const rx = clamp(xFromFreq(n.getFreq(deck), w), size.current.inset, w - size.current.inset); // under its node
        const railTop = h * Q_TOP_PAD;
        const railBot = yFromDb(deck.eqOut, h);
        ctx.strokeStyle = n.color;
        ctx.globalAlpha = 0.28;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(rx) + 0.5, railTop);
        ctx.lineTo(Math.round(rx) + 0.5, railBot);
        ctx.stroke();
        ctx.setLineDash([]);
        // the rail's ceiling, so "how far up can this go" is answerable at a glance
        ctx.globalAlpha = 0.5;
        ctx.beginPath();
        ctx.moveTo(Math.round(rx) - 4.5, railTop + 0.5);
        ctx.lineTo(Math.round(rx) + 4.5, railTop + 0.5);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      ctx.restore();

      // The readout. LEFT: the selected band and what it IS (its shape) — the row of numeric
      // cells below belongs to that band, and this is what says so. MIDDLE: what you're touching
      // (hot while dragging a node or the baseline; the cursor's freq/level, dim, while merely
      // hovering). RIGHT: the trim, and BYPASS when the whole EQ is out of circuit.
      const n = NODES[clamp(selRef.current, 0, NODES.length - 1)];
      const shapeLabel = n.getShape ? EQ_SHAPE_LABELS[clamp(Math.round(n.getShape(deck)), 0, EQ_SHAPE_LABELS.length - 1)] : "CUT";
      const g = drag.current;
      let mid = "";
      let midHot = true;
      if (outDrag.current) {
        mid = `OUT ${fmtDb(deck.eqOut)} dB`;
      } else if (widthDrag.current) {
        mid = `${n.label}  ·  WIDTH  ·  Q ${fmtQ(n.getQ(deck))}  ·  ${bwOfQ(n.getQ(deck)).toFixed(2)} oct`;
      } else if (g) {
        const d = NODES[g.i];
        mid = `${d.label}  ·  ${fmtHz(d.getFreq(deck))} Hz  ·  ${d.vert === "gain" ? `${fmtDb(d.getGain(deck))} dB` : `Q ${d.getQ(deck).toFixed(1)}`}`;
      } else if (hover.current) {
        mid = `${fmtHz(hover.current.hz)} Hz  ·  ${fmtDb(hover.current.db)} dB`;
        midHot = false;
      }
      // The middle of the readout row is where the hardware KNOBS tag sits (glow.css); while the
      // readout has something to say there, the tag steps aside (operator, 2026-11-12: they
      // overlapped). Toggled only on a change, like the OUT badge below.
      const reading = mid !== "";
      if (reading !== readingLast.current) {
        readingLast.current = reading;
        wrapRef.current?.parentElement?.classList.toggle("reading", reading);
      }
      drawReadout(ctx, w, accent, {
        left: `${n.label}  ·  ${shapeLabel}`,
        mid,
        midHot,
        right: `${deck.eqBypassed ? "BYPASS  ·  " : ""}OUT ${fmtDb(deck.eqOut)} dB`,
      });

      // The output baseline rides with the trim (see y0 above) — it IS the graph's zero.
      // ★ WRITE ONLY WHAT CHANGED (operator, 2026-11-09: "super hard performance drops at full 4k").
      // This ran every frame and rewrote the badge's top, text and class whether or not anything
      // moved. A textContent write replaces the text node, so the badge repainted every frame, and
      // its paint invalidation was unbounded: a 4K trace showed #document (8.3 Mpx) re-rastered on
      // every frame because of it. Diffed against the last write, it is silent at rest.
      const outEl = outRef.current;
      if (outEl) {
        const o = deck.eqOut;
        const top = `${READOUT_H + clamp(y0, 0, h)}px`;
        const txt = `${o > 0 ? "+" : ""}${o.toFixed(1)}`;
        const trimmed = Math.abs(o) > 0.05;
        const last = outLast.current;
        if (top !== last.top) outEl.style.top = top;
        const pill = outPillRef.current;
        if (pill && txt !== last.txt) pill.textContent = txt;
        if (trimmed !== last.trimmed) outEl.classList.toggle("trimmed", trimmed);
        outLast.current = { top, txt, trimmed };
      }

      // reposition node dots to match the live filter (only when the filter or the box moved)
      const dk = `${sigNow}:${w}:${h}:${selRef.current}`;
      if (dk === dotsKey) return;
      dotsKey = dk;
      // ★ EVERY NODE STAYS WHOLE INSIDE THE GRAPH (operator, 2026-11-29: "fix clipping out of bounds
      // scale problems"). The inset was a fixed 11 px sideways and 6 px at the floor, smaller than the
      // dot itself (22 px, plus its ring and glow), so HP/LP parked at 20 Hz / 20 kHz, a band pulled to
      // the top, and a gain in the kill range were cut off by the graph's edge. The inset is now the
      // dot's own radius (read from the CSS that sizes it: 22 px on a desk, 15 on a phone) plus its ring.
      const r = size.current.inset;
      for (let i = 0; i < NODES.length; i++) {
        const el = handleRefs.current[i];
        if (!el) continue;
        const n = NODES[i];
        el.style.left = `${clamp(xFromFreq(n.getFreq(deck), w), r, w - r)}px`;
        // A gain node rides the OUTPUT BASELINE, not absolute 0 dB — the curve does (it's drawn
        // offset by the trim), and a node that didn't would float off the curve it's meant to be
        // sitting on the moment you moved the baseline. The cut nodes (HP/LP) are on the Q axis,
        // not the dB axis, so the trim doesn't move them.
        // A gain past the graph's floor (the kill range) pins to the bottom edge rather than leaving it.
        // A notch has no gain: its node sits on the line, where the cut is centred.
        const ny =
          n.vert === "gain"
            ? isNotch(n, deck)
              ? yFromDb(deck.eqOut, h)
              : yFromDb(n.getGain(deck) + deck.eqOut, h)
            : yFromQ(n.getQ(deck), h, yFromDb(deck.eqOut, h));
        el.style.top = `${READOUT_H + clamp(ny, r, h - r)}px`;
      }
      // The selected bell / notch's width handles: at its band edges, ON the curve.
      {
        const n = NODES[clamp(selRef.current, 0, NODES.length - 1)];
        const show = n.vert === "gain" && qLive(n, deck);
        const half = show ? bwOfQ(n.getQ(deck)) / 2 : 0;
        for (let side = 0; side < 2; side++) {
          const el = widthRefs.current[side];
          if (!el) continue;
          if (!show) {
            el.style.display = "none";
            continue;
          }
          const hz = n.getFreq(deck) * Math.pow(2, side === 0 ? -half : half);
          const x = xFromFreq(hz, w);
          const off = x < 4 || x > w - 4;
          el.style.display = off ? "none" : "";
          const ix = clamp(Math.round(x), 0, w - 1);
          const y = clamp(yFromDb(magBuf.current[ix] ?? 0, h), 11, h - 11); // the 18 px grip, whole
          el.style.left = `${x}px`;
          el.style.top = `${READOUT_H + y}px`;
          el.style.setProperty("--node", n.color);
        }
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [deck, otherDeck, accent, otherAccent]);

  useEffect(() => {
    dirty.current = true;
  }, [accent]);

  // --- node gestures ---
  const applyDrag = (n: NodeDef, clientX: number, clientY: number) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const { w, vh: h } = size.current;
    const y = clientY - rect.top - READOUT_H; // the graph starts below the readout strip
    const hz = clamp(freqFromX(clamp(clientX - rect.left, 0, w), w), n.fMin, n.fMax);
    n.setFreq(deck, hz);
    emit({ kind: "control", deck: id, param: n.fParam, value: n.getFreq(deck) });
    if (n.vert === "gain" && n.gParam && !isNotch(n, deck)) {
      // The node is drawn relative to the output baseline, so read its drag back relative to it
      // too — otherwise, with the trim off zero, the dot jumps out from under the cursor.
      // The kill strip is part of the scale, so the whole range is just "where the pointer is".
      const db = clamp(dbFromY(clamp(y, 0, h), h) - deck.eqOut, EQ_MIN_DB, EQ_MAX_DB);
      n.setGain(deck, db);
      emit({ kind: "control", deck: id, param: n.gParam, value: n.getGain(deck) });
    } else if (n.vert === "q" && n.qParam) {
      const q = clamp(qFromY(y, h, yFromDb(deck.eqOut, h)), EQ_Q_MIN, EQ_Q_MAX);
      n.setQ(deck, q);
      emit({ kind: "control", deck: id, param: n.qParam, value: q });
    }
    dirty.current = true;
    bumpNow(); // the cells track the node you're holding, not the mouse you released
  };

  // OUTPUT TRIM, as the graph's baseline. Drag the zero line and the whole curve rides with
  // it — which is what the trim literally does (Eq3.magnitude offsets the response by it). It
  // was a number cell in the band row, where it didn't belong: it isn't a property of a band.
  const applyOutDrag = (clientY: number) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const { vh: h } = size.current;
    const db = clamp(dbFromY(clientY - wrap.getBoundingClientRect().top - READOUT_H, h), -EQ_OUT_DB, EQ_OUT_DB);
    deck.setEqOut(db);
    emit({ kind: "control", deck: id, param: "eqOut", value: db });
    dirty.current = true;
    // No bump: nothing React-rendered reads eqOut. The badge text and the line's position are
    // both written imperatively in the rAF tick, so an OUT drag is already live.
  };
  const resetOut = () => {
    if (locked) return;
    deck.setEqOut(0);
    emit({ kind: "control", deck: id, param: "eqOut", value: 0 });
    dirty.current = true;
    bump((x) => x + 1);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (outDrag.current) {
      applyOutDrag(e.clientY);
      return;
    }
    // cursor readout (when not dragging a node) → the readout's MIDDLE zone
    const wrap = wrapRef.current;
    if (wrap && !drag.current) {
      const rect = wrap.getBoundingClientRect();
      const { w } = size.current;
      const x = e.clientX - rect.left;
      if (x >= 0 && x <= w) {
        const idx = clamp(Math.round(x), 0, w - 1);
        hover.current = { hz: freqFromX(x, w), db: magBuf.current[idx] ?? 0 };
        dirty.current = true; // a paused deck redraws nothing on its own
      }
    }
    const wd = widthDrag.current;
    if (wd) {
      applyWidth(wd, e.clientX, e.shiftKey);
      return;
    }
    const g = drag.current;
    if (!g) return;
    if (!g.moved && Math.hypot(e.clientX - g.x0, e.clientY - g.y0) < 4) return; // still a tap
    g.moved = true;
    const k = e.shiftKey ? 0.2 : 1; // SHIFT = fine
    g.vx += (e.clientX - g.px) * k;
    g.vy += (e.clientY - g.py) * k;
    g.px = e.clientX;
    g.py = e.clientY;
    applyDrag(NODES[g.i], g.vx, g.vy);
  };

  const startDrag = (i: number, e: React.PointerEvent) => {
    e.preventDefault();
    const wasSel = selRef.current === i;
    setSel(i);
    if (locked) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    drag.current = { i, vx: e.clientX, vy: e.clientY, px: e.clientX, py: e.clientY, x0: e.clientX, y0: e.clientY, moved: false, wasSel };
    setSel(i); // touching a node selects it: its tag (shape, width) moves to it
  };
  const endDrag = (e: React.PointerEvent) => {
    if (outDrag.current) {
      outDrag.current = false;
      bump((x) => x + 1);
    }
    if (widthDrag.current) {
      widthDrag.current = null;
      dirty.current = true;
      bump((x) => x + 1);
      return;
    }
    if (!drag.current) return;
    const g = drag.current;
    drag.current = null;
    // A tap on the node that was already selected: the next shape.
    if (!g.moved && g.wasSel) cycleShape(NODES[g.i]);
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    bump((x) => x + 1);
  };
  const hideReadout = () => {
    if (drag.current) return;
    hover.current = null;
    dirty.current = true;
  };

  const cycleShape = (n: NodeDef) => {
    if (locked || !n.getShape || !n.setShape || !n.sParam) return;
    n.setShape(deck, (Math.round(n.getShape(deck)) + 1) % EQ_SHAPE_TYPES.length);
    emit({ kind: "control", deck: id, param: n.sParam, value: n.getShape(deck) });
    dirty.current = true;
    bump((x) => x + 1);
  };
  // A width handle follows the pointer along the frequency axis: its distance from the band's centre
  // is half the bandwidth. SHIFT is fine, as on the nodes.
  const applyWidth = (wd: { side: 0 | 1; vx: number; px: number }, clientX: number, fine: boolean) => {
    if (locked) return;
    const n = NODES[clamp(selRef.current, 0, NODES.length - 1)];
    const wrap = wrapRef.current;
    if (!wrap || !n.qParam) return;
    wd.vx += (clientX - wd.px) * (fine ? 0.2 : 1);
    wd.px = clientX;
    const { w } = size.current;
    const hz = freqFromX(clamp(wd.vx - wrap.getBoundingClientRect().left, 0, w), w);
    const half = Math.abs(Math.log2(hz / n.getFreq(deck)));
    const q = clamp(qOfBw(Math.max(0.02, 2 * half)), EQ_Q_MIN, EQ_Q_MAX);
    n.setQ(deck, q);
    emit({ kind: "control", deck: id, param: n.qParam, value: q });
    dirty.current = true;
  };

  // Arrow keys on a focused node: a semitone / half a dB / a width step; SHIFT is finer.
  const nudge = (n: NodeDef, e: React.KeyboardEvent) => {
    if (locked) return;
    const fine = e.shiftKey;
    let handled = true;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const st = Math.pow(2, (fine ? 0.25 : 1) / 12) ** (e.key === "ArrowRight" ? 1 : -1);
      n.setFreq(deck, clamp(n.getFreq(deck) * st, n.fMin, n.fMax));
      emit({ kind: "control", deck: id, param: n.fParam, value: n.getFreq(deck) });
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && n.vert === "gain" && n.gParam && !isNotch(n, deck)) {
      const d = (fine ? 0.1 : 0.5) * (e.key === "ArrowUp" ? 1 : -1);
      n.setGain(deck, clamp(n.getGain(deck) + d, EQ_MIN_DB, EQ_MAX_DB));
      emit({ kind: "control", deck: id, param: n.gParam, value: n.getGain(deck) });
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "[" || e.key === "]") && n.qParam && qLive(n, deck)) {
      const up = e.key === "ArrowUp" || e.key === "]";
      n.setQ(deck, clamp(n.getQ(deck) * (fine ? 1.03 : 1.12) ** (up ? 1 : -1), EQ_Q_MIN, EQ_Q_MAX));
      emit({ kind: "control", deck: id, param: n.qParam, value: n.getQ(deck) });
    } else handled = false;
    if (!handled) return;
    e.preventDefault();
    dirty.current = true;
    bumpNow();
  };

  const resetNode = (n: NodeDef) => {
    if (locked) return;
    n.setFreq(deck, n.fDefault);
    emit({ kind: "control", deck: id, param: n.fParam, value: n.getFreq(deck) });
    if (n.vert === "gain" && n.gParam) {
      n.setGain(deck, 0);
      emit({ kind: "control", deck: id, param: n.gParam, value: 0 });
      if (n.qParam) {
        n.setQ(deck, 0.9);
        emit({ kind: "control", deck: id, param: n.qParam, value: 0.9 });
      }
    } else if (n.qParam) {
      const dq = n.key === "hp" ? EQ_HP.q : EQ_LP.q;
      n.setQ(deck, dq);
      emit({ kind: "control", deck: id, param: n.qParam, value: dq });
    }
    dirty.current = true;
    bump((x) => x + 1);
  };

  return (
    <div className={`eq-pro ${deck.eqBypassed ? "bypassed" : ""}`}>
      <div
        className="eq-curve"
        ref={wrapRef}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={hideReadout}
      >
        <canvas ref={canvasRef} className="eq-curve-canvas" />
        {/* OUTPUT TRIM — the graph's zero line, grabbable. Drag it and the curve rides with it.
            Sits UNDER the node buttons in the DOM so a node always wins the pointer where they
            cross. Right-click / double-click parks it back at 0. */}
        <div
          ref={outRef}
          className="eq-out"
          onPointerDown={(e) => {
            if (e.button !== 0 || locked) return;
            e.preventDefault();
            (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
            outDrag.current = true;
            applyOutDrag(e.clientY);
          }}
          onDoubleClick={resetOut}
          onContextMenu={(e) => {
            e.preventDefault();
            resetOut();
          }}
        >
          {/* Contextual: silent at zero (it's doing nothing), a legible badge on hover or once
              it's trimmed. A permanent 8px caption over a live spectrum is pollution AND
              unreadable — the two failure modes at once. */}
          <span className="eq-out-badge">
            <span className="eq-out-cap">OUT</span>
            <span ref={outPillRef} className="eq-out-val">
              0.0
            </span>
          </span>
        </div>
        {NODES.map((n, i) => (
          <button
            key={n.key}
            ref={(el) => {
              handleRefs.current[i] = el;
            }}
            data-eq-node={i}
            className={`eq-node ${n.vert === "q" ? "cut" : ""} ${i === sel ? "selected" : ""}`}
            aria-label={`${n.label} band`}
            title={`${n.label}${n.getShape ? ` ${EQ_SHAPE_LABELS[clamp(Math.round(n.getShape(deck)), 0, EQ_SHAPE_LABELS.length - 1)]}` : ""} · ${fmtHz(n.getFreq(deck))} Hz${n.vert === "gain" && !isNotch(n, deck) ? ` · ${fmtDb(n.getGain(deck))} dB` : ""}${n.qParam && qLive(n, deck) ? ` · Q ${fmtQ(n.getQ(deck))}` : ""}\nDrag: ${n.vert !== "gain" ? "cutoff / resonance" : isNotch(n, deck) ? "frequency" : "frequency / gain"} (SHIFT fine)${n.getShape ? " · tap again: next shape" : ""}${qLive(n, deck) && n.vert === "gain" ? " · wheel or the edge handles: width" : ""}\nDouble-click: reset`}
            onFocus={() => setSel(i)}
            onKeyDown={(e) => nudge(n, e)}
            onClick={(e) => {
              // Keyboard activation (Enter / Space) steps the shape, as a tap on the selected node does.
              if (e.detail === 0 && i === sel) cycleShape(n);
            }}
            style={{ ["--node" as string]: n.color } as CSSProperties}
            onPointerDown={(e) => startDrag(i, e)}
            onDoubleClick={() => resetNode(n)}
            onContextMenu={(e) => {
              e.preventDefault();
              resetNode(n);
            }}
          >
            <svg className="eq-node-glyph" viewBox="0 0 16 16" aria-hidden="true">
              <path d={GLYPH[n.getShape ? EQ_SHAPE_TYPES[clamp(Math.round(n.getShape(deck)), 0, EQ_SHAPE_TYPES.length - 1)] : n.key] ?? GLYPH.peaking} />
            </svg>
          </button>
        ))}
        {/* THE WIDTH HANDLES — the selected bell / notch's band edges, on the curve. Placed by the
            draw loop (hidden for a shelf or a cut, where width does nothing or is the vertical). */}
        {[0, 1].map((side) => (
          <button
            key={side}
            ref={(el) => {
              widthRefs.current[side] = el;
            }}
            className={`eq-width ${side ? "right" : "left"}`}
            aria-label={`Band width (${side ? "upper" : "lower"} edge)`}
            title="Width — drag out to widen, in to narrow (SHIFT fine) · double-click resets"
            style={{ display: "none" }}
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (locked) return;
              (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
              widthDrag.current = { side: side as 0 | 1, vx: e.clientX, px: e.clientX };
            }}
            onDoubleClick={() => {
              const n = NODES[clamp(selRef.current, 0, NODES.length - 1)];
              if (locked || !n.qParam) return;
              const q = n.key === "mid" ? 0.9 : 1;
              n.setQ(deck, q);
              emit({ kind: "control", deck: id, param: n.qParam, value: q });
              dirty.current = true;
            }}
          />
        ))}
      </div>

    </div>
  );
}
