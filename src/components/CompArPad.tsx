import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import type { Deck, CompFx } from "@htl/audio";

// LOOKAHEAD · ATTACK · RELEASE — the compressor's three times, on a TIME RULER. It is the sibling of
// the sidechain ribbon in the head: that one is a frequency ruler with a grip at each end of the band
// the detector hears; this one is a time ruler with a grip at each of the compressor's times.
//
//   • The ruler is logarithmic and starts at the HIT (the brighter line): 20 µs at the hit, 3 s at the
//     right edge, a numbered tick at every decade (0.1, 1 ms, 10, 100, 1 s). A grip's position IS
//     its time; there is no other scale and nothing is rescaled.
//   • The shape is the gain reduction one hit causes, and THE HANDLES ARE ITS CORNERS: it starts
//     at the lookahead handle, is fully down at the ATTACK handle (the peak), and is back to nothing
//     at the RELEASE handle (where the tail lands). Move a handle and that corner moves with it.
//   • LEFT of the hit is the time BEFORE it — 10 ms, linear — and the handle there is the lookahead:
//     how early the gain starts coming down. At 0 it sits on the hit line.
//
// ★ THE HANDLES USED TO BE BARS AT THE 63% AND 37% POINTS of a mathematically exact curve, which is
// what a time constant means and is not something anyone can see: with lookahead the rise finished
// before the hit and the attack bar stood in the middle of a plateau, attached to nothing — "better
// but this still needs work its a bit uncanny" (operator, 2026-11-29). A handle has to be ON the
// thing it moves. So the curve is drawn to its handles: up to the attack, down to the release.
//
// ★ THIS REPLACED TWO EARLIER SHAPES. An X/Y pad (attack across, release up, lookahead a strip
// under it) paired two times arbitrarily and stopped the dot at walls you could not see. Then an
// envelope with fixed sections — "still a bit alien with arbitrary line boundaries that don't really
// tell much about time" (operator, 2026-11-29): its fall and climb started and ended at fixed places
// that meant nothing, and each section was rescaled per mode, so a position was not a time. Here
// the only boundary is the hit, and every pixel to its right is a time you could read off.
//
// ★ THE SHAPE IS DRAWN ON THE RULER, NOT IN REAL TIME (operator, 2026-11-29, of the strip: "fix
// this lookahead attack release thing so there is not so much dead space"). Drawn as real time
// on a log ruler, an attack is nothing for three decades and then everything: the rise lay flat
// along the floor for half the width and the fill was a sliver. Now each edge is one smooth stroke
// between its two handles in RULER space (up from the lookahead to the attack, down from the
// attack to the release), so the shape fills the room between its handles, and the handles are
// still exactly where their times are. The lookahead's before-the-hit margin is narrower too.
//
// What a mode decides by itself is drawn, not offered (compWorklet.ts): OPTO's attack is fixed at
// 10 ms, so the rise is there with no grip; an automatic release (OPTO always; GLUE while AUTO is
// on) is drawn out to the slowest release the mode makes, with a dashed edge and no grip. Where a
// mode caps a time (FET's attack at 0.8 ms; LIMIT's at 0.5 ms, and its release from 50 ms) the
// handle's rail — drawn along the foot while you are on that handle — ends there.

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

// ★ WHAT THE WORKLET ACTUALLY RUNS, PER MODE. compWorklet.ts process(): FET caps the attack at
// 0.8 ms, LIMIT at 0.5 ms (and floors the release at 50 ms); OPTO fixes the attack at 10 ms and runs
// its own two-stage release (60 ms … 2.46 s, by how hard it has been working); GLUE with AUTO on
// runs its own release too (120 ms … 1.02 s, by how deep it is). So each time has a LIVE RANGE — the
// part of it that changes the sound — or is DEAD, in which case the range is what the mode does by
// itself.
function liveRange(mode: number, auto: boolean): { atk: [number, number]; rel: [number, number]; atkDead: boolean; relDead: boolean } {
  if (mode === 1) return { atk: [ATTACK_MIN, 0.8], rel: [RELEASE_MIN, RELEASE_MAX], atkDead: false, relDead: false };
  if (mode === 2) return { atk: [10, 10], rel: [60, 2460], atkDead: true, relDead: true };
  if (mode === 3) return { atk: [ATTACK_MIN, 0.5], rel: [50, RELEASE_MAX], atkDead: false, relDead: false };
  return { atk: [ATTACK_MIN, ATTACK_MAX], rel: auto ? [120, 1020] : [RELEASE_MIN, RELEASE_MAX], atkDead: false, relDead: auto };
}
const fmtAtk = (a: number) => (a < 1 ? `${(a * 1000).toFixed(0)} µs` : `${a.toFixed(1)} ms`);
const fmtRel = (r: number) => (r >= 1000 ? `${(r / 1000).toFixed(2)} s` : `${r.toFixed(0)} ms`);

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
  // A strip (the phone's layout) or a touch screen: wider grips, and more room at the ends — the
  // left end is the screen's edge, where a phone's own back-swipe lives.
  const big = w > h * 2.2 || isCoarse();
  const edge = big ? 14 : 7;
  const preW = clamp(w * 0.08, 22, 34); // the 10 ms before the hit
  const x0 = edge + preW; // the hit: t = 0, and where the log ruler starts
  const x1 = w - edge;
  const tx = (ms: number) => x0 + (Math.log(clamp(ms, T0, T1) / T0) / SPAN) * (x1 - x0);
  const xt = (x: number) => T0 * Math.exp(clamp((x - x0) / (x1 - x0), 0, 1) * SPAN);
  const look = clamp(dev.getParam("lookahead"), 0, LOOK_MAX);
  const attack = clamp(dev.getParam("attack"), live.atk[0], live.atk[1]);
  const release = clamp(dev.getParam("release"), live.rel[0], live.rel[1]);
  return {
    big,
    live,
    x0,
    x1,
    preW,
    tx,
    xt,
    top: big ? 14 : 15, // full gain reduction (the tick numbers sit above it)
    base: h - 8, // none, with room under it for a handle
    look,
    attack,
    release,
    grips: {
      look: { x: x0 - (look / LOOK_MAX) * preW, shown: true, lo: x0 - preW, hi: x0 },
      atk: { x: tx(attack), shown: !live.atkDead, lo: tx(live.atk[0]), hi: tx(live.atk[1]) },
      // a release shorter than the attack has nowhere to be drawn but at the peak
      rel: { x: Math.max(tx(release), tx(attack)), shown: !live.relDead, lo: tx(live.rel[0]), hi: tx(live.rel[1]) },
    },
  };
}
type Lay = ReturnType<typeof layout>;

/** What a press at x takes. Only x matters — a handle is taken from anywhere above or below it —
 *  which is what makes a short strip workable with a thumb. Nearest grip if it is close (`on`: it keeps the offset it
 *  was pressed with); otherwise the grip whose side of the hit the press is on goes there. */
function pick(G: Lay, x: number, coarse: boolean): { g: Grip; on: boolean } | null {
  const r = coarse || G.big ? 20 : 11;
  let best: { g: Grip; d: number } | null = null;
  for (const g of ["look", "atk", "rel"] as const) {
    const p = G.grips[g];
    if (!p.shown) continue;
    const d = Math.abs(x - p.x);
    if (d <= r && (!best || d < best.d)) best = { g, d };
  }
  if (best) return { g: best.g, on: true };
  if (x < G.x0) return { g: "look", on: false };
  const a = G.grips.atk,
    rl = G.grips.rel;
  if (a.shown && rl.shown) return { g: Math.abs(x - a.x) <= Math.abs(x - rl.x) ? "atk" : "rel", on: false };
  return a.shown ? { g: "atk", on: false } : rl.shown ? { g: "rel", on: false } : null;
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
    // device that appears late simply starts being drawn (an early bail here used to leave the pad
    // blank for the life of the panel).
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
      const { top, base, x0, live } = G;
      const hot = drag.current?.g ?? hover.current;
      const gr = dev.gainReduction;
      grSmooth += (gr - grSmooth) * (gr > grSmooth ? 0.5 : 0.08);

      // ── the ruler: a tick per decade, each with its time — the same small scale numbers the
      // curve's dB axis carries, because a ruler you cannot read is only a row of lines. The hit is
      // the strongest line and has no number: it is zero.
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

      // the floor the shape stands on
      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.fillRect(0, Math.round(base), w, 1);

      // ── the shape: up from the lookahead handle to the attack handle, down to the release handle,
      // each edge one smooth stroke in ruler space (see ★ above): it leaves the floor steeply and
      // rounds over at the peak, then holds and drops into the release handle.
      const yOf = (e: number) => base - e * (base - top);
      const gl = G.grips.look.x,
        ga = G.tx(G.attack);
      const rising = () => {
        ctx.moveTo(gl, base);
        const run = Math.max(1, ga - gl);
        for (let x = gl + 1; x < ga; x += 1) ctx.lineTo(x, yOf(Math.sin(((x - gl) / run) * (Math.PI / 2))));
        ctx.lineTo(ga, top);
      };
      const falling = (rel: number) => {
        const gr2 = Math.max(ga, G.tx(rel)),
          run = Math.max(1, gr2 - ga);
        for (let x = ga + 1; x < gr2; x += 1) ctx.lineTo(x, yOf(Math.cos(((x - ga) / run) * (Math.PI / 2))));
        ctx.lineTo(gr2, base);
      };
      const rel = live.relDead ? live.rel[1] : G.release; // an automatic release: out to its slowest
      const lit = Math.round(16 + Math.min(26, grSmooth * 2.5)); // lit by the reduction happening now
      ctx.beginPath();
      rising();
      falling(rel);
      ctx.closePath();
      ctx.fillStyle = `color-mix(in srgb, ${accent} ${live.relDead ? Math.round(lit * 0.6) : lit}%, transparent)`;
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = G.big ? 2.25 : 1.75;
      ctx.lineJoin = "round";
      ctx.beginPath();
      rising();
      ctx.stroke();
      // the fall — dashed when the device decides the release (there is then no handle on it)
      if (live.relDead) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(ga, top);
      falling(rel);
      ctx.stroke();
      ctx.setLineDash([]);

      // ── the rail of the handle you are on: how far it goes, along the foot
      if (hot && G.grips[hot].shown) {
        const g = G.grips[hot];
        ctx.fillStyle = "rgba(255,255,255,0.55)";
        ctx.fillRect(g.lo, h - 2, Math.max(1, g.hi - g.lo), 2);
      }

      // ── the handles, on the shape's own corners: the attack at the peak, the release where the
      // tail lands, the lookahead (a diamond, hollow while it is off) where the rise begins.
      const hr = G.big ? 6.5 : 4.5;
      const dot = (x: number, y: number, on: boolean) => {
        ctx.beginPath();
        ctx.arc(x, y, on ? hr + 1.5 : hr, 0, Math.PI * 2);
        ctx.fillStyle = on ? "#fff" : accent;
        ctx.fill();
        ctx.strokeStyle = "rgba(7,9,12,0.9)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      };
      if (G.grips.atk.shown) dot(G.grips.atk.x, top, hot === "atk");
      if (G.grips.rel.shown) dot(G.grips.rel.x, base, hot === "rel");
      {
        const on = hot === "look",
          r = on ? hr + 2 : hr + 0.5;
        ctx.beginPath();
        ctx.moveTo(gl, base - r);
        ctx.lineTo(gl + r, base);
        ctx.lineTo(gl, base + r);
        ctx.lineTo(gl - r, base);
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
      const ms = clamp((G.x0 - x) / G.preW, 0, 1) * LOOK_MAX;
      set("lookahead", ms < 0.3 ? 0 : Math.round(ms * 10) / 10);
    } else if (d.g === "atk") {
      set("attack", clamp(G.xt(x), G.live.atk[0], G.live.atk[1]));
    } else {
      set("release", clamp(G.xt(x), G.live.rel[0], G.live.rel[1]));
    }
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
    if (!hit.on) apply(); // a press on the ruler itself: the grip goes there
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
      setHover(hit?.on ? hit.g : null); // only a grip you are ON lights; the ruler does not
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
