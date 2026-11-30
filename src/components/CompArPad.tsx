import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import type { Deck, CompFx } from "@htl/audio";

// LOOKAHEAD · ATTACK · RELEASE — the compressor's three times, on ONE TIME RULER (log, 20 µs … 3 s,
// a numbered line at every decade: 0.1, 1 ms, 10, 100, 1 s). A handle's position on the ruler IS
// its time; nothing is rescaled per mode.
//
// ★ IN THE SQUARE (desktop), THE RULER STANDS UP AND THE THREE TIMES ARE THREE COLUMNS (operator,
// 2026-11-30, of the envelope drawn along a horizontal ruler: "make attack, release, and
// lookahead evenly distributed along the horizontal axis so they are not crammed. relese is not
// even accesible as is. the vertical axis is completely useless in this case too"). Along one
// horizontal ruler the three handles shared 120 px and sat wherever their times put them, often
// a few px apart, and the box's height carried nothing. Now each time owns a third of the width
// and the whole height is its travel: a bar from the floor up to its handle, fast at the bottom,
// slow at the top, so the three heights compare at a glance (release above attack, as it should
// be). The lookahead's handle is a diamond, off below the 0.1 ms line.
//
// ON A PHONE the box is a strip under the curve (fx.css) with no height to stand a ruler in, so
// there the ruler lies down and the times are an envelope along it, each edge one smooth stroke
// between its handles.
//
// ★ THE RELEASE ALWAYS HAS A HANDLE. In GLUE with AUTO, and in OPTO, the device runs a PROGRAM
// release that used to ignore the setting, so the release had no handle at all. compWorklet now
// scales each program range by the release, so the handle moves it; the band drawn around the
// release (dashed) is the range the device will actually wander through.
//
// What a mode still decides by itself is drawn, not offered (compWorklet.ts): OPTO's attack is
// fixed at 10 ms (an outlined bar, no handle); FET caps the attack at 0.8 ms and LIMIT at 0.5 ms
// (and floors its release at 50 ms), and the handle's rail, brighter where it is live, ends there.

interface CompArPadProps {
  deck: Deck;
  slot: number;
  accent: string;
  set: (param: string, value: number) => void;
  setHot: (v: string | null) => void; // names the control under the pointer — see CompHead
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const ATTACK_MIN = 0.02,
  ATTACK_MAX = 100;
const RELEASE_MIN = 20,
  RELEASE_MAX = 3000;
const LOOK_MAX = 10; // CompFx clamps lookahead to 0..10 ms
// The ruler: from the fastest attack to the slowest release, in ms. 5.2 decades.
const T0 = ATTACK_MIN,
  T1 = RELEASE_MAX;
const SPAN = Math.log(T1 / T0);
const DECADES: [number, string][] = [
  [0.1, "0.1"],
  [1, "1ms"],
  [10, "10"],
  [100, "100"],
  [1000, "1s"],
];
// The PROGRAM release's range as factors of the release setting — compWorklet.ts process().
const GLUE_BAND: [number, number] = [0.48, 4.08];
const OPTO_BAND: [number, number] = [0.1, 4.1];

// ★ WHAT THE WORKLET ACTUALLY RUNS, PER MODE (compWorklet.ts process()). FET caps the attack at
// 0.8 ms, LIMIT at 0.5 ms (and floors the release at 50 ms); OPTO fixes the attack at 10 ms; GLUE
// with AUTO and OPTO run a program release spread around the setting (`band`).
interface Live {
  atk: [number, number];
  rel: [number, number];
  atkDead: boolean;
  band: [number, number] | null;
}
function liveRange(mode: number, auto: boolean): Live {
  if (mode === 1) return { atk: [ATTACK_MIN, 0.8], rel: [RELEASE_MIN, RELEASE_MAX], atkDead: false, band: null };
  if (mode === 2) return { atk: [10, 10], rel: [RELEASE_MIN, RELEASE_MAX], atkDead: true, band: OPTO_BAND };
  if (mode === 3) return { atk: [ATTACK_MIN, 0.5], rel: [50, RELEASE_MAX], atkDead: false, band: null };
  return { atk: [ATTACK_MIN, ATTACK_MAX], rel: [RELEASE_MIN, RELEASE_MAX], atkDead: false, band: auto ? GLUE_BAND : null };
}
const fmtAtk = (a: number) => (a < 1 ? `${(a * 1000).toFixed(0)} µs` : `${a.toFixed(1)} ms`);
const fmtRel = (r: number) => (r >= 1000 ? `${(r / 1000).toFixed(2)} s` : `${r.toFixed(0)} ms`);

type Grip = "look" | "atk" | "rel";
const GRIPS: Grip[] = ["look", "atk", "rel"];

let coarseMq: MediaQueryList | null | undefined;
const isCoarse = () => {
  if (coarseMq === undefined) coarseMq = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : null;
  return coarseMq?.matches ?? false;
};

/** ONE place that knows where everything is — the draw loop, the hit-test and the drags read it.
 *  `cols`: the square — three columns, the ruler vertical. Otherwise the strip — the ruler along x. */
function layout(w: number, h: number, dev: CompFx) {
  const mode = Math.round(dev.getParam("mode"));
  const live = liveRange(mode, dev.getParam("auto") >= 0.5);
  const look = clamp(dev.getParam("lookahead"), 0, LOOK_MAX);
  const attack = clamp(dev.getParam("attack"), live.atk[0], live.atk[1]);
  const release = clamp(dev.getParam("release"), live.rel[0], live.rel[1]);
  const cols = w <= h * 2.2;
  const big = !cols || isCoarse();

  if (cols) {
    // The ruler's numbers take a gutter on the left, like the curve's dB scale beside it.
    const gx0 = 24,
      gx1 = w - 4;
    const colW = (gx1 - gx0) / 3;
    const yTop = 10,
      yBot = h - 10;
    const ty = (ms: number) => yBot - (Math.log(clamp(ms, T0, T1) / T0) / SPAN) * (yBot - yTop);
    const yt = (y: number) => T0 * Math.exp(clamp((yBot - y) / (yBot - yTop), 0, 1) * SPAN);
    const cx = (i: number) => gx0 + colW * (i + 0.5);
    return {
      cols: true as const,
      big,
      live,
      look,
      attack,
      release,
      gx0,
      colW,
      yTop,
      yBot,
      ty,
      yt,
      grips: {
        // lookahead: off at the floor, then on the ruler from 0.1 ms
        look: { x: cx(0), y: look > 0 ? ty(look) : yBot, shown: true, lo: yBot, hi: ty(LOOK_MAX) },
        atk: { x: cx(1), y: ty(attack), shown: !live.atkDead, lo: ty(live.atk[0]), hi: ty(live.atk[1]) },
        rel: { x: cx(2), y: ty(release), shown: true, lo: ty(live.rel[0]), hi: ty(live.rel[1]) },
      },
    };
  }

  // The strip: wider grips, and more room at the ends — the left end is the screen's edge, where a
  // phone's own back-swipe lives.
  const edge = 14;
  const preW = clamp(w * 0.08, 22, 34); // the 10 ms before the hit
  const x0 = edge + preW; // the hit: t = 0, and where the log ruler starts
  const x1 = w - edge;
  const tx = (ms: number) => x0 + (Math.log(clamp(ms, T0, T1) / T0) / SPAN) * (x1 - x0);
  const xt = (x: number) => T0 * Math.exp(clamp((x - x0) / (x1 - x0), 0, 1) * SPAN);
  const top = 14,
    base = h - 8;
  return {
    cols: false as const,
    big,
    live,
    look,
    attack,
    release,
    x0,
    x1,
    preW,
    tx,
    xt,
    top,
    base,
    grips: {
      look: { x: x0 - (look / LOOK_MAX) * preW, y: base, shown: true, lo: x0 - preW, hi: x0 },
      atk: { x: tx(attack), y: top, shown: !live.atkDead, lo: tx(live.atk[0]), hi: tx(live.atk[1]) },
      // a release shorter than the attack has nowhere to be drawn but at the peak
      rel: { x: Math.max(tx(release), tx(attack)), y: base, shown: true, lo: tx(live.rel[0]), hi: tx(live.rel[1]) },
    },
  };
}
type Lay = ReturnType<typeof layout>;

/** What a press at (x, y) takes. `on`: on the handle itself (it keeps the offset it was pressed
 *  with); otherwise the handle goes to the press.
 *  Columns: the column is the handle's — its whole third of the box, top to bottom.
 *  Strip: only x matters — the nearest grip if it is close, else the one whose side of the hit the
 *  press is on. */
function pick(G: Lay, x: number, y: number, coarse: boolean): { g: Grip; on: boolean } | null {
  const r = coarse || G.big ? 18 : 11;
  if (G.cols) {
    const g = GRIPS[clamp(Math.floor((x - G.gx0) / G.colW), 0, 2)];
    const p = G.grips[g];
    if (!p.shown) return null;
    return { g, on: Math.abs(y - p.y) <= r };
  }
  let best: { g: Grip; d: number } | null = null;
  for (const g of GRIPS) {
    const p = G.grips[g];
    if (!p.shown) continue;
    const d = Math.abs(x - p.x);
    if (d <= r && (!best || d < best.d)) best = { g, d };
  }
  if (best) return { g: best.g, on: true };
  if (x < G.x0) return { g: "look", on: false };
  const a = G.grips.atk,
    rl = G.grips.rel;
  if (a.shown) return { g: Math.abs(x - a.x) <= Math.abs(x - rl.x) ? "atk" : "rel", on: false };
  return { g: "rel", on: false };
}

export function CompArPad({ deck, slot, accent, set, setHot }: CompArPadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // `vx`/`vy` is a VIRTUAL pointer (canvas px): it moves a fifth as far as the real one while SHIFT
  // is held — the same fine mode the curve has. `dx`/`dy` is the offset the grip was picked up with.
  const drag = useRef<null | { g: Grip; dx: number; dy: number; vx: number; vy: number; px: number; py: number; x0: number; y0: number; moved: boolean }>(null);
  const hover = useRef<Grip | null>(null);
  const lastTap = useRef(0); // double-tap reset — see onDown

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    // ★ THE LOOP DOES NOT GATE ON THE DEVICE: it is re-fetched inside draw() every frame, so a
    // device that appears late simply starts being drawn (an early bail here used to leave the pad
    // blank for the life of the panel).
    const box = watchBox(canvas); // watched, not polled — see canvasBox.ts
    let raf = 0;
    let grSmooth = 0;

    const handle = (x: number, y: number, on: boolean, hr: number) => {
      ctx.beginPath();
      ctx.arc(x, y, on ? hr + 1.5 : hr, 0, Math.PI * 2);
      ctx.fillStyle = on ? "#fff" : accent;
      ctx.fill();
      ctx.strokeStyle = "rgba(7,9,12,0.9)";
      ctx.lineWidth = 1.2;
      ctx.stroke();
    };
    const diamond = (x: number, y: number, on: boolean, lit: boolean, hr: number) => {
      const r = on ? hr + 2 : hr + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();
      ctx.fillStyle = on ? "#fff" : lit ? accent : "#07090c";
      ctx.fill();
      ctx.strokeStyle = on ? "#fff" : accent;
      ctx.lineWidth = 1.3;
      ctx.stroke();
    };

    const drawCols = (G: Extract<Lay, { cols: true }>, w: number, hot: Grip | null, lit: number) => {
      const { yTop, yBot, gx0, colW } = G;
      // ── the ruler, lying across all three columns: a line per decade, its number in the gutter
      ctx.font = "8px ui-monospace, monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (const [ms, label] of DECADES) {
        const y = Math.round(G.ty(ms));
        ctx.fillStyle = "rgba(255,255,255,0.1)";
        ctx.fillRect(gx0 - 2, y, w - gx0 - 2, 1);
        ctx.fillStyle = "rgba(255,255,255,0.3)";
        ctx.fillText(label, gx0 - 4, y);
      }
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.fillRect(gx0 - 2, Math.round(yBot), w - gx0 - 2, 1);
      // the column boundaries, faintly
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      for (const i of [1, 2]) ctx.fillRect(Math.round(gx0 + colW * i), yTop - 4, 1, yBot - yTop + 4);

      const bw = Math.min(G.big ? 20 : 16, colW * 0.42);
      const hr = G.big ? 6.5 : 5;
      for (const g of GRIPS) {
        const p = G.grips[g];
        const isHot = hot === g;
        // the rail, above the bar: the whole ruler, brighter where this handle can go in this mode
        // (while you are on the handle, its whole live range is lit — drawn after the bar)
        const barTop = g === "atk" && !p.shown ? G.ty(G.live.atk[0]) : p.y;
        ctx.fillStyle = "rgba(255,255,255,0.05)";
        ctx.fillRect(p.x - 1, yTop, 2, Math.max(0, barTop - yTop));
        if (Math.min(p.lo, p.hi) < barTop) {
          ctx.fillStyle = "rgba(255,255,255,0.13)";
          ctx.fillRect(p.x - 1, Math.min(p.lo, p.hi), 2, Math.min(barTop, Math.max(p.lo, p.hi)) - Math.min(p.lo, p.hi));
        }

        // the program release's range, around the release
        if (g === "rel" && G.live.band) {
          const y1 = G.ty(G.release * G.live.band[1]),
            y0 = G.ty(G.release * G.live.band[0]);
          ctx.fillStyle = `color-mix(in srgb, ${accent} 12%, transparent)`;
          ctx.fillRect(p.x - bw / 2 - 5, y1, bw + 10, y0 - y1);
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = `color-mix(in srgb, ${accent} 55%, transparent)`;
          ctx.lineWidth = 1;
          ctx.strokeRect(Math.round(p.x - bw / 2 - 5) + 0.5, Math.round(y1) + 0.5, Math.round(bw + 10), Math.round(y0 - y1));
          ctx.setLineDash([]);
        }

        // the bar: from the floor up to the time — lit by the reduction happening now
        if (yBot - barTop > 0.5) {
          if (p.shown) {
            ctx.fillStyle = `color-mix(in srgb, ${accent} ${lit}%, transparent)`;
            ctx.fillRect(p.x - bw / 2, barTop, bw, yBot - barTop);
            ctx.fillStyle = accent;
            ctx.fillRect(p.x - bw / 2, barTop - 1, bw, 2);
          } else {
            // fixed by the mode: an outline, no handle
            ctx.setLineDash([3, 3]);
            ctx.strokeStyle = `color-mix(in srgb, ${accent} 60%, transparent)`;
            ctx.lineWidth = 1;
            ctx.strokeRect(Math.round(p.x - bw / 2) + 0.5, Math.round(barTop) + 0.5, Math.round(bw), Math.round(yBot - barTop));
            ctx.setLineDash([]);
          }
        }
        if (!p.shown) continue;
        if (isHot) {
          ctx.fillStyle = "rgba(255,255,255,0.55)";
          ctx.fillRect(p.x - 1, Math.min(p.lo, p.hi), 2, Math.abs(p.lo - p.hi));
        }
        if (g === "look") diamond(p.x, p.y, isHot, G.look > 0, hr);
        else handle(p.x, p.y, isHot, hr);
      }
    };

    const drawStrip = (G: Extract<Lay, { cols: false }>, w: number, h: number, hot: Grip | null, lit: number) => {
      const { top, base, x0, live } = G;
      // ── the ruler: a tick per decade, each with its time; the hit is the strongest line
      ctx.font = "8px ui-monospace, monospace";
      ctx.textAlign = "left";
      for (const [ms, label] of DECADES) {
        const x = Math.round(G.tx(ms));
        ctx.fillStyle = "rgba(255,255,255,0.1)";
        ctx.fillRect(x, 0, 1, h);
        ctx.fillStyle = "rgba(255,255,255,0.3)";
        ctx.fillText(label, x + 3, 9);
      }
      ctx.fillStyle = "rgba(255,255,255,0.3)";
      ctx.fillRect(Math.round(x0), 0, 1, h);
      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.fillRect(0, Math.round(base), w, 1);

      // ── the shape: up from the lookahead handle to the attack handle, down to the release
      // handle, each edge one smooth stroke between its handles.
      const yOf = (e: number) => base - e * (base - top);
      const gl = G.grips.look.x,
        ga = G.tx(G.attack);
      const rising = () => {
        ctx.moveTo(gl, base);
        const run = Math.max(1, ga - gl);
        for (let x = gl + 1; x < ga; x += 1) ctx.lineTo(x, yOf(Math.sin(((x - gl) / run) * (Math.PI / 2))));
        ctx.lineTo(ga, top);
      };
      const gr2 = G.grips.rel.x;
      const falling = () => {
        const run = Math.max(1, gr2 - ga);
        for (let x = ga + 1; x < gr2; x += 1) ctx.lineTo(x, yOf(Math.cos(((x - ga) / run) * (Math.PI / 2))));
        ctx.lineTo(gr2, base);
      };
      // the program release's range, along the floor under the release
      if (live.band) {
        const b0 = G.tx(G.release * live.band[0]),
          b1 = G.tx(G.release * live.band[1]);
        ctx.fillStyle = `color-mix(in srgb, ${accent} 35%, transparent)`;
        ctx.fillRect(b0, base - 1, b1 - b0, 3);
      }
      ctx.beginPath();
      rising();
      falling();
      ctx.closePath();
      ctx.fillStyle = `color-mix(in srgb, ${accent} ${lit}%, transparent)`;
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.25;
      ctx.lineJoin = "round";
      ctx.beginPath();
      rising();
      ctx.stroke();
      if (live.band) ctx.setLineDash([3, 3]); // the device moves the release around this
      ctx.beginPath();
      ctx.moveTo(ga, top);
      falling();
      ctx.stroke();
      ctx.setLineDash([]);

      if (hot && G.grips[hot].shown) {
        const g = G.grips[hot];
        ctx.fillStyle = "rgba(255,255,255,0.55)";
        ctx.fillRect(g.lo, h - 2, Math.max(1, g.hi - g.lo), 2);
      }
      const hr = 6.5;
      if (G.grips.atk.shown) handle(G.grips.atk.x, top, hot === "atk", hr);
      handle(gr2, base, hot === "rel", hr);
      diamond(gl, base, hot === "look", G.look > 0, hr);
    };

    const draw = () => {
      const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
      if (!dev) {
        raf = requestAnimationFrame(draw);
        return;
      }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = box.w,
        h = box.h;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const G = layout(w, h, dev);
      const hot = drag.current?.g ?? hover.current;
      const gr = dev.gainReduction;
      grSmooth += (gr - grSmooth) * (gr > grSmooth ? 0.5 : 0.08);
      const lit = Math.round(16 + Math.min(26, grSmooth * 2.5)); // lit by the reduction happening now
      if (G.cols) drawCols(G, w, hot, lit);
      else drawStrip(G, w, h, hot, lit);
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      box.stop();
    };
  }, [deck, slot, accent]);

  const scene = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!canvas || !dev) return null;
    const r = canvas.getBoundingClientRect();
    return { dev, G: layout(r.width, r.height, dev), x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // The grip is at the (virtual) pointer, less the offset it was picked up with — so it travels
  // exactly as far as the pointer does, and stops where its rail ends.
  const apply = () => {
    const d = drag.current;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    const canvas = canvasRef.current;
    if (!d || !dev || !canvas) return;
    const r = canvas.getBoundingClientRect();
    const G = layout(r.width, r.height, dev);
    let ms: number;
    if (G.cols) {
      ms = G.yt(d.vy - d.dy);
      // Lookahead: off below the 0.1 ms line, then tenths of a ms.
      if (d.g === "look") return set("lookahead", ms < 0.1 ? 0 : Math.min(LOOK_MAX, Math.round(ms * 10) / 10));
    } else {
      const x = d.vx - d.dx;
      if (d.g === "look") {
        const l = clamp((G.x0 - x) / G.preW, 0, 1) * LOOK_MAX;
        return set("lookahead", l < 0.3 ? 0 : Math.round(l * 10) / 10);
      }
      ms = G.xt(x);
    }
    if (d.g === "atk") set("attack", clamp(ms, G.live.atk[0], G.live.atk[1]));
    else set("release", clamp(ms, G.live.rel[0], G.live.rel[1]));
  };

  // The readout's middle zone: a name and a number, hovered or held — nothing else.
  const report = () => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    const g = drag.current?.g ?? hover.current;
    if (!dev || !g) return setHot(null);
    const live = liveRange(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
    if (g === "look") {
      const l = dev.getParam("lookahead");
      setHot(l > 0 ? `LOOKAHEAD ${l.toFixed(1)} ms` : "LOOKAHEAD OFF");
    } else if (g === "atk") setHot(`ATTACK ${fmtAtk(clamp(dev.getParam("attack"), live.atk[0], live.atk[1]))}`);
    else setHot(`RELEASE ${fmtRel(clamp(dev.getParam("release"), live.rel[0], live.rel[1]))}`);
  };

  const setHover = (g: Grip | null, cols: boolean) => {
    hover.current = g;
    if (canvasRef.current) canvasRef.current.style.cursor = g ? (cols ? "ns-resize" : "ew-resize") : "default";
  };

  const resetGrip = (g: Grip | undefined) => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    // The defaults are the DEVICE's (paramDefault), not numbers restated here.
    if (g === "look") return set("lookahead", 0);
    if (g !== "rel") set("attack", dev.paramDefault("attack"));
    if (g !== "atk") set("release", dev.paramDefault("release"));
  };

  const onDown = (e: React.PointerEvent) => {
    const s = scene(e);
    if (!s) return;
    const hit = pick(s.G, s.x, s.y, e.pointerType === "touch");
    // DOUBLE-TAP RESETS, caught on POINTERDOWN — the 320ms rule the rest of the rack uses
    // (onDoubleClick is a mouse event; a phone never sends one).
    if (e.timeStamp - lastTap.current < 320) {
      lastTap.current = 0;
      drag.current = null;
      resetGrip(hit?.on ? hit.g : undefined);
      report();
      return;
    }
    lastTap.current = e.timeStamp;
    if (!hit) return;
    const p = s.G.grips[hit.g];
    drag.current = {
      g: hit.g,
      dx: hit.on ? s.x - p.x : 0,
      dy: hit.on ? s.y - p.y : 0,
      vx: s.x,
      vy: s.y,
      px: e.clientX,
      py: e.clientY,
      x0: e.clientX,
      y0: e.clientY,
      moved: !hit.on,
    };
    setHover(hit.g, s.G.cols);
    canvasRef.current?.setPointerCapture(e.pointerId);
    if (!hit.on) apply(); // a press on the ruler itself: the grip goes there
    report();
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (d) {
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
      const k = e.shiftKey ? 0.2 : 1;
      d.vx += (e.clientX - d.px) * k;
      d.vy += (e.clientY - d.py) * k;
      d.px = e.clientX;
      d.py = e.clientY;
      d.moved = true;
      apply();
    } else {
      const s = scene(e);
      const hit = s ? pick(s.G, s.x, s.y, e.pointerType === "touch") : null;
      setHover(hit?.on ? hit.g : null, !!s?.G.cols); // only a grip you are ON lights
    }
    report();
  };
  const onUp = (e: React.PointerEvent) => {
    drag.current = null;
    const s = e.type === "pointerup" && e.pointerType === "mouse" ? scene(e) : null;
    const hit = s ? pick(s.G, s.x, s.y, false) : null;
    setHover(hit?.on ? hit.g : null, !!s?.G.cols);
    report();
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const s = scene(e);
    const hit = s ? pick(s.G, s.x, s.y, false) : null;
    resetGrip(hit?.on ? hit.g : undefined);
    report();
  };

  return <canvas ref={canvasRef} className="comp-ar-pad" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />;
}
