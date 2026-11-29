import { useEffect, useRef, type ReactNode } from "react";
import { watchBox } from "./canvasBox";
import { COMP_MODES, type Deck, type CompFx } from "@htl/audio";
import { liveRange, fmtAtk, fmtRel, LOOK_MAX, T0, T1, SPAN, DECADES } from "./CompArPad";

// The compressor's instrument — a transfer curve you GRAB, not a row of number cells describing one.
//
// ★ WHAT IS DRAWN, AND WHAT YOU HOLD (operator, 2026-11-29: "knee is still wrong … some modes like
// thresh break and leave most of the line unusable … ratio/makeup limits feel broken"). The curve
// used to be drawn with makeup folded in, and AUTO makeup is derived from threshold × ratio, so
// every handle moved every other one: the threshold node drifted off the diagonal as it slid, the
// ratio end had 0.45× of its travel (the lift cancelled most of the squash) and pinned against the
// plot's ceiling, makeup ran into the floor two dB from where it started, and the knee grip was
// parked 16 px off the bend, so touching it jumped the knee to wherever "16 px" happened to mean.
//
// Now the picture has two parts, and each control moves one thing:
//   • THE CURVE is the gain computer alone — threshold, ratio, knee, nothing else. The threshold
//     NODE rides the 1:1 diagonal from corner to corner (tap it: next mode). The line ABOVE it is
//     the ratio: grab it anywhere, or by the square on its end, and it turns about the node to pass
//     through the pointer, between 1:1 (the diagonal) and flat (a limiter) — limits you can see,
//     because they are the geometry. Sideways counts as much as up and down: the ratio is literally
//     "dB across per dB up" from the node, which is what gives a short plot its fine control.
//     The KNEE is two grips flanking the node, like the EQ's width grips; the rounded part of the
//     curve between them is drawn lighter.
//   • MAKEUP is not on the curve at all: it is a FADER in the right gutter, with AUTO as a lamp
//     above it (see the draw loop). A thin "output" line above the
//     curve was tried and removed (operator, 2026-11-29: "im not a fan of the ghost makeup line,
//     there has to be a better way to display makeup gain").
// Every grab keeps the offset it was pressed with, so nothing jumps under the pointer.
//
//   • THE GR HISTORY is a WASH filling the plot from the ceiling down, drawn first so the grid, the
//     curve and the handles all sit on top of it — the last ~4s of gain reduction as the field's
//     own weather, not a meter bolted on beside it.
//   • THE SC-HP/LP RIBBON IS NOT HERE. It lives in CompHead, the full-panel-width strip above this
//     row, because a frequency ruler has to span the panel to line its 20 Hz / 1 k / 20 k up with
//     every other ribbon in the rack. See CompHead.tsx for the whole argument.
//
// The own-level trace is read from real audio (an AnalyserNode on the device's own input); the gain
// reduction comes straight from the worklet's real detector, filtered sidechain and all.
// ATTACK/RELEASE is its own small XY pad (CompArPad) — the curve has exactly one axis pair (input
// dB → output dB) and ballistics have none of their own.
//
// ★ `dev` is re-fetched from deck.fxDeviceAt(slot) at the TOP of every draw()/hit-test/drag call,
// never captured once and closed over. Cheap, and it means a stale device reference can never
// silently freeze the picture.

interface CompVizProps {
  deck: Deck;
  slot: number;
  accent: string;
  set: (param: string, value: number) => void;
  setHot: (v: string | null) => void; // names the control under the pointer — see CompHead
  id: "A" | "B"; // which deck this is — the sidechain's "other deck" is named from it
  micReady?: boolean; // the mic is live: SC source MIC has something to listen to
  left?: ReactNode; // the ATTACK/RELEASE pad, rendered before the canvas
  children?: ReactNode;
}

const DB_MIN = -60,
  DB_MAX = 0;
const RATIO_MIN = 1,
  RATIO_MAX = 20;
const KNEE_MAX = 24;
const MAKEUP_MIN = -12,
  MAKEUP_MAX = 24;
const CEIL_MIN = -12;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const r1 = (v: number) => Math.round(v * 10) / 10;

// Under this the plot is a phone's: slimmer gutters.
const NARROW_PLOT_PX = 250;

// The knee grips start this far from the node's centre (its ring is 12.5 px), and the knee's half
// width is added to that. So a knee of 0 has its grips just outside the node, where they can be
// seen and held, and from there the grip moves exactly with the pointer: one mapping, both ways.
const KNEE_GRIP_R0 = 24;

// ★ ON A PHONE THE SMALL THINGS GET BIGGER (operator, 2026-11-29: "unusable on mobile"). The node
// was already a fingertip wide; the knee grips, the ratio's square, the makeup thumb and the AUTO
// lamp were drawn for a mouse — a 14 × 6 px thumb and a 10 px lamp at the edge of the screen.
// `big` is a narrow deck or a touch screen: those four are drawn larger, held from further away,
// and the right gutter widens so the fader has a thumb you can find.
let coarseMq: MediaQueryList | null | undefined;
const isCoarse = () => {
  if (coarseMq === undefined) coarseMq = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : null;
  return coarseMq?.matches ?? false;
};
const bigOf = (w: number) => w < 430 || isCoarse();
// The ratio needs some line to turn: under this many px of it, there is no handle (and nothing for
// a ratio to act on — the threshold is at the top).
const RATIO_MIN_LINE = 24;

// ★ ONE dB SCALE FOR BOTH AXES, AND IT SPENDS ITS PIXELS WHERE A COMPRESSOR WORKS. The plot is a
// letterbox — measured 507 × 118 px on a desktop deck and 312 × 76 on a phone — so a linear
// -60 … 0 gave the vertical axis 2 px (1.3 on a phone) per dB: the whole ratio range, 1:1 to
// 20:1, was 34 px of travel at the default threshold, and 4:1 → 20:1 was 9 of them. Linear down
// to -24 dB, then easing smoothly to the floor (the EQ's own scale, same shape): the top 24 dB
// get 70% of each axis. Both axes use it, so 1:1 is still the straight corner-to-corner diagonal.
const WARP_KNEE = -24,
  WARP_SOFT = 5;
const warp = (db: number) => (db >= WARP_KNEE ? db : WARP_KNEE - WARP_SOFT * Math.log(1 + (WARP_KNEE - db) / WARP_SOFT));
const unwarp = (v: number) => (v >= WARP_KNEE ? v : WARP_KNEE - WARP_SOFT * (Math.exp((WARP_KNEE - v) / WARP_SOFT) - 1));
const W_BOT = warp(DB_MIN);
// ★ THE PLOT RUNS 6 dB PAST FULL SCALE (operator, 2026-11-29: "does it make sense for ratio to
// disappear when threshold is at a high setting?"). It did not: the ratio IS the line above the
// threshold, the plot ended at 0 dB, so a threshold at 0 left no line — the square on its end was
// hidden and the ratio could not be reached at all. A deck's signal is not capped at 0 dBFS on its
// way into this device (the EQ alone adds 12), so the curve really does continue; the plot now
// shows that much of it. The threshold still stops at 0 dB, where the brighter grid line is, with
// 6 dB of line beyond it at every setting, so the ratio's handle is always there.
const PLOT_MAX = 6;
const GRID_DB = [0, -6, -12, -18, -24, -36, -60];
const LABEL_DB = [0, -12, -24, -60];

// ★ ONE definition of the plot's padding, shared by the draw loop, the hit-test and the drag. Room
// for a whole handle at every edge: the node is 12.5 px to its outer ring and can sit in any corner
// of the plot. The RIGHT gutter holds the makeup fader, the LEFT the dB scale and the GR meter, the
// BOTTOM the input meter.
function padOf(w: number) {
  const narrow = w < NARROW_PLOT_PX;
  return { l: narrow ? 26 : 32, r: narrow ? 30 : bigOf(w) ? 44 : 32, t: 14, b: 13 };
}

// ── what the device does to a level ──────────────────────────────────────────────────────────
export interface CurveParams {
  limit: boolean;
  thresh: number; // LIMIT: the ceiling
  ratio: number;
  knee: number;
  makeup: number; // total, auto makeup folded in
  auto: number; // the auto part of `makeup` alone (0 when off, and always 0 in LIMIT)
}

function curveParamsOf(dev: CompFx): CurveParams {
  // LIMIT hardwires its own corner in the worklet (ratio ≈ 1000:1, knee ≈ 1), bites at CEILING
  // rather than THRESHOLD, and takes NO auto makeup — a limiter must never invent gain.
  const limit = Math.round(dev.getParam("mode")) === 3;
  const rawThresh = dev.getParam("threshold");
  const rawRatio = dev.getParam("ratio");
  // Mirrors compWorklet.ts exactly, including that it reads the STORED threshold and ratio.
  const auto = limit || dev.getParam("auto") < 0.5 ? 0 : -rawThresh * (1 - 1 / Math.max(1, rawRatio)) * 0.55;
  return {
    limit,
    thresh: limit ? dev.getParam("ceiling") : rawThresh,
    ratio: limit ? 1000 : rawRatio,
    knee: limit ? 1 : dev.getParam("knee"),
    makeup: dev.getParam("makeup") + auto,
    auto,
  };
}

// The gain computer: input dB → output dB, soft knee. Pure, and the same quadratic the worklet's
// computeGr runs, so the picture cannot drift from the sound.
function transfer(inDb: number, p: CurveParams): number {
  const { thresh, ratio, knee } = p;
  const kneeLo = thresh - knee / 2,
    kneeHi = thresh + knee / 2;
  if (inDb <= kneeLo) return inDb;
  if (inDb >= kneeHi) return thresh + (inDb - thresh) / ratio;
  const t = (inDb - kneeLo) / (knee || 1e-6);
  return inDb - ((1 - 1 / ratio) * (inDb - kneeLo) * t) / 2;
}

// ── ONE PLACE THAT KNOWS WHERE EVERYTHING IS — drawing, hit-testing, hover and the drags all read
// this, so the picture and the grip cannot drift apart.
type TimeGrip = "look" | "atk" | "rel";
type Target = "bend" | "kneeL" | "kneeR" | "ratio" | "makeup" | "auto" | "sc" | TimeGrip;

// ★ EXPERIMENT (operator, 2026-11-29, of the separate time box: "this is a bit ugly need to
// reconsider it" → "experiment, combine, show me"). The three TIMES move INTO the plot: a short
// labelled time ruler in its top-left corner, which is always empty (it is above the 1:1 line) and
// is where the gain-reduction history already hangs. The separate box is not mounted, so the curve
// has the whole row — and on a phone, the strip's height too.
//   ?times=flat   three handles on the ruler's line, nothing else
//   (default)     a small thin-line envelope whose corners ARE the handles: it starts at the
//                 lookahead, peaks at the attack, lands at the release
// The switch is for comparing the two and goes when one is chosen.
const TIMES_STYLE: "fin" | "flat" = typeof location !== "undefined" && new URLSearchParams(location.search).get("times") === "flat" ? "flat" : "fin";

interface Times {
  look: number;
  attack: number; // what the mode is actually running (see liveRange)
  release: number;
  live: ReturnType<typeof liveRange>;
}
function timesOf(dev: CompFx): Times {
  const live = liveRange(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
  return {
    look: clamp(dev.getParam("lookahead"), 0, LOOK_MAX),
    attack: clamp(dev.getParam("attack"), live.atk[0], live.atk[1]),
    release: clamp(dev.getParam("release"), live.rel[0], live.rel[1]),
    live,
  };
}

// ★ THE SIDECHAIN HAS ONE COLOUR, AND EVERYTHING IT DRIVES WEARS IT (operator, 2026-11-29:
// "sidechaining is hard to reach and hidden away on the control strip, and the feedback is hard to
// interpret"). The source was a tap on four letters of readout text, and the only sign of it at
// work was the GR meter changing colour. Now: a LAMP in the plot's top-left corner, above the GR
// meter it drives, is the source (tap: this deck → the other deck → the mic → the sampler); and
// while the source is not this deck, the lamp, the GR meter, the detector meter along the bottom
// and the detector's band in the head are all this colour. The bottom meter then shows the level
// of the signal DOING the triggering, so "is it getting anything, and is it over the threshold"
// is something you can see.
const SC_COLOR = "#4ad0ff";

function geometry(w: number, h: number, cp: CurveParams, manualMakeup: number, tm: Times) {
  const PAD = padOf(w);
  const L = PAD.l,
    R = w - PAD.r,
    T = PAD.t,
    B = h - PAD.b;
  const span = PLOT_MAX - W_BOT; // the whole axis, in warped dB
  const dbToX = (db: number) => R - ((PLOT_MAX - warp(db)) / span) * (R - L);
  const xToDb = (px: number) => unwarp(PLOT_MAX - ((R - px) / (R - L)) * span);
  const dbToY = (db: number) => T + ((PLOT_MAX - warp(db)) / span) * (B - T);
  const yToDb = (py: number) => unwarp(PLOT_MAX - ((py - T) / (B - T)) * span);
  const onCurve = (x: number) => dbToY(transfer(xToDb(x), cp));

  const bendX = dbToX(cp.thresh);
  const ratioShown = !cp.limit && R - bendX >= RATIO_MIN_LINE;
  // A grip sits KNEE_GRIP_R0 px outside its end of the knee. One that would be off the plot (or
  // under the ratio's end) is not drawn and not hit; the other does the same job, and at least one
  // always fits.
  const big = bigOf(w) && w >= NARROW_PLOT_PX;
  const kneeR0 = big ? KNEE_GRIP_R0 + 5 : KNEE_GRIP_R0;
  const kneeLX = dbToX(cp.thresh - cp.knee / 2) - kneeR0,
    kneeRX = dbToX(cp.thresh + cp.knee / 2) + kneeR0;
  const gx = big ? w - 17 : w - 11; // clear of the ratio's end, which lives on the plot's own right edge
  // The makeup fader runs the plot's whole height on its own linear scale: the track IS the range.
  const mkTop = big ? T + 8 : T + 2;
  const mkY = (db: number) => B - ((db - MAKEUP_MIN) / (MAKEUP_MAX - MAKEUP_MIN)) * (B - mkTop);
  // The time ruler, top-left inside the plot: 10 ms (linear) before the hit, then 20 µs … 3 s (log).
  const tW = clamp((R - L) * (big ? 0.66 : 0.5), 110, 320);
  const tL = L + 8;
  const tPre = clamp(tW * 0.12, 16, 36);
  const t0 = tL + tPre,
    t1 = tL + tW;
  const tTop = T + (big ? 8 : 6),
    tBase = tTop + (big ? 26 : 22);
  const tx = (ms: number) => t0 + (Math.log(clamp(ms, T0, T1) / T0) / SPAN) * (t1 - t0);
  const xt = (x: number) => T0 * Math.exp(clamp((x - t0) / (t1 - t0), 0, 1) * SPAN);
  return {
    times: {
      tm,
      tL,
      t0,
      t1,
      pre: tPre,
      top: tTop,
      base: tBase,
      tx,
      xt,
      look: { x: t0 - (tm.look / LOOK_MAX) * tPre, y: tBase, shown: true, lo: t0 - tPre, hi: t0 },
      atk: { x: tx(tm.attack), y: TIMES_STYLE === "fin" ? tTop : tBase, shown: !tm.live.atkDead, lo: tx(tm.live.atk[0]), hi: tx(tm.live.atk[1]) },
      // a release shorter than the attack has nowhere to be drawn but at the peak
      rel: { x: Math.max(tx(tm.release), tx(tm.attack)), y: tBase, shown: !tm.live.relDead, lo: tx(tm.live.rel[0]), hi: tx(tm.live.rel[1]) },
    },
    L,
    R,
    T,
    B,
    dbToX,
    xToDb,
    dbToY,
    yToDb,
    onCurve,
    bend: { x: bendX, y: dbToY(transfer(cp.thresh, cp)) },
    kneeL: { x: kneeLX, y: onCurve(kneeLX), shown: !cp.limit && kneeLX >= L + 2 },
    kneeR: { x: kneeRX, y: onCurve(kneeRX), shown: !cp.limit && kneeRX <= R - 12 },
    ratio: { x: R, y: dbToY(transfer(PLOT_MAX, cp)), shown: ratioShown },
    makeup: { x: gx, y: mkY(manualMakeup), top: mkTop, zero: mkY(0), bot: B, yOf: mkY, dbPerPx: (MAKEUP_MAX - MAKEUP_MIN) / Math.max(1, B - mkTop) },
    // The AUTO lamp sits above the fader, in the canvas's top margin (a limiter has no auto).
    auto: { x: gx, y: big ? 10 : 7, r: big ? 8.5 : 5, shown: !cp.limit },
    // The SIDECHAIN lamp: the opposite corner, on top of the GR meter's column.
    sc: { x: PAD.l / 2 - 2, y: big ? 10 : 9, r: big ? 9 : PAD.l < 30 ? 6 : 7 },
    big,
    kneeR0,
  };
}
type Geo = ReturnType<typeof geometry>;

/** What a press at (x, y) takes hold of. `on` = on the handle itself (a press there that never moves
 *  is a TAP); otherwise it is the line or the fader's track. Nearest handle wins; then the fader's
 *  gutter; then the curve itself — below the node it is the threshold, above it the ratio. Away
 *  from all of them: nothing, so a stray touch cannot change the level. */
function pick(G: Geo, cp: CurveParams, x: number, y: number, coarse: boolean): { target: Target; on: boolean } | null {
  const k = coarse || G.big ? 1.35 : 1;
  const dBend = Math.hypot(x - G.bend.x, y - G.bend.y);
  if (dBend <= 13) return { target: "bend", on: true }; // on the node's own disc: the node, always
  // The time ruler: only x matters inside its box. A handle if one is close; otherwise the handle
  // whose side of the hit the press is on goes there.
  const Tm = G.times;
  if (x >= Tm.tL - 8 && x <= Tm.t1 + 10 && y >= Tm.top - 8 && y <= Tm.base + 16) {
    const r = k > 1 ? 20 : 10;
    let bt: { g: TimeGrip; d: number } | null = null;
    for (const g of ["look", "atk", "rel"] as const) {
      const d = Math.abs(x - Tm[g].x);
      if (Tm[g].shown && d <= r && (!bt || d < bt.d)) bt = { g, d };
    }
    if (bt) return { target: bt.g, on: true };
    if (x < Tm.t0) return { target: "look", on: false };
    if (Tm.atk.shown && Tm.rel.shown) return { target: Math.abs(x - Tm.atk.x) <= Math.abs(x - Tm.rel.x) ? "atk" : "rel", on: false };
    return Tm.atk.shown ? { target: "atk", on: false } : Tm.rel.shown ? { target: "rel", on: false } : null;
  }
  const cands: [Target, number, number][] = [["bend", dBend, 20 * k]];
  if (G.kneeL.shown) cands.push(["kneeL", Math.hypot(x - G.kneeL.x, y - G.kneeL.y), 15 * k]);
  if (G.kneeR.shown) cands.push(["kneeR", Math.hypot(x - G.kneeR.x, y - G.kneeR.y), 15 * k]);
  if (G.ratio.shown) cands.push(["ratio", Math.hypot(x - G.ratio.x, y - G.ratio.y), 16 * k]);
  cands.push(["makeup", Math.hypot(x - G.makeup.x, y - G.makeup.y), 14 * k]);
  if (G.auto.shown) cands.push(["auto", Math.hypot(x - G.auto.x, y - G.auto.y), 12 * k]);
  cands.push(["sc", Math.hypot(x - G.sc.x, y - G.sc.y), 13 * k]);
  let best: [Target, number, number] | null = null;
  for (const c of cands) if (c[1] <= c[2] && (!best || c[1] < best[1])) best = c;
  if (best) return { target: best[0], on: true };
  if (x > G.R + 10 && y > G.makeup.top - 14 && y < G.makeup.bot + 14) return { target: "makeup", on: false };
  if (x < G.L - 8 || x > G.R + 6) return null;
  if (Math.abs(y - G.onCurve(clamp(x, G.L, G.R))) > 16 * k) return null;
  if (x <= G.bend.x) return { target: "bend", on: false };
  // LIMIT's flat top is the ceiling itself: pull it down. Otherwise the upper line is the ratio.
  if (cp.limit) return { target: "bend", on: false };
  return G.ratio.shown ? { target: "ratio", on: false } : null;
}

type DragState = (
  | { kind: "bend"; dx: number } // node follows pointer x, less the offset it was pressed with
  | { kind: "ceil"; dy: number } // LIMIT's flat top: follows pointer y
  | { kind: "ratio"; dx: number; dy: number; at?: number } // the line passes through the pointer; `at` = where it is held (px)
  | { kind: "knee"; side: -1 | 1; dx: number }
  | { kind: "makeup"; startY: number; startMakeup: number }
  | { kind: "auto" } // the lamp: a press here is only ever a tap
  | { kind: "sc" } // the sidechain lamp: likewise
  | { kind: "time"; g: TimeGrip; dx: number } // a handle on the time ruler: follows pointer x
) & {
  moved: boolean;
  x0: number;
  y0: number;
  tap: "bend" | "auto" | "sc" | null;
  // ★ SHIFT = FINE, the EQ's own rule. The drag follows a VIRTUAL pointer (canvas px) that moves a
  // fifth as far as the real one while SHIFT is held — so every handle here gets a fine mode from
  // one place, and letting go of SHIFT carries on from where the handle is, not where the mouse is.
  vx: number;
  vy: number;
  px: number;
  py: number;
};
type Hover = "bend" | "knee" | "ratio" | "makeup" | "auto" | "sc" | TimeGrip | null;
const hoverOf = (t: Target | undefined): Hover => (t === "kneeL" || t === "kneeR" ? "knee" : (t ?? null));

// ★ THE MODE LIVES IN THE BEND (operator, 2026-11-29: "remove this strip somehow and make it more like
// the eq where the ux and interaction is all part of the design"). The foot strip's MODE cycler is
// gone: the threshold handle wears the mode as a glyph — GLUE a soft S, FET a spark, OPTO a lamp,
// LIMIT a wall — and a tap on it steps to the next. AUTO makeup is the makeup ring's own tap.
function drawModeGlyph(ctx: CanvasRenderingContext2D, mode: number, x: number, y: number, r: number, color: string) {
  const s = r * 0.62;
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1.2, r * 0.17);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (mode === 0) {
    // GLUE: a soft S — slow, smooth gain riding
    ctx.moveTo(-s, s * 0.6);
    ctx.bezierCurveTo(-s * 0.2, s * 0.6, s * 0.2, -s * 0.6, s, -s * 0.6);
    ctx.stroke();
  } else if (mode === 1) {
    // FET: a spark — it grabs
    ctx.moveTo(s * 0.25, -s);
    ctx.lineTo(-s * 0.45, s * 0.1);
    ctx.lineTo(s * 0.35, s * 0.1);
    ctx.lineTo(-s * 0.25, s);
    ctx.stroke();
  } else if (mode === 2) {
    // OPTO: a lamp — the light cell
    ctx.arc(0, 0, s * 0.62, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, s * 0.62, Math.PI / 2, (Math.PI * 3) / 2);
    ctx.fill();
  } else {
    // LIMIT: rises, then a wall it never crosses
    ctx.moveTo(-s, s * 0.8);
    ctx.lineTo(-s * 0.1, -s * 0.35);
    ctx.lineTo(s, -s * 0.35);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-s, -s * 0.85);
    ctx.lineTo(s, -s * 0.85);
    ctx.stroke();
  }
  ctx.restore();
}

// The lamp's glyph: a dot for this deck's own signal, a record for the other deck, a microphone,
// a pad grid for the sampler. Drawn around (x, y) within radius r.
function drawScGlyph(ctx: CanvasRenderingContext2D, src: number, x: number, y: number, r: number, color: string) {
  const u = r * 0.5;
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.1, r * 0.16);
  ctx.lineCap = "round";
  ctx.beginPath();
  if (src === 0) {
    ctx.arc(0, 0, u * 0.45, 0, Math.PI * 2);
    ctx.fill();
  } else if (src === 1) {
    // a record: a groove and the hole
    ctx.arc(0, 0, u * 1.05, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, u * 0.3, 0, Math.PI * 2);
    ctx.fill();
  } else if (src === 2) {
    // a microphone: capsule, cradle, stem
    const cw = u * 0.55;
    if (ctx.roundRect) ctx.roundRect(-cw, -u * 1.15, cw * 2, u * 1.45, cw);
    else ctx.rect(-cw, -u * 1.15, cw * 2, u * 1.45);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, -u * 0.15, u * 0.95, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, u * 0.8);
    ctx.lineTo(0, u * 1.2);
    ctx.stroke();
  } else {
    // sampler pads: two by two
    const q = u * 0.8,
      g = u * 0.22;
    for (const [px, py] of [
      [-q, -q],
      [g, -q],
      [-q, g],
      [g, g],
    ])
      ctx.fillRect(px, py, q - g, q - g);
  }
  ctx.restore();
}

export function CompViz({ deck, slot, accent, set, setHot, id, micReady = true, left, children }: CompVizProps) {
  const otherDeck = id === "A" ? "B" : "A";
  const micReadyRef = useRef(micReady);
  micReadyRef.current = micReady;
  const mainRef = useRef<HTMLCanvasElement>(null);
  const drag = useRef<DragState | null>(null);
  const lastTap = useRef(0); // double-tap / double-click reset — see onDown
  // A tap acts AT ONCE (operator, 2026-11-29: "changing mode takes too long to update the screen" — it
  // used to wait out the 330 ms double-tap window first). If a second press lands inside the window
  // it is a double-tap: the first tap's step is put back before the reset, so nothing is lost.
  const tapUndo = useRef<{ param: string; prev: number; at: number } | null>(null);
  const hover = useRef<Hover>(null);

  useEffect(() => {
    const canvas = mainRef.current;
    const dev0 = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!canvas || !dev0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Only the device's OWN input needs tapping — the worklet's real gainReduction already
    // reflects whatever the sidechain (filtered, external or not) actually did. Approximating
    // that detector a second time in JS would be a second, less honest copy of the same number.
    const actx = dev0.output.context;
    const ownAn = actx.createAnalyser();
    ownAn.fftSize = 512;
    dev0.input.connect(ownAn);
    const ownBuf = new Float32Array(ownAn.fftSize) as Float32Array<ArrayBuffer>;
    // …and the EXTERNAL sidechain's, for the detector meter: what the other deck / mic / sampler is
    // sending in. (Its level, not the detector's own filtered copy: this meter answers "is the
    // source getting here", and the GR meter beside the curve answers what it then did.)
    const keyAn = actx.createAnalyser();
    keyAn.fftSize = 512;
    dev0.sidechain.connect(keyAn);
    const keyBuf = new Float32Array(keyAn.fftSize) as Float32Array<ArrayBuffer>;

    const peakDb = (an: AnalyserNode, buf: Float32Array<ArrayBuffer>) => {
      an.getFloatTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) {
        const a = Math.abs(buf[i]);
        if (a > peak) peak = a;
      }
      return peak > 1e-6 ? 20 * Math.log10(peak) : -80;
    };

    const HIST_LEN = 240; // ~4s at 60fps
    const history = new Array(HIST_LEN).fill(0);

    // ★ METER BALLISTICS. The worklet's gainReduction is a per-block instantaneous number: read
    // it raw at 60fps and print it as text and it flickers through every digit, which is what
    // made the on-graph readout unusable. Real meters have never shown the instantaneous value —
    // they attack fast (you must see the hit land) and release slowly (you must be able to READ
    // it), with a peak hold that falls slower still. Same law here.
    let grSmooth = 0;
    let grPeak = 0;
    let inSmooth = DB_MIN;
    let inPeak = DB_MIN;

    // The box, watched rather than polled — reading canvas.clientWidth inside the loop below
    // forced a layout flush on every frame (see canvasBox.ts for the measurement).
    const box = watchBox(canvas);
    let raf = 0;
    const draw = () => {
      const dev = (deck.fxDeviceAt(slot) as CompFx | undefined) ?? dev0;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = box.w;
      const h = box.h;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // LIMIT hardwires its own ballistics in the worklet (ratio≈1000:1, knee≈1) and the corner it
      // actually bites at is CEILING, not THRESHOLD — drawing the user's stored threshold/ratio/
      // knee here would show a curve the DSP isn't running. Mirror computeGr's own mode branch.
      const isLimit = Math.round(dev.getParam("mode")) === 3;
      const cp = curveParamsOf(dev);
      const scExt = dev.getParam("scExt") >= 0.5;
      const gr = dev.gainReduction;

      // ── geometry: the plot owns the whole canvas, minus a LEFT GUTTER that carries both the
      // dB scale and the gain-reduction meter (see below) ──────────────────────────────────
      const narrow = w < NARROW_PLOT_PX;
      const PAD = padOf(w);
      const G = geometry(w, h, cp, dev.getParam("makeup"), timesOf(dev));
      const { dbToX, dbToY } = G;
      const plotBottom = G.B;

      // ── live level — real audio, not simulated. `gr` (the worklet's own detector) already
      // reflects whatever the sidechain actually did, filtered or not — the dot's divergence
      // from the curve is the truth, not an approximation of it.
      // The level the DETECTOR is given: this deck's own, or the external source's.
      const ownDb = scExt ? peakDb(keyAn, keyBuf) : peakDb(ownAn, ownBuf);
      const detCol = scExt ? SC_COLOR : accent;

      grSmooth += (gr - grSmooth) * (gr > grSmooth ? 0.55 : 0.08);
      grPeak = gr >= grPeak ? gr : Math.max(gr, grPeak - 0.12);
      inSmooth += (ownDb - inSmooth) * (ownDb > inSmooth ? 0.6 : 0.09);
      inPeak = ownDb >= inPeak ? ownDb : Math.max(ownDb, inPeak - 0.35);

      history.push(gr);
      if (history.length > HIST_LEN) history.shift();

      // ── GR history wash — the plot's own weather, drawn first ────────────────────────────
      {
        const scale = 24;
        const maxFrac = 0.62;
        const plotW = w - PAD.l - PAD.r;
        const plotH = plotBottom - PAD.t;
        const stepX = plotW / (HIST_LEN - 1);
        const levelY = (v: number) => PAD.t + Math.min(maxFrac, v / scale) * plotH;

        ctx.beginPath();
        ctx.moveTo(PAD.l, PAD.t);
        for (let i = 0; i < HIST_LEN; i++) ctx.lineTo(PAD.l + i * stepX, levelY(history[i]));
        ctx.lineTo(PAD.l + plotW, PAD.t);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, PAD.t, 0, PAD.t + maxFrac * plotH);
        grad.addColorStop(0, `color-mix(in srgb, ${accent} 30%, transparent)`);
        grad.addColorStop(1, `color-mix(in srgb, ${accent} 2%, transparent)`);
        ctx.fillStyle = grad;
        ctx.fill();

        ctx.beginPath();
        for (let i = 0; i < HIST_LEN; i++) {
          const y = levelY(history[i]);
          if (i === 0) ctx.moveTo(PAD.l, y);
          else ctx.lineTo(PAD.l + i * stepX, y);
        }
        ctx.strokeStyle = `color-mix(in srgb, ${accent} 55%, transparent)`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // ── grid, on the plot's own (non-linear) dB scale ───────────────────────────────────
      ctx.strokeStyle = "rgba(255,255,255,0.05)";
      ctx.lineWidth = 1;
      // past full scale: a faint tint to the right of 0 dB in and above 0 dB out
      {
        const x0 = Math.round(dbToX(0)),
          y0 = Math.round(dbToY(0));
        ctx.fillStyle = "rgba(255,255,255,0.035)";
        ctx.fillRect(x0, PAD.t, w - PAD.r - x0, plotBottom - PAD.t);
        ctx.fillRect(PAD.l, PAD.t, x0 - PAD.l, y0 - PAD.t);
        ctx.fillStyle = "rgba(255,255,255,0.1)";
        ctx.fillRect(x0, PAD.t, 1, plotBottom - PAD.t);
        ctx.fillRect(PAD.l, y0, w - PAD.r - PAD.l, 1);
      }
      for (const db of GRID_DB) {
        const x = Math.round(dbToX(db)) + 0.5,
          y = Math.round(dbToY(db)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, PAD.t);
        ctx.lineTo(x, plotBottom);
        ctx.moveTo(PAD.l, y);
        ctx.lineTo(w - PAD.r, y);
        ctx.stroke();
      }
      ctx.fillStyle = "rgba(255,255,255,0.28)";
      ctx.font = "8px ui-monospace, monospace";
      ctx.textAlign = "right";
      for (const db of LABEL_DB) ctx.fillText(String(db), PAD.l - 9, dbToY(db) + 3);
      // ── THE GAIN-REDUCTION METER, in the axis gutter. It hangs DOWN from 0 dB on the plot's
      // OWN scale, so the bar's length and the curve's vertical squash are literally the same
      // measurement — read straight across and the meter's foot sits at the output level the
      // curve is producing. This is where a compressor's GR meter has always lived; it was a
      // number floating over the plot, jittering through every digit at 60fps and moving around
      // under the music, which is unreadable and covers the curve besides.
      {
        const mx = PAD.l - 6,
          mw = 4;
        ctx.fillStyle = "rgba(255,255,255,0.05)";
        ctx.fillRect(mx, dbToY(DB_MAX), mw, plotBottom - dbToY(DB_MAX));
        // Working-range ticks. The meter shares the plot's 60 dB axis — which is what lets you
        // read its foot straight across to the curve — but real buss compression lives in the
        // first 3-12 dB of that, about a sixth of the track. The ticks give that sixth some
        // resolution without giving the meter a second, disagreeing scale.
        ctx.fillStyle = "rgba(255,255,255,0.18)";
        for (const d of [3, 6, 12]) ctx.fillRect(mx - 2, dbToY(DB_MAX - d), 2, 1);
        // ★ SC:EXT COLOURS THE METER. The old dot said this by LEAVING the curve — a divergence
        // you could only read while audio was playing and the gap happened to be wide enough to
        // notice. But "who is driving this compressor" is a permanent fact about the patch, not
        // an event, so it belongs on the thing being driven: under EXT the reduction is coming
        // from the other deck, and the bar showing that reduction turns sidechain-cyan and stays
        // that way whether or not anything is playing.
        const meterCol = detCol;
        const yTop = dbToY(DB_MAX);
        const yNow = dbToY(clamp(DB_MAX - grSmooth, DB_MIN, DB_MAX));
        if (yNow - yTop > 0.5) {
          const g = ctx.createLinearGradient(0, yTop, 0, yNow);
          g.addColorStop(0, meterCol);
          g.addColorStop(1, `color-mix(in srgb, ${meterCol} 45%, transparent)`);
          ctx.fillStyle = g;
          ctx.fillRect(mx, yTop, mw, yNow - yTop);
        }
        // peak hold — falls slower than the bar, so a transient you'd otherwise miss leaves a
        // mark you can actually read.
        if (grPeak > 0.3) {
          ctx.fillStyle = "#fff";
          ctx.globalAlpha = 0.75;
          ctx.fillRect(mx, dbToY(clamp(DB_MAX - grPeak, DB_MIN, DB_MAX)) - 1, mw, 1.5);
          ctx.globalAlpha = 1;
        }
      }

      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(dbToX(DB_MIN), dbToY(DB_MIN));
      ctx.lineTo(dbToX(PLOT_MAX), dbToY(PLOT_MAX));
      ctx.stroke();
      ctx.setLineDash([]);

      const d0 = drag.current;
      const held = d0?.kind;
      const bendOn = hover.current === "bend" || held === "bend" || held === "ceil";
      const kneeOn = hover.current === "knee" || held === "knee";
      const ratioOn = hover.current === "ratio" || held === "ratio";
      const mkOn = hover.current === "makeup" || held === "makeup";
      // A curve, sampled per pixel across the plot (the dB scale is not linear, so even steps in
      // dB would be uneven on screen). `from`/`to` in px; `cont` continues the current path.
      const trace = (f: (db: number) => number, from = G.L, to = G.R, cont = false) => {
        const step = to >= from ? 1 : -1;
        for (let px = from, i = 0; step > 0 ? px < to : px > to; px += step, i++) {
          const y = dbToY(f(G.xToDb(px)));
          if (i === 0 && !cont) ctx.moveTo(px, y);
          else ctx.lineTo(px, y);
        }
        ctx.lineTo(to, dbToY(f(G.xToDb(to))));
      };
      const curve = (db: number) => transfer(db, cp);

      // LIMIT's ceiling can only sit between -12 and 0 dB: that lane is drawn on the diagonal, so
      // the stop is something you can see rather than something you hit.
      // And the ceiling itself is a LID across the whole plot — nothing comes out above it — so the
      // mode shows as what it is even while the ceiling is at the top and the curve is the diagonal.
      if (isLimit) {
        ctx.strokeStyle = `color-mix(in srgb, ${accent} 26%, transparent)`;
        ctx.lineWidth = 9;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(dbToX(CEIL_MIN), dbToY(CEIL_MIN));
        ctx.lineTo(dbToX(0), dbToY(0));
        ctx.stroke();
        ctx.lineCap = "butt";
        const lidY = Math.round(dbToY(cp.thresh)) + 0.5;
        ctx.fillStyle = `color-mix(in srgb, ${accent} 9%, transparent)`;
        ctx.fillRect(G.L, G.T - 3, G.R - G.L, lidY - (G.T - 3));
        ctx.strokeStyle = `color-mix(in srgb, ${accent} 70%, transparent)`;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(G.L, lidY);
        ctx.lineTo(G.bend.x, lidY);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // ── THE TIMES, top-left in the plot: lookahead · attack · release on a labelled time ruler.
      {
        const Tm = G.times;
        const { top: tt, base: tb, t0, t1, tm } = Tm;
        const tHot: TimeGrip | null = d0?.kind === "time" ? d0.g : hover.current === "look" || hover.current === "atk" || hover.current === "rel" ? hover.current : null;
        // the ruler: its line, a tick and its time at each decade, and the hit — the taller line
        ctx.fillStyle = "rgba(255,255,255,0.16)";
        ctx.fillRect(Tm.tL, Math.round(tb), t1 - Tm.tL, 1);
        ctx.font = "7px ui-monospace, monospace";
        ctx.textAlign = "center";
        for (const [ms, label] of DECADES) {
          const x = Math.round(Tm.tx(ms));
          ctx.fillStyle = "rgba(255,255,255,0.22)";
          ctx.fillRect(x, tb - 3, 1, 4);
          ctx.fillStyle = "rgba(255,255,255,0.3)";
          ctx.fillText(label, x, tb + 10);
        }
        ctx.fillStyle = "rgba(255,255,255,0.4)";
        ctx.fillRect(Math.round(t0), tt - 2, 1, tb - tt + 3);
        const gl = Tm.look.x,
          ga = Tm.tx(tm.attack);
        if (TIMES_STYLE === "fin") {
          // a thin envelope drawn to its handles: up from the lookahead to the attack, down to the release
          const yOf = (e: number) => tb - e * (tb - tt);
          const ease = (u: number) => (1 - Math.exp(-3 * clamp(u, 0, 1))) / (1 - Math.exp(-3));
          const whole = tm.attack + tm.look;
          const rising = () => {
            ctx.moveTo(gl, tb);
            for (let x = gl + 1; x < t0; x += 1) ctx.lineTo(x, yOf(ease((tm.look - ((t0 - x) / Tm.pre) * LOOK_MAX) / whole)));
            for (let x = Math.max(t0, gl + 1); x < ga; x += 1) ctx.lineTo(x, yOf(ease((Tm.xt(x) + tm.look) / whole)));
            ctx.lineTo(ga, tt);
          };
          const rel = tm.live.relDead ? tm.live.rel[1] : tm.release; // automatic: out to its slowest
          const gr2 = Tm.tx(rel);
          const falling = () => {
            for (let x = ga + 1; x < gr2; x += 1) ctx.lineTo(x, yOf(1 - ease((Tm.xt(x) - tm.attack) / (rel - tm.attack))));
            ctx.lineTo(Math.max(ga, gr2), tb);
          };
          ctx.beginPath();
          rising();
          falling();
          ctx.closePath();
          ctx.fillStyle = `color-mix(in srgb, ${accent} ${Math.round(10 + Math.min(22, grSmooth * 2))}%, transparent)`;
          ctx.fill();
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.4;
          ctx.lineJoin = "round";
          ctx.beginPath();
          rising();
          ctx.stroke();
          if (tm.live.relDead) ctx.setLineDash([2, 2.5]); // the device decides the release: no handle
          ctx.beginPath();
          ctx.moveTo(ga, tt);
          falling();
          ctx.stroke();
          ctx.setLineDash([]);
        }
        // the rail of the handle you are on: how far it goes
        if (tHot && Tm[tHot].shown) {
          ctx.fillStyle = "rgba(255,255,255,0.6)";
          ctx.fillRect(Tm[tHot].lo, Math.round(tb) - 0.5, Math.max(1, Tm[tHot].hi - Tm[tHot].lo), 2);
        }
        const hr = G.big ? 5 : 3.5;
        const dot = (g: TimeGrip, hollow: boolean) => {
          const p = Tm[g],
            on = tHot === g;
          if (!p.shown) return;
          ctx.beginPath();
          ctx.arc(p.x, p.y, on ? hr + 1.5 : hr, 0, Math.PI * 2);
          ctx.fillStyle = on ? "#fff" : hollow ? "#07090c" : accent;
          ctx.fill();
          ctx.strokeStyle = on ? "#fff" : hollow ? accent : "rgba(7,9,12,0.9)";
          ctx.lineWidth = 1.2;
          ctx.stroke();
        };
        dot("atk", false);
        dot("rel", TIMES_STYLE === "flat"); // on a bare line the two need telling apart
        {
          const on = tHot === "look",
            r = on ? hr + 2 : hr + 0.5;
          ctx.beginPath();
          ctx.moveTo(gl, tb - r);
          ctx.lineTo(gl + r, tb);
          ctx.lineTo(gl, tb + r);
          ctx.lineTo(gl - r, tb);
          ctx.closePath();
          ctx.fillStyle = on ? "#fff" : tm.look > 0 ? accent : "#07090c";
          ctx.fill();
          ctx.strokeStyle = on ? "#fff" : accent;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      }

      // ── the curve: the gain computer. Thickness + glow breathe with live GR ───────────────
      const curveW = 2 + Math.min(5, grSmooth * 0.35);
      ctx.beginPath();
      trace(curve);
      ctx.strokeStyle = accent;
      ctx.lineWidth = curveW;
      ctx.lineJoin = "round";
      ctx.shadowColor = accent;
      ctx.shadowBlur = 4 + Math.min(18, grSmooth * 1.1);
      ctx.stroke();
      ctx.shadowBlur = 0;
      // The ratio's line lights when it is the thing under the pointer — the whole of it is the
      // handle — and while it is held, a bead marks where.
      if (ratioOn && G.ratio.shown) {
        ctx.beginPath();
        trace(curve, G.bend.x, G.R);
        ctx.strokeStyle = "rgba(255,255,255,0.8)";
        ctx.lineWidth = 1.4;
        ctx.stroke();
        if (d0?.kind === "ratio" && d0.at != null && d0.at < G.R - 8) {
          ctx.beginPath();
          ctx.arc(d0.at, G.onCurve(d0.at), 3.5, 0, Math.PI * 2);
          ctx.fillStyle = "#fff";
          ctx.fill();
        }
      }

      // ── THE KNEE: the part of the curve that is rounded, drawn lighter, and a grip at each end.
      if (!isLimit) {
        if (cp.knee > 0.2) {
          ctx.beginPath();
          trace(curve, dbToX(Math.max(DB_MIN, cp.thresh - cp.knee / 2)), dbToX(Math.min(PLOT_MAX, cp.thresh + cp.knee / 2)));
          ctx.strokeStyle = kneeOn ? "#fff" : "rgba(255,255,255,0.6)";
          ctx.lineWidth = Math.max(1.3, curveW * 0.5);
          ctx.stroke();
        }
        for (const kp of [G.kneeL, G.kneeR]) {
          if (!kp.shown) continue;
          const bw = (kneeOn ? 5 : 4) + (G.big ? 2 : 0),
            bh = (kneeOn ? 17 : 13) + (G.big ? 5 : 0);
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(kp.x - bw / 2, kp.y - bh / 2, bw, bh, 2);
          else ctx.rect(kp.x - bw / 2, kp.y - bh / 2, bw, bh);
          ctx.fillStyle = kneeOn ? "#fff" : `color-mix(in srgb, ${accent} 55%, #fff 45%)`;
          ctx.fill();
          ctx.strokeStyle = "rgba(7,9,12,0.85)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }

      // RATIO's end — a hollow square, so it never reads as a second threshold.
      if (G.ratio.shown) {
        const rp = G.ratio;
        const rs = (ratioOn ? 6 : 4.5) + (G.big ? 1.5 : 0);
        ctx.fillStyle = "#07090c";
        ctx.fillRect(rp.x - rs, rp.y - rs, rs * 2, rs * 2);
        ctx.strokeStyle = ratioOn ? "#fff" : accent;
        ctx.lineWidth = ratioOn ? 1.8 : 1.4;
        ctx.strokeRect(rp.x - rs, rp.y - rs, rs * 2, rs * 2);
      }

      // The node — the threshold (in LIMIT, the ceiling), wearing the mode as its glyph.
      {
        const bp = G.bend;
        const bodyR = bendOn ? 9 : 8;
        ctx.beginPath();
        ctx.arc(bp.x, bp.y, bodyR, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(bp.x, bp.y, bodyR + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = bendOn ? "#fff" : accent;
        ctx.lineWidth = bendOn ? 1.6 : 1;
        ctx.stroke();
        drawModeGlyph(ctx, Math.round(dev.getParam("mode")), bp.x, bp.y, bodyR, "#07090c");
      }

      // ── MAKEUP, in the right gutter — a plain fader, and a lamp.
      // ★ ONE HANDLE, ONE BAR, ONE LAMP (operator, 2026-11-29: "its clumsy", then "the auto visuals
      // are still confusing me a bit"). The track is makeup's whole range with a notch at 0; the bar
      // runs from 0 to the thumb, and the thumb is all there is to drag. AUTO is the lamp above it:
      // lit or not, and nothing else on this fader changes with it — the lettered cap, the two-tone
      // bar, the live tick and the line showing auto's share were each one more thing to decode.
      // (A press on the thumb is never a tap, so a nudge cannot switch AUTO.)
      {
        const m = G.makeup;
        const autoOn = !isLimit && dev.getParam("auto") >= 0.5;
        const autoHot = hover.current === "auto" || held === "auto";
        const tw = G.big ? 6 : 4,
          tx = m.x - tw / 2;
        ctx.fillStyle = `rgba(255,255,255,${mkOn ? 0.12 : 0.07})`;
        ctx.fillRect(tx, m.top, tw, m.bot - m.top);
        ctx.fillStyle = accent;
        ctx.fillRect(tx, Math.min(m.y, m.zero), tw, Math.abs(m.y - m.zero));
        ctx.fillStyle = "rgba(255,255,255,0.5)";
        ctx.fillRect(tx - 3, Math.round(m.zero) - 0.5, tw + 6, 1);
        const cw = (G.big ? 24 : 14) + (mkOn ? 2 : 0),
          ch = (G.big ? 10 : 6) + (mkOn ? 1 : 0);
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(m.x - cw / 2, m.y - ch / 2, cw, ch, ch / 2);
        else ctx.rect(m.x - cw / 2, m.y - ch / 2, cw, ch);
        ctx.fillStyle = mkOn ? "#fff" : accent;
        ctx.fill();
        ctx.strokeStyle = "rgba(7,9,12,0.9)";
        ctx.lineWidth = 1;
        ctx.stroke();
        if (G.auto.shown) {
          const a = G.auto;
          ctx.beginPath();
          ctx.arc(a.x, a.y, a.r + (autoHot ? 0.5 : 0), 0, Math.PI * 2);
          ctx.fillStyle = autoOn ? accent : "#07090c";
          ctx.fill();
          ctx.strokeStyle = autoHot ? "#fff" : `color-mix(in srgb, ${accent} ${autoOn ? 100 : 45}%, transparent)`;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.fillStyle = autoOn ? "#07090c" : `color-mix(in srgb, ${accent} 60%, transparent)`;
          ctx.font = `800 ${G.big ? 11 : 7}px ui-sans-serif, system-ui, sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("A", a.x, a.y + 0.5);
          ctx.textBaseline = "alphabetic";
        }
      }

      // ── THE SIDECHAIN LAMP, top-left, on top of the GR meter's column. Unlit with a dot: the
      // detector hears this deck. Lit, in the sidechain's colour, with the source's glyph: it hears
      // something else. A hollow dashed ring: the mic is chosen but is not live.
      {
        const a = G.sc;
        const src = clamp(Math.round(dev.getParam("scSrc")), 0, 3);
        const on = hover.current === "sc" || held === "sc";
        const dead = src === 2 && !micReadyRef.current;
        ctx.beginPath();
        ctx.arc(a.x, a.y, a.r + (on ? 0.5 : 0), 0, Math.PI * 2);
        ctx.fillStyle = src > 0 && !dead ? SC_COLOR : "#07090c";
        ctx.fill();
        if (dead) ctx.setLineDash([2, 2]);
        ctx.strokeStyle = on ? "#fff" : src > 0 ? SC_COLOR : "rgba(255,255,255,0.35)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.setLineDash([]);
        drawScGlyph(ctx, src, a.x, a.y, a.r, src > 0 && !dead ? "#07090c" : src > 0 ? SC_COLOR : "rgba(255,255,255,0.55)");
      }

      // ── INPUT LEVEL, in the BOTTOM gutter — the x-axis mirror of the GR meter in the left
      // one. The plot's x IS input dB, so a bar growing left-to-right along that axis needs no
      // scale of its own: read up from its head to the curve and you have the output.
      //
      // ★ THIS REPLACED A LIVE DOT ON THE CURVE. A point is the twitchiest possible way to draw
      // a peak follower — it has no mass, so every block-to-block wobble is full-amplitude motion
      // across two axes at once, and the eye can't help tracking it. The information was fine;
      // the FORM was wrong. A bar moves along ONE axis, carries the same ballistics as the GR
      // meter (fast attack, slow release, slower peak hold), and reads as a level rather than as
      // something darting about. Both gutters now do the same job in the same language: y = what
      // the compressor is taking, x = what it is being given.
      {
        const my = plotBottom + 3,
          mh = narrow ? 2.5 : 3;
        ctx.fillStyle = "rgba(255,255,255,0.05)";
        ctx.fillRect(PAD.l, my, w - PAD.l - PAD.r, mh);
        const x0 = dbToX(DB_MIN);
        const xNow = dbToX(clamp(inSmooth, DB_MIN, PLOT_MAX));
        if (xNow - x0 > 0.5) {
          const g = ctx.createLinearGradient(x0, 0, xNow, 0);
          g.addColorStop(0, `color-mix(in srgb, ${detCol} 35%, transparent)`);
          g.addColorStop(1, detCol);
          ctx.fillStyle = g;
          ctx.fillRect(x0, my, xNow - x0, mh);
        }
        if (inPeak > DB_MIN + 0.5) {
          ctx.fillStyle = "#fff";
          ctx.globalAlpha = 0.7;
          ctx.fillRect(dbToX(clamp(inPeak, DB_MIN, PLOT_MAX)) - 0.75, my, 1.5, mh);
          ctx.globalAlpha = 1;
        }
      }

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      box.stop();
      try {
        dev0.input.disconnect(ownAn);
        dev0.sidechain.disconnect(keyAn);
      } catch {
        /* ignore */
      }
    };
  }, [deck, slot, accent]);

  // ── gestures ────────────────────────────────────────────────────────────────────────────
  // Everything a gesture needs, from the canvas's OWN rect and the device as it is right now —
  // the same geometry() the draw loop uses, so a handle is always where it is drawn.
  const scene = (e: { clientX: number; clientY: number }) => {
    const canvas = mainRef.current;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!canvas || !dev) return null;
    const r = canvas.getBoundingClientRect();
    const cp = curveParamsOf(dev);
    return { dev, cp, G: geometry(r.width, r.height, cp, dev.getParam("makeup"), timesOf(dev)), x: e.clientX - r.left, y: e.clientY - r.top };
  };
  type Scene = NonNullable<ReturnType<typeof scene>>;

  // ★ A GRAB REMEMBERS WHERE IT WAS PRESSED. Each drag below is "the handle is at the pointer, less
  // the offset it was picked up with", so a press never moves anything and from then on the handle
  // travels exactly as far as the pointer does. (A press on the bare line below the node has no
  // offset: it asks for the threshold THERE.)
  const grab = (s: Scene, hit: { target: Target; on: boolean }) => {
    const { G, cp, dev, x, y } = s;
    if (hit.target === "bend") {
      if (cp.limit && !hit.on && x > G.bend.x) return { kind: "ceil" as const, dy: y - G.bend.y };
      return { kind: "bend" as const, dx: hit.on ? x - G.bend.x : 0 };
    }
    if (hit.target === "ratio") {
      // Held where it was pressed (the square: at the line's end) — never so near the node that a
      // pixel is a whole ratio. The offset is to the STRAIGHT line the ratio describes, which is
      // what the drag solves for; inside a soft knee the drawn curve sits a little above it.
      const at = hit.on ? G.R : clamp(x, Math.min(G.R, G.bend.x + RATIO_MIN_LINE), G.R);
      const lineY = G.dbToY(cp.thresh + (G.xToDb(at) - cp.thresh) / cp.ratio);
      return { kind: "ratio" as const, dx: x - at, dy: y - lineY, at };
    }
    if (hit.target === "makeup") return { kind: "makeup" as const, startY: y, startMakeup: dev.getParam("makeup") };
    if (hit.target === "auto") return { kind: "auto" as const };
    if (hit.target === "sc") return { kind: "sc" as const };
    if (hit.target === "look" || hit.target === "atk" || hit.target === "rel") return { kind: "time" as const, g: hit.target, dx: hit.on ? x - G.times[hit.target].x : 0 };
    const side = hit.target === "kneeL" ? (-1 as const) : (1 as const);
    return { kind: "knee" as const, side, dx: x - (side < 0 ? G.kneeL.x : G.kneeR.x) };
  };

  const applyDrag = (e: React.PointerEvent) => {
    const d = drag.current;
    const s = scene(e);
    if (!d || !s) return;
    const { G, cp } = s;
    const x = d.vx,
      y = d.vy;
    if (d.kind === "bend") {
      const db = G.xToDb(x - d.dx);
      if (cp.limit) set("ceiling", r1(clamp(db, CEIL_MIN, 0)));
      else set("threshold", r1(clamp(db, DB_MIN, DB_MAX)));
    } else if (d.kind === "ceil") {
      set("ceiling", r1(clamp(G.yToDb(y - d.dy), CEIL_MIN, 0)));
    } else if (d.kind === "ratio") {
      if (cp.limit) return;
      // ★ THE LINE PASSES THROUGH THE POINTER. From the node, the pointer is `across` dB to the
      // right and `up` dB above the threshold: the ratio is across ÷ up, which is all a ratio ever
      // was. On or above the diagonal it is 1:1; at or under the threshold's own level it is as
      // flat as the device goes. Sideways movement counts as much as vertical — and in a plot this
      // short it is the sideways movement that has the pixels.
      d.at = clamp(x - d.dx, G.bend.x, G.R);
      const across = G.xToDb(d.at) - cp.thresh;
      const up = G.yToDb(y - d.dy) - cp.thresh;
      const ratio = up <= 0 ? RATIO_MAX : across <= up ? RATIO_MIN : clamp(across / up, RATIO_MIN, RATIO_MAX);
      set("ratio", Math.round(ratio * 100) / 100);
    } else if (d.kind === "auto" || d.kind === "sc") {
      return;
    } else if (d.kind === "time") {
      const Tm = G.times,
        tx = x - d.dx;
      if (d.g === "look") {
        // Off below a hair, then tenths of a ms — fine enough to place, coarse enough to read.
        const ms = clamp((Tm.t0 - tx) / Tm.pre, 0, 1) * LOOK_MAX;
        set("lookahead", ms < 0.3 ? 0 : Math.round(ms * 10) / 10);
      } else if (d.g === "atk") set("attack", clamp(Tm.xt(tx), Tm.tm.live.atk[0], Tm.tm.live.atk[1]));
      else set("release", clamp(Tm.xt(tx), Tm.tm.live.rel[0], Tm.tm.live.rel[1]));
    } else if (d.kind === "knee") {
      if (cp.limit) return;
      // The grip is KNEE_GRIP_R0 px outside the knee's own end: take that off, and what is left is
      // where the knee ends, in dB.
      const end = G.xToDb(x - d.dx - d.side * G.kneeR0);
      set("knee", r1(clamp(2 * d.side * (end - cp.thresh), 0, KNEE_MAX)));
    } else {
      const v = clamp(d.startMakeup + (d.startY - y) * G.makeup.dbPerPx, MAKEUP_MIN, MAKEUP_MAX);
      set("makeup", Math.abs(v) < 0.5 ? 0 : r1(v)); // 0 is a detent
    }
  };

  // ★ THE READOUT SAYS A NAME AND A NUMBER, AND NOTHING ELSE (operator, 2026-11-29: "descriptions
  // and instructions in the info indicator have to be removed, verbose and distracting"). Hovered
  // or held, it is the same line: what this is, and what it is set to.
  const report = () => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    const cp = curveParamsOf(dev);
    const d = drag.current;
    const signed = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)}`;
    const which: Hover = d ? (d.kind === "ceil" ? "bend" : d.kind === "time" ? d.g : d.kind) : hover.current;
    if (which === "bend") setHot(`${cp.limit ? "CEILING" : "THRESH"} ${cp.thresh.toFixed(1)} dB`);
    else if (which === "ratio") setHot(`RATIO ${cp.ratio.toFixed(1)}:1`);
    else if (which === "knee") setHot(`KNEE ${cp.knee.toFixed(1)} dB`);
    else if (which === "makeup") setHot(`MAKEUP ${signed(dev.getParam("makeup"))} dB${cp.auto ? `  ·  AUTO ${signed(cp.auto)}` : ""}`);
    else if (which === "auto") setHot(dev.getParam("auto") >= 0.5 ? `AUTO ON  ${signed(cp.auto)} dB` : "AUTO OFF");
    else if (which === "sc") {
      const src = clamp(Math.round(dev.getParam("scSrc")), 0, 3);
      setHot(`SIDECHAIN ${["INT", otherDeck, "MIC", "SMP"][src]}${src === 2 && !micReady ? " (off)" : ""}`);
    }
    else if (which === "look") setHot(dev.getParam("lookahead") > 0 ? `LOOKAHEAD ${dev.getParam("lookahead").toFixed(1)} ms` : "LOOKAHEAD OFF");
    else if (which === "atk") setHot(`ATTACK ${fmtAtk(timesOf(dev).attack)}`);
    else if (which === "rel") setHot(`RELEASE ${fmtRel(timesOf(dev).release)}`);
    else setHot(null);
  };

  const CURSOR: Record<string, string> = { bend: "ew-resize", knee: "ew-resize", ratio: "ns-resize", makeup: "ns-resize", auto: "pointer", sc: "pointer", look: "ew-resize", atk: "ew-resize", rel: "ew-resize" };
  const setHover = (hv: Hover) => {
    hover.current = hv;
    if (mainRef.current) mainRef.current.style.cursor = hv ? CURSOR[hv] : "";
  };

  const onDown = (e: React.PointerEvent) => {
    const undo = tapUndo.current;
    tapUndo.current = null;
    const quick = e.timeStamp - lastTap.current < 320;
    let s = scene(e);
    if (!s) return;
    let hit = pick(s.G, s.cp, s.x, s.y, e.pointerType === "touch");
    // ★ QUICK TAPS ON THE NODE KEEP STEPPING THE MODE. There are four modes and one way to reach
    // them, so tap-tap-tap is how the node gets used — and a second tap inside the double-tap
    // window used to take the first one back AND reset the threshold. On the node a tap is a tap;
    // its reset is the right-click, or a double-tap on the line beside it.
    const stepping = quick && hit?.on && ((undo?.param === "mode" && hit.target === "bend") || (undo?.param === "auto" && hit.target === "auto") || (undo?.param === "scSrc" && hit.target === "sc"));
    if (!stepping) {
      if (undo && e.timeStamp - undo.at < 320) {
        set(undo.param, undo.prev); // a double-tap: take the tap back
        s = scene(e);
        if (!s) return;
        hit = pick(s.G, s.cp, s.x, s.y, e.pointerType === "touch");
      }
      // ★ DOUBLE-TAP RESETS, AND IT IS DETECTED HERE — on POINTERDOWN, the same 320ms rule ValueCell
      // and the reverb dome use (onDoubleClick is a MOUSE event: a phone never sends one).
      if (quick) {
        lastTap.current = 0;
        drag.current = null;
        resetAt(hit?.target);
        report();
        return;
      }
    }
    lastTap.current = e.timeStamp;
    if (!hit) return;
    drag.current = { ...grab(s, hit), moved: false, x0: e.clientX, y0: e.clientY, tap: hit.on && (hit.target === "bend" || hit.target === "auto" || hit.target === "sc") ? hit.target : null, vx: s.x, vy: s.y, px: e.clientX, py: e.clientY };
    setHover(hoverOf(hit.target));
    mainRef.current?.setPointerCapture(e.pointerId);
    // A press on the bare line below the node asks for the threshold there, at once.
    if ((hit.target === "bend" && !hit.on && drag.current.kind === "bend") || (drag.current.kind === "time" && !hit.on)) {
      drag.current.moved = true;
      applyDrag(e);
    }
    report();
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (d) {
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
      const fine = e.shiftKey ? 0.2 : 1;
      d.vx += (e.clientX - d.px) * fine;
      d.vy += (e.clientY - d.py) * fine;
      d.px = e.clientX;
      d.py = e.clientY;
      d.moved = true;
      applyDrag(e);
    } else {
      const s = scene(e);
      setHover(s ? hoverOf(pick(s.G, s.cp, s.x, s.y, e.pointerType === "touch")?.target) : null);
    }
    report();
  };
  // The taps: the node steps the mode, the lamp switches auto makeup (a limiter has none).
  const tapAction = (which: "bend" | "auto" | "sc", at: number) => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    if (which === "bend") {
      const prev = dev.getParam("mode");
      tapUndo.current = { param: "mode", prev, at };
      set("mode", (Math.round(prev) + 1) % COMP_MODES.length);
    } else if (which === "sc") {
      // this deck → the other deck → the mic → the sampler
      const prev = dev.getParam("scSrc");
      tapUndo.current = { param: "scSrc", prev, at };
      set("scSrc", (Math.round(prev) + 1) % 4);
    } else if (Math.round(dev.getParam("mode")) !== 3) {
      const prev = dev.getParam("auto");
      tapUndo.current = { param: "auto", prev, at };
      set("auto", prev >= 0.5 ? 0 : 1);
    }
  };
  // ── RESET, the gesture every other control in this rack has: put the handle you are ON back to
  // its default. Away from all of them it resets the whole curve (not the makeup).
  // ★ THE DEFAULTS COME FROM THE DEVICE (paramDefault), not from numbers restated here.
  const resetAt = (target: Target | undefined) => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    const def = (id: string) => dev.paramDefault(id);
    if (target === "auto") return;
    if (target === "sc") return set("scSrc", def("scSrc")); // back to this deck's own signal
    if (target === "look") return set("lookahead", 0);
    if (target === "atk") return set("attack", def("attack"));
    if (target === "rel") return set("release", def("release"));
    if (target === "makeup") return set("makeup", def("makeup"));
    if (Math.round(dev.getParam("mode")) === 3) return set("ceiling", def("ceiling"));
    if (target === "kneeL" || target === "kneeR") return set("knee", def("knee"));
    if (target === "ratio") return set("ratio", def("ratio"));
    set("threshold", def("threshold"));
    if (target === "bend") return;
    set("ratio", def("ratio"));
    set("knee", def("knee"));
  };
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const s = scene(e);
    if (s) resetAt(pick(s.G, s.cp, s.x, s.y, false)?.target);
  };

  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    if (d && !d.moved && d.tap) tapAction(d.tap, e.timeStamp);
    drag.current = null;
    // A mouse is still over what it just let go of; a finger is not over anything.
    const s = e.type === "pointerup" && e.pointerType === "mouse" ? scene(e) : null;
    setHover(s ? hoverOf(pick(s.G, s.cp, s.x, s.y, false)?.target) : null);
    report();
    try {
      mainRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  return (
    <div className="fx-viz-row">
      {left}
      <div className="sat-viz">
        <canvas ref={mainRef} className="sat-canvas" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />
      </div>
      {children}
    </div>
  );
}
