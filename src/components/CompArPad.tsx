import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import type { Deck, CompFx } from "@htl/audio";

// LOOKAHEAD · ATTACK · RELEASE — the compressor's three times, drawn as the one thing they describe:
// what the gain does around a hit. Left to right is time. The gain is the line along the top; it
// falls to the floor (the attack), stays there, and climbs back (the release). A steep fall is a
// fast attack, a long climb a slow release — the shape IS the setting.
//
//   • the handle on the FLOOR is the attack: where the fall lands;
//   • the handle on the TOP LINE to the right is the release: where the climb finishes;
//   • the handle on the top line to the LEFT of the hit is the lookahead: how early the fall
//     starts. At 0 it sits on the hit line itself.
//
// ★ THIS REPLACED AN X/Y PAD (operator, 2026-11-29: "same limit/edge cases that make it feel clumsy
// and the feedback weird"). Attack across and release up was an arbitrary pairing of two times, with
// lookahead a third strip under it; and when a mode ignored part of a control, the dot stopped at a
// wall you could not see. Here each handle slides along its own stretch of one time line, and each
// stretch is scaled to the range THE MODE ACTUALLY USES (see liveRange), so every position does
// something and a handle's end stops are the ends of its stretch. A press anywhere takes the
// handle whose stretch it is in to that place.
//
// What a mode decides by itself is drawn, not offered: OPTO's attack is a fixed fall with no
// handle; an automatic release (OPTO always; GLUE while AUTO is on) is a band between the fastest
// and slowest climb the mode will make, wearing the same A as the makeup fader's lamp — it is the
// same switch (`auto` drives both in the worklet), and in GLUE a tap on it turns it off.

interface CompArPadProps {
  deck: Deck;
  slot: number;
  accent: string;
  set: (param: string, value: number) => void;
  setHot: (v: string | null) => void; // names the control under the pointer — see CompHead
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const logMap = (frac: number, min: number, max: number) => min * Math.pow(max / min, clamp(frac, 0, 1));
const logFrac = (v: number, min: number, max: number) => (max <= min ? 0 : Math.log(clamp(v, min, max) / min) / Math.log(max / min));

const ATTACK_MIN = 0.02,
  ATTACK_MAX = 100;
const RELEASE_MIN = 20,
  RELEASE_MAX = 3000;
const LOOK_MAX = 10; // CompFx clamps lookahead to 0..10 ms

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

type Handle = "look" | "atk" | "rel" | "auto";

/** ONE place that knows where everything is — the draw loop, the hit-test and the drags read it. */
function layout(w: number, h: number, dev: CompFx) {
  const mode = Math.round(dev.getParam("mode"));
  const live = liveRange(mode, dev.getParam("auto") >= 0.5);
  // Room for a whole handle at each end, and above and below the line it rides.
  const L = 11,
    R = w - 11;
  const inset = Math.max(8, Math.min(26, Math.round(h * 0.2)));
  const top = inset,
    floor = h - inset;
  const W = R - L;
  const xHit = L + W * 0.2; // where the hit lands; lookahead lives to its left
  const xAtkEnd = L + W * 0.5; // the slowest attack lands here
  const xRel0 = L + W * 0.56; // the release starts climbing here
  const look = clamp(dev.getParam("lookahead"), 0, LOOK_MAX);
  const xLook = xHit - (look / LOOK_MAX) * (xHit - L);
  // A dead time is placed on its FULL scale (there is nothing to stretch it for); a live one on
  // the mode's own range, so the handle's stretch is all usable.
  const aLo = live.atkDead ? ATTACK_MIN : live.atk[0],
    aHi = live.atkDead ? ATTACK_MAX : live.atk[1];
  const rLo = live.relDead ? RELEASE_MIN : live.rel[0],
    rHi = live.relDead ? RELEASE_MAX : live.rel[1];
  const attack = clamp(dev.getParam("attack"), live.atk[0], live.atk[1]);
  const release = clamp(dev.getParam("release"), live.rel[0], live.rel[1]);
  const xOfRel = (ms: number) => xRel0 + logFrac(ms, rLo, rHi) * (R - xRel0);
  const xAtk = xHit + logFrac(attack, aLo, aHi) * (xAtkEnd - xHit);
  const band: [number, number] | null = live.relDead ? [xOfRel(live.rel[0]), xOfRel(live.rel[1])] : null;
  return {
    mode,
    live,
    L,
    R,
    top,
    floor,
    xHit,
    xAtkEnd,
    xRel0,
    look,
    attack,
    release,
    aLo,
    aHi,
    rLo,
    rHi,
    pts: {
      look: { x: xLook, y: top, shown: true },
      atk: { x: xAtk, y: floor, shown: !live.atkDead },
      rel: { x: xOfRel(release), y: top, shown: !live.relDead },
      // the A on an automatic release; only GLUE's can be switched off
      auto: { x: band ? (band[0] + band[1]) / 2 : 0, y: top, shown: !!band },
    },
    band,
    autoTaps: !!band && mode === 0,
  };
}
type Lay = ReturnType<typeof layout>;

/** What a press at (x, y) takes: the nearest handle if it is close, else the handle whose stretch
 *  of the time line the press is in (`on` false: it goes there). Null where the mode decides. */
function pick(G: Lay, x: number, y: number, coarse: boolean): { h: Handle; on: boolean } | null {
  const r = coarse ? 22 : 15;
  let best: { h: Handle; d: number } | null = null;
  for (const h of ["look", "atk", "rel", "auto"] as const) {
    const p = G.pts[h];
    if (!p.shown) continue;
    const d = Math.hypot(x - p.x, y - p.y);
    if (d <= r && (!best || d < best.d)) best = { h, d };
  }
  if (best) return { h: best.h, on: true };
  if (x < G.xHit) return { h: "look", on: false };
  if (x < (G.xAtkEnd + G.xRel0) / 2) return G.pts.atk.shown ? { h: "atk", on: false } : null;
  return G.pts.rel.shown ? { h: "rel", on: false } : null;
}

export function CompArPad({ deck, slot, accent, set, setHot }: CompArPadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // `vx` is a VIRTUAL pointer x (canvas px): it moves a fifth as far as the real one while SHIFT is
  // held — the same fine mode the curve has. `dx` is the offset the handle was picked up with.
  const drag = useRef<null | { h: Handle; dx: number; vx: number; px: number; x0: number; moved: boolean; on: boolean }>(null);
  const hover = useRef<Handle | null>(null);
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
      const { top, floor, pts } = G;
      const hot = drag.current?.h ?? hover.current;
      const gr = dev.gainReduction;
      grSmooth += (gr - grSmooth) * (gr > grSmooth ? 0.5 : 0.08);

      // the hit: a faint line down the pad where the transient lands
      ctx.fillStyle = "rgba(255,255,255,0.1)";
      ctx.fillRect(Math.round(G.xHit), top - 5, 1, floor - top + 10);

      // The fall and the climb. Each starts steep and eases onto the line it is heading for — the
      // shape of a real attack and release — and with no time at all it is a straight drop.
      const fall = (to: number) => ctx.quadraticCurveTo(pts.look.x + (to - pts.look.x) * 0.3, floor, to, floor);
      const climb = (to: number) => ctx.quadraticCurveTo(G.xRel0 + (to - G.xRel0) * 0.3, top, to, top);
      const relEnd = G.band ? G.band[1] : pts.rel.x;

      // the bite: what is taken out of the gain, lit by the gain reduction actually happening
      ctx.beginPath();
      ctx.moveTo(pts.look.x, top);
      fall(pts.atk.x);
      ctx.lineTo(G.xRel0, floor);
      climb(relEnd);
      ctx.closePath();
      ctx.fillStyle = `color-mix(in srgb, ${accent} ${Math.round(9 + Math.min(26, grSmooth * 2.5))}%, transparent)`;
      ctx.fill();

      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(G.L - 11, top);
      ctx.lineTo(pts.look.x, top);
      fall(pts.atk.x);
      ctx.lineTo(G.xRel0, floor);
      if (!G.band) {
        climb(pts.rel.x);
        ctx.lineTo(w, top);
      }
      ctx.stroke();
      if (G.band) {
        // An automatic release: the fastest and the slowest climb the mode makes, and the band
        // between them. No handle — there is nothing here to set.
        ctx.beginPath();
        ctx.moveTo(G.xRel0, floor);
        climb(G.band[0]);
        ctx.lineTo(G.band[1], top);
        ctx.quadraticCurveTo(G.xRel0 + (G.band[1] - G.xRel0) * 0.3, top, G.xRel0, floor);
        ctx.fillStyle = `color-mix(in srgb, ${accent} 16%, transparent)`;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 3]);
        for (const to of G.band) {
          ctx.beginPath();
          ctx.moveTo(G.xRel0, floor);
          climb(to);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(G.band[1], top);
        ctx.lineTo(w, top);
        ctx.stroke();
      }

      // handles
      const dot = (p: { x: number; y: number }, on: boolean) => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, on ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fillStyle = on ? "#fff" : accent;
        ctx.fill();
        ctx.strokeStyle = "rgba(7,9,12,0.9)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      };
      if (pts.atk.shown) dot(pts.atk, hot === "atk");
      if (pts.rel.shown) dot(pts.rel, hot === "rel");
      {
        // lookahead: a diamond, hollow while it is off, so it never reads as a third dot
        const p = pts.look,
          on = hot === "look",
          r = on ? 6.5 : 5;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - r);
        ctx.lineTo(p.x + r, p.y);
        ctx.lineTo(p.x, p.y + r);
        ctx.lineTo(p.x - r, p.y);
        ctx.closePath();
        ctx.fillStyle = on ? "#fff" : G.look > 0 ? accent : "#07090c";
        ctx.fill();
        ctx.strokeStyle = on ? "#fff" : accent;
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }
      if (pts.auto.shown) {
        const p = pts.auto,
          on = hot === "auto" && G.autoTaps;
        ctx.beginPath();
        ctx.arc(p.x, p.y, on ? 6.5 : 6, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.strokeStyle = on ? "#fff" : "rgba(7,9,12,0.9)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = "#07090c";
        ctx.font = "800 8px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("A", p.x, p.y + 0.5);
        ctx.textBaseline = "alphabetic";
      }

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

  // The handle is at the (virtual) pointer, less the offset it was picked up with — so it travels
  // exactly as far as the pointer does, and stops where its stretch of the line ends.
  const apply = () => {
    const d = drag.current;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    const canvas = canvasRef.current;
    if (!d || !dev || !canvas || d.h === "auto") return;
    const r = canvas.getBoundingClientRect();
    const G = layout(r.width, r.height, dev);
    const x = d.vx - d.dx;
    if (d.h === "look") {
      // Off below a hair, then tenths of a ms — fine enough to place, coarse enough to read.
      const ms = clamp((G.xHit - x) / (G.xHit - G.L), 0, 1) * LOOK_MAX;
      set("lookahead", ms < 0.3 ? 0 : Math.round(ms * 10) / 10);
    } else if (d.h === "atk") {
      set("attack", logMap((x - G.xHit) / (G.xAtkEnd - G.xHit), G.aLo, G.aHi));
    } else {
      set("release", logMap((x - G.xRel0) / (G.R - G.xRel0), G.rLo, G.rHi));
    }
  };

  // The readout's middle zone: a name and a number, hovered or held — nothing else.
  const report = () => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    const h = drag.current?.h ?? hover.current;
    if (!dev || !h) return setHot(null);
    const live = liveRange(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
    if (h === "look") {
      const l = dev.getParam("lookahead");
      setHot(l > 0 ? `LOOKAHEAD ${l.toFixed(1)} ms` : "LOOKAHEAD OFF");
    } else if (h === "atk") setHot(`ATTACK ${fmtAtk(clamp(dev.getParam("attack"), live.atk[0], live.atk[1]))}`);
    else if (h === "rel") setHot(`RELEASE ${fmtRel(clamp(dev.getParam("release"), live.rel[0], live.rel[1]))}`);
    else setHot("RELEASE AUTO");
  };

  const setHover = (h: Handle | null) => {
    hover.current = h;
    if (canvasRef.current) canvasRef.current.style.cursor = !h ? "default" : h === "auto" ? "pointer" : "ew-resize";
  };

  const resetHandle = (h: Handle | undefined) => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    // The defaults are the DEVICE's (paramDefault), not numbers restated here.
    if (h === "look") return set("lookahead", 0);
    if (h === "auto") return;
    if (h !== "rel") set("attack", dev.paramDefault("attack"));
    if (h !== "atk") set("release", dev.paramDefault("release"));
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
      resetHandle(hit?.h);
      report();
      return;
    }
    lastTap.current = e.timeStamp;
    if (!hit) return;
    const p = s.G.pts[hit.h];
    drag.current = { h: hit.h, dx: hit.on ? s.x - p.x : 0, vx: s.x, px: e.clientX, x0: e.clientX, moved: !hit.on, on: hit.on };
    setHover(hit.h);
    canvasRef.current?.setPointerCapture(e.pointerId);
    if (!hit.on) apply(); // a press on the line itself: the handle goes there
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
      setHover(s ? (pick(s.G, s.x, s.y, e.pointerType === "touch")?.h ?? null) : null);
    }
    report();
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    // A tap on GLUE's A: the release is yours again (and auto makeup goes with it — one switch).
    if (d && d.h === "auto" && !d.moved && e.type === "pointerup") {
      const s = scene(e);
      if (s?.G.autoTaps) set("auto", 0);
    }
    const s = e.type === "pointerup" && e.pointerType === "mouse" ? scene(e) : null;
    setHover(s ? (pick(s.G, s.x, s.y, false)?.h ?? null) : null);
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
    resetHandle(s ? pick(s.G, s.x, s.y, false)?.h : undefined);
    report();
  };

  return <canvas ref={canvasRef} className="comp-ar-pad" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />;
}
