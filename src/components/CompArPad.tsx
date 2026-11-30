import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import { curveParamsOf, transfer, SC_COLOR, PLOT_MAX } from "./CompViz";
import type { Deck, CompFx } from "@htl/audio";

// LOOKAHEAD · ATTACK · RELEASE — what one hit does to the gain, drawn as the gain itself: a line
// at 0 dB along the top that DIPS when the hit comes and climbs back after it. What you see is
// what the compressor does: across is time, down is dB of gain reduction.
//
//   ACROSS — THREE EQUAL SECTIONS, one per handle (see ROUND 3), each
//   with its own time ruler (operator,
//   2026-11-30: "make attack, release, and lookahead evenly distributed along the horizontal axis
//   so they are not crammed. relese is not even accesible as is"). On one ruler from 20 µs to 3 s
//   the three handles shared the width by their times and were often a few px apart. The sections
//   are three real moments, and the lines between them are events, not arbitrary walls:
//     • BEFORE THE HIT (0 … 10 ms, the hit at its right edge): the LOOKAHEAD diamond is where the
//       gain starts down. At 0 it sits on the hit line.
//     • THE HIT (log, 20 µs … 100 ms from its start): the gain falls to the ATTACK dot, at the
//       bottom of the dip, and stays down while the hit lasts.
//     • AFTER THE HIT (log, 20 ms … 3 s from its end): the gain climbs back to the RELEASE dot.
//   Every section's ticks are numbered, so a handle's position is its time.
//
//   DOWN — DECIBELS (operator, same day: "the vertical axis is completely useless", then, of three
//   columns that used it for the times and lost the curve: "vertical is now used but horizontal is
//   missed opportunity, the wysiwyg magic of it is lost"). The dip is as deep as the curve beside
//   this box pulls its loudest hit (+6 dB) down (threshold, ratio, knee), on a 0 … 24 dB scale, so turning
//   the threshold or ratio deepens it. The reduction happening NOW fills the dip from the top.
//
// The SAME picture, in the same square beside the curve, on a phone (fx.css). A box much wider
// than tall (some other host) still works: it only gets the wider margins and bigger handles.
//
// ★ ROUND 2 (operator, 2026-11-30, of this picture: "this is nicer, what else can we improve
// here?", then "try it" to three of the answers):
//   • EACH MODE HAS ITS OWN SHAPE (SHAPES below), because they behave differently and the picture
//     should change when the mode does: GLUE eases down and back; FET grabs almost at once and
//     lets go fast at first; OPTO falls softly and comes back in two stages, quick then a crawl;
//     LIMIT is a wall down and a smooth climb.
//   • THE DIP WEARS THE SIDECHAIN'S COLOUR while the detector listens to something other than
//     this deck (the SC tab, the meters and the head's band already do): what triggers it, and
//     what it does, in one colour.
//   • (LOOKAHEAD GOT A FIFTH OF THE WIDTH; undone in round 3.)
//
// ★ ROUND 3 (operator, 2026-11-30): the box is the same square beside the curve on a phone as on a
// desktop (fx.css; "i dont lke this split on mobile, just keep it the same layout as desktop"), and
// the three sections are equal thirds again: "these pockets are disproportionate", answered "the
// sections themselves", not the grid cells inside them.
//
// What a mode decides by itself is drawn, not offered (compWorklet.ts): OPTO's attack is fixed at
// 10 ms (the dip is drawn there, with no dot). FET caps the attack at 0.8 ms; LIMIT caps it at
// 0.5 ms and floors the release at 50 ms. The rail along the foot, lit while you hold a handle,
// ends at the cap. In GLUE with AUTO, and in OPTO, the device spreads the release around the
// setting (compWorklet scales its program release by it): the climb is dashed and the band the
// release will wander through is marked on the 0 dB line.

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
const DEPTH_MAX = 24; // the dB scale, down
// Each section's numbered ticks.
const ATK_TICKS: [number, string][] = [
  [0.1, "0.1"],
  [1, "1ms"],
  [10, "10"],
];
const REL_TICKS: [number, string][] = [
  [100, "100"],
  [1000, "1s"],
];
// The PROGRAM release's range as factors of the release setting — compWorklet.ts process().
const GLUE_BAND: [number, number] = [0.48, 4.08];
const OPTO_BAND: [number, number] = [0.1, 4.1];

// ★ WHAT THE WORKLET ACTUALLY RUNS, PER MODE (compWorklet.ts process()).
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

// The gain through one hit, PER MODE. `fall(u)`: how much of the dip is done, u = 0 … 1 from the
// hit to the attack dot. `climb(u)`: how much of the dip is left, u = 0 … 1 from the hit's end to
// the release dot. Both meet their handles exactly (fall(1) = 1, climb(0) = 1, climb(1) = 0).
const SHAPES: { fall: (u: number) => number; climb: (u: number) => number }[] = [
  // GLUE — eases down, eases back
  { fall: (u) => Math.sin((u * Math.PI) / 2), climb: (u) => Math.cos((u * Math.PI) / 2) },
  // FET — grabs: most of the dip at once; lets go fast at first
  { fall: (u) => 1 - (1 - u) ** 4, climb: (u) => (1 - u) ** 2.2 },
  // OPTO — a soft fall; back in two stages, a quick 60 % and then a slow crawl
  {
    fall: (u) => u * u * (3 - 2 * u),
    climb: (u) => (u < 0.28 ? 1 - 0.6 * Math.sin((u / 0.28) * (Math.PI / 2)) : 0.4 * (1 - (u - 0.28) / 0.72) ** 1.6),
  },
  // LIMIT — a wall down; a smooth climb
  { fall: (u) => 1 - (1 - u) ** 10, climb: (u) => (1 - u) ** 1.4 },
];

type Grip = "look" | "atk" | "rel";

let coarseMq: MediaQueryList | null | undefined;
const isCoarse = () => {
  if (coarseMq === undefined) coarseMq = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : null;
  return coarseMq?.matches ?? false;
};

/** ONE place that knows where everything is — the draw loop, the hit-test and the drags read it. */
function layout(w: number, h: number, dev: CompFx) {
  const mode = Math.round(dev.getParam("mode"));
  const live = liveRange(mode, dev.getParam("auto") >= 0.5);
  const look = clamp(dev.getParam("lookahead"), 0, LOOK_MAX);
  const attack = clamp(dev.getParam("attack"), live.atk[0], live.atk[1]);
  const release = clamp(dev.getParam("release"), live.rel[0], live.rel[1]);
  // A strip (a box much wider than tall) or a touch screen: bigger handles, and more room at the ends — the
  // left end is the screen's edge, where a phone's own back-swipe lives.
  const strip = w > h * 2.2;
  const big = strip || isCoarse();
  const edge = strip ? 12 : 5;
  const span = w - 2 * edge;
  // Three equal thirds (see ROUND 3).
  const lookW = span / 3,
    secW = span / 3;
  const pad = 6; // inside each section, so a handle never sits on the line between two
  const lookRun = lookW - 6; // the lookahead's travel: from the hit to 6 px short of the box's edge
  const aX0 = edge, // before the hit
    bX0 = edge + lookW, // the hit
    cX0 = bX0 + secW, // the hit's end
    end = w - edge;
  const lookX = (ms: number) => bX0 - (clamp(ms, 0, LOOK_MAX) / LOOK_MAX) * lookRun;
  const xLook = (x: number) => clamp((bX0 - x) / lookRun, 0, 1) * LOOK_MAX;
  const ATK_SPAN = Math.log(ATTACK_MAX / ATTACK_MIN),
    REL_SPAN = Math.log(RELEASE_MAX / RELEASE_MIN);
  const atkX = (ms: number) => bX0 + pad + (Math.log(clamp(ms, ATTACK_MIN, ATTACK_MAX) / ATTACK_MIN) / ATK_SPAN) * (secW - 2 * pad);
  const xAtk = (x: number) => ATTACK_MIN * Math.exp(clamp((x - bX0 - pad) / (secW - 2 * pad), 0, 1) * ATK_SPAN);
  const relX = (ms: number) => cX0 + pad + (Math.log(clamp(ms, RELEASE_MIN, RELEASE_MAX) / RELEASE_MIN) / REL_SPAN) * (secW - 2 * pad);
  const xRel = (x: number) => RELEASE_MIN * Math.exp(clamp((x - cX0 - pad) / (secW - 2 * pad), 0, 1) * REL_SPAN);
  // Down: the 0 dB line along the top, the numbers along the foot.
  const yTop = big ? 9 : 8,
    yBot = h - (strip ? 13 : 14);
  const yDb = (db: number) => yTop + (clamp(db, 0, DEPTH_MAX) / DEPTH_MAX) * (yBot - yTop);
  // How far the LOUDEST hit the curve beside this box shows (+6 dB in, the top of its plot) is
  // pulled down. Not a 0 dBFS hit: a limiter only takes the overshoot past its ceiling, so at 0 dB
  // in its dip was a fraction of a dB and LIMIT drew a flat line.
  const depth = clamp(PLOT_MAX - transfer(PLOT_MAX, curveParamsOf(dev)), 0, DEPTH_MAX);
  return {
    strip,
    big,
    live,
    shape: SHAPES[clamp(mode, 0, 3)],
    sc: Math.round(dev.getParam("scSrc")) > 0,
    look,
    attack,
    release,
    depth,
    secW,
    aX0,
    bX0,
    cX0,
    end,
    lookX,
    xLook,
    atkX,
    xAtk,
    relX,
    xRel,
    yTop,
    yBot,
    yDb,
    grips: {
      look: { x: lookX(look), y: yTop, shown: true, lo: lookX(LOOK_MAX), hi: lookX(0) },
      atk: { x: atkX(attack), y: yDb(depth), shown: !live.atkDead, lo: atkX(live.atk[0]), hi: atkX(live.atk[1]) },
      rel: { x: relX(release), y: yTop, shown: true, lo: relX(live.rel[0]), hi: relX(live.rel[1]) },
    },
  };
}
type Lay = ReturnType<typeof layout>;

/** What a press at x takes: the handle whose section it is in — the whole section, top to bottom,
 *  is that handle's. `on`: on the handle itself (it keeps the offset it was pressed with);
 *  otherwise the handle goes to the press. */
function pick(G: Lay, x: number, coarse: boolean): { g: Grip; on: boolean } | null {
  const g: Grip = x < G.bX0 ? "look" : x < G.cX0 ? "atk" : "rel";
  const p = G.grips[g];
  if (!p.shown) return null;
  return { g, on: Math.abs(x - p.x) <= (coarse || G.big ? 16 : 9) };
}

export function CompArPad({ deck, slot, accent, set, setHot }: CompArPadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // `vx` is a VIRTUAL pointer x (canvas px): it moves a fifth as far as the real one while SHIFT is
  // held — the same fine mode the curve has. `dx` is the offset the grip was picked up with.
  const drag = useRef<null | { g: Grip; dx: number; vx: number; px: number; x0: number; moved: boolean }>(null);
  const hover = useRef<Grip | null>(null);
  const lastTap = useRef(0); // double-tap reset — see onDown

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    // ★ THE LOOP DOES NOT GATE ON THE DEVICE: it is re-fetched inside draw() every frame, so a
    // device that appears late simply starts being drawn.
    const box = watchBox(canvas); // watched, not polled — see canvasBox.ts
    let raf = 0;
    let grSmooth = 0;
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
      const { yTop, yBot, bX0, cX0, end, live } = G;
      const hot = drag.current?.g ?? hover.current;
      const gr = dev.gainReduction;
      grSmooth += (gr - grSmooth) * (gr > grSmooth ? 0.5 : 0.08);

      // ── the scales: faint dB lines every 6 dB down; each section's time ticks, numbered along
      // the foot; the hit (strongest) and the hit's end between the sections.
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      for (const db of [6, 12, 18, 24]) ctx.fillRect(G.aX0, Math.round(G.yDb(db)), end - G.aX0, 1);
      ctx.font = "8px ui-monospace, monospace";
      ctx.textAlign = "left";
      // A number that would run into the one before it (a section a square's third wide) is left
      // off; its line stays.
      let free = 0;
      const tick = (x: number, label: string) => {
        ctx.fillStyle = "rgba(255,255,255,0.08)";
        ctx.fillRect(Math.round(x), yTop, 1, yBot - yTop);
        if (!label) return;
        const tw = ctx.measureText(label).width;
        if (x + 2 < free || x + 2 + tw > w - 2) return;
        ctx.fillStyle = "rgba(255,255,255,0.3)";
        ctx.fillText(label, Math.round(x) + 2, h - 3);
        free = x + 2 + tw + 4;
      };
      // In a narrow section only the ms and the second are numbered.
      const narrow = G.secW < 80;
      for (const [ms, l] of ATK_TICKS) tick(G.atkX(ms), narrow && ms !== 1 ? "" : l);
      for (const [ms, l] of REL_TICKS) tick(G.relX(ms), narrow && ms !== 1000 ? "" : l);
      ctx.fillStyle = "rgba(255,255,255,0.3)";
      ctx.fillRect(Math.round(bX0), 2, 1, h - 4);
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      ctx.fillRect(Math.round(cX0), 2, 1, h - 4);
      // 0 dB: the line the gain lives on
      ctx.fillStyle = "rgba(255,255,255,0.18)";
      ctx.fillRect(0, Math.round(yTop), w, 1);

      // ── the gain through one hit. Each edge is one smooth stroke between its handles.
      const yD = G.yDb(G.depth);
      const gl = G.grips.look.x,
        ga = G.atkX(G.attack),
        gr2 = G.grips.rel.x;
      // with lookahead, part of the dip is already done when the hit arrives
      const atHit = G.look > 0 ? G.look / (G.look + G.attack) : 0;
      const yAt = (e: number) => yTop + e * (yD - yTop);
      const path = () => {
        ctx.moveTo(G.aX0, yTop);
        ctx.lineTo(gl, yTop);
        for (let x = gl + 1; x < bX0; x += 1) ctx.lineTo(x, yAt(atHit * Math.sin(((x - gl) / Math.max(1, bX0 - gl)) * (Math.PI / 2))));
        ctx.lineTo(bX0, yAt(atHit));
        for (let x = bX0 + 1; x < ga; x += 1) ctx.lineTo(x, yAt(atHit + (1 - atHit) * G.shape.fall((x - bX0) / Math.max(1, ga - bX0))));
        ctx.lineTo(ga, yD);
        ctx.lineTo(cX0, yD); // down for as long as the hit lasts
      };
      const climb = () => {
        for (let x = cX0 + 1; x < gr2; x += 1) ctx.lineTo(x, yAt(G.shape.climb((x - cX0) / Math.max(1, gr2 - cX0))));
        ctx.lineTo(gr2, yTop);
        ctx.lineTo(end, yTop);
      };
      // the body of the dip, then the reduction happening now filling it from the top
      ctx.save();
      ctx.beginPath();
      path();
      climb();
      ctx.closePath();
      // the dip wears the sidechain's colour while something else is triggering it
      const body = G.sc ? SC_COLOR : accent;
      ctx.fillStyle = `color-mix(in srgb, ${body} ${G.sc ? 20 : 14}%, transparent)`;
      ctx.fill();
      ctx.clip();
      const now = G.yDb(grSmooth);
      if (now > yTop + 0.5) {
        ctx.fillStyle = `color-mix(in srgb, ${body} 40%, transparent)`;
        ctx.fillRect(0, yTop, w, now - yTop);
      }
      ctx.restore();
      // the program release's range, on the 0 dB line
      if (live.band) {
        const b0 = Math.max(cX0, G.relX(G.release * live.band[0])),
          b1 = Math.min(end, G.relX(G.release * live.band[1]));
        ctx.fillStyle = `color-mix(in srgb, ${accent} 45%, transparent)`;
        ctx.fillRect(b0, yTop - 1, b1 - b0, 3);
      }
      ctx.strokeStyle = accent;
      ctx.lineWidth = G.big ? 2.25 : 1.75;
      ctx.lineJoin = "round";
      ctx.beginPath();
      path();
      ctx.stroke();
      if (live.band) ctx.setLineDash([3, 3]); // the device moves the release around the setting
      ctx.beginPath();
      ctx.moveTo(cX0, yD);
      climb();
      ctx.stroke();
      ctx.setLineDash([]);

      // ── the rail of the handle you are on: how far it goes in this mode, along the foot
      if (hot && G.grips[hot].shown) {
        const g = G.grips[hot];
        ctx.fillStyle = "rgba(255,255,255,0.55)";
        ctx.fillRect(Math.min(g.lo, g.hi), yBot + 1, Math.max(1, Math.abs(g.hi - g.lo)), 2);
      }

      // ── the handles, on the line's own corners
      const hr = G.big ? 6.5 : 5;
      const dot = (x: number, y: number, on: boolean) => {
        ctx.beginPath();
        ctx.arc(x, y, on ? hr + 1.5 : hr, 0, Math.PI * 2);
        ctx.fillStyle = on ? "#fff" : accent;
        ctx.fill();
        ctx.strokeStyle = "rgba(7,9,12,0.9)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      };
      if (G.grips.atk.shown) dot(ga, yD, hot === "atk");
      dot(gr2, yTop, hot === "rel");
      {
        const on = hot === "look",
          r = on ? hr + 2 : hr + 0.5;
        ctx.beginPath();
        ctx.moveTo(gl, yTop - r);
        ctx.lineTo(gl + r, yTop);
        ctx.lineTo(gl, yTop + r);
        ctx.lineTo(gl - r, yTop);
        ctx.closePath();
        ctx.fillStyle = on ? "#fff" : G.look > 0 ? accent : "#07090c";
        ctx.fill();
        ctx.strokeStyle = on ? "#fff" : accent;
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      box.stop();
    };
  }, [deck, slot, accent]);

  const scene = (e: { clientX: number }) => {
    const canvas = canvasRef.current;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!canvas || !dev) return null;
    const r = canvas.getBoundingClientRect();
    return { dev, G: layout(r.width, r.height, dev), x: e.clientX - r.left };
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
    const x = d.vx - d.dx;
    if (d.g === "look") {
      // Off below a hair, then tenths of a ms — fine enough to place, coarse enough to read.
      const ms = G.xLook(x);
      set("lookahead", ms < 0.3 ? 0 : Math.round(ms * 10) / 10);
    } else if (d.g === "atk") set("attack", clamp(G.xAtk(x), G.live.atk[0], G.live.atk[1]));
    else set("release", clamp(G.xRel(x), G.live.rel[0], G.live.rel[1]));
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

  const setHover = (g: Grip | null) => {
    hover.current = g;
    if (canvasRef.current) canvasRef.current.style.cursor = g ? "ew-resize" : "default";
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
    const hit = pick(s.G, s.x, e.pointerType === "touch");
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
    drag.current = { g: hit.g, dx: hit.on ? s.x - s.G.grips[hit.g].x : 0, vx: s.x, px: e.clientX, x0: e.clientX, moved: !hit.on };
    setHover(hit.g);
    canvasRef.current?.setPointerCapture(e.pointerId);
    if (!hit.on) apply(); // a press in a section, off its handle: the handle goes there
    report();
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (d) {
      if (!d.moved && Math.abs(e.clientX - d.x0) < 4) return;
      d.vx += (e.clientX - d.px) * (e.shiftKey ? 0.2 : 1);
      d.px = e.clientX;
      d.moved = true;
      apply();
    } else {
      const s = scene(e);
      const hit = s ? pick(s.G, s.x, e.pointerType === "touch") : null;
      setHover(hit?.on ? hit.g : null); // only a grip you are ON lights
    }
    report();
  };
  const onUp = (e: React.PointerEvent) => {
    drag.current = null;
    const s = e.type === "pointerup" && e.pointerType === "mouse" ? scene(e) : null;
    const hit = s ? pick(s.G, s.x, false) : null;
    setHover(hit?.on ? hit.g : null);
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
    const hit = s ? pick(s.G, s.x, false) : null;
    resetGrip(hit?.on ? hit.g : undefined);
    report();
  };

  return <canvas ref={canvasRef} className="comp-ar-pad" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />;
}
