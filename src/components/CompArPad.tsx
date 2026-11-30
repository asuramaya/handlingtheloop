import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import { curveParamsOf, transfer, SC_COLOR, PLOT_MAX } from "./CompViz";
import type { Deck, CompFx } from "@htl/audio";

// LOOKAHEAD · ATTACK · RELEASE — what one hit does to the gain: a line at 0 dB that DIPS when the
// hit comes and climbs back after it. Down is dB of gain reduction; across is time.
//
// ★ THREE LANES, ONE LINE (operator, 2026-11-30: "is it possible to rotate it so travel is
// horizontal for the knobs without it losing its feel? the problem is range ... there is not
// enough travel for each one to have its own proper feel", choosing stacked lanes, "but somehow
// keeping the charm of the interactive curve"). Side by side in a ~147 px box each handle had a
// third of the width, ~46 px. Now each has a LANE the box's full width, and the gain is ONE line
// that wraps from lane to lane like a line of text:
//   1. BEFORE THE HIT (0 … 10 ms, the hit at the right edge): flat at 0 dB until the LOOKAHEAD
//      diamond, then starting down; it reaches the right edge as far down as it has got.
//   2. THE HIT: carrying on from there, down to the ATTACK dot at the bottom of the dip, and held.
//   3. AFTER THE HIT: from the bottom, back up to the RELEASE dot on the 0 dB line.
// Where a lane ends, the next begins at the same level, so the three pieces read as one curve.
//
// ★ EACH MODE HAS ITS OWN RANGE (same message: "adaptive range across comp modes"). Every lane's
// ruler spans the times that mode is FOR, so each gets the whole width: FET's attack is 20 µs …
// 0.8 ms (its engine cap), GLUE's 0.1 … 30 ms; GLUE releases from 50 ms to 1.5 s, OPTO's from
// 150 ms to 3 s, and so on (RANGES). The ticks are numbered, so a position is still a time; switch
// mode and the ruler changes with it. Values are clamped to the mode's range when dragged.
//
// Kept from before: each mode draws its own shape (SHAPES: GLUE eases, FET grabs, OPTO comes back
// in two stages, LIMIT is a wall). The dip is as deep as the curve beside it pulls its loudest hit
// (+6 dB in). The reduction happening NOW fills the dip from the top, and the dip wears the
// sidechain's colour while something else is triggering it. In GLUE with AUTO, and in OPTO, the
// device spreads the release around the setting (compWorklet scales its program release by it):
// that climb is dashed, and the band it wanders through is marked on the 0 dB line. OPTO's attack
// is fixed at 10 ms: its fall is drawn there, with no dot.
//
// SIDECHAIN and AUTO are the two buttons under this box (CompSwitches).

interface CompArPadProps {
  deck: Deck;
  slot: number;
  accent: string;
  set: (param: string, value: number) => void;
  setHot: (v: string | null) => void; // names the control under the pointer — see CompHead
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const LOOK_MAX = 10; // CompFx clamps lookahead to 0..10 ms
const DEPTH_MAX = 24; // the dB scale, down, in every lane
// The PROGRAM release's range as factors of the release setting — compWorklet.ts process().
const GLUE_BAND: [number, number] = [0.48, 4.08];
const OPTO_BAND: [number, number] = [0.1, 4.1];

// ★ EACH MODE'S RANGES, in ms. Inside what the engine runs (compWorklet.ts: FET caps the attack at
// 0.8 ms, LIMIT at 0.5 ms and floors its release at 50 ms; OPTO fixes the attack at 10 ms), and
// around what each kind of compressor is used for.
interface Mode {
  atk: [number, number];
  rel: [number, number];
  atkFixed: number | null;
  band: [number, number] | null;
  fall: (u: number) => number; // how much of the dip is done, from the hit to the attack dot
  climb: (u: number) => number; // how much of the dip is left, from the hit's end to the release dot
}
function modeOf(mode: number, auto: boolean): Mode {
  if (mode === 1)
    // FET — grabs: most of the dip at once; lets go fast at first
    return { atk: [0.02, 0.8], rel: [50, 1100], atkFixed: null, band: null, fall: (u) => 1 - (1 - u) ** 4, climb: (u) => (1 - u) ** 2.2 };
  if (mode === 2)
    // OPTO — a soft fall; back in two stages, a quick 60 % and then a slow crawl
    return {
      atk: [1, 100],
      rel: [150, 3000],
      atkFixed: 10,
      band: OPTO_BAND,
      fall: (u) => u * u * (3 - 2 * u),
      climb: (u) => (u < 0.28 ? 1 - 0.6 * Math.sin((u / 0.28) * (Math.PI / 2)) : 0.4 * (1 - (u - 0.28) / 0.72) ** 1.6),
    };
  if (mode === 3)
    // LIMIT — a wall down; a smooth climb
    return { atk: [0.02, 0.5], rel: [50, 1000], atkFixed: null, band: null, fall: (u) => 1 - (1 - u) ** 10, climb: (u) => (1 - u) ** 1.4 };
  // GLUE — eases down, eases back
  return {
    atk: [0.1, 30],
    rel: [50, 1500],
    atkFixed: null,
    band: auto ? GLUE_BAND : null,
    fall: (u) => Math.sin((u * Math.PI) / 2),
    climb: (u) => Math.cos((u * Math.PI) / 2),
  };
}
const fmtAtk = (a: number) => (a < 1 ? `${(a * 1000).toFixed(0)} µs` : `${a.toFixed(1)} ms`);
const fmtRel = (r: number) => (r >= 1000 ? `${(r / 1000).toFixed(2)} s` : `${r.toFixed(0)} ms`);
// A ruler's numbers: 1-2-5 steps inside the range, written short.
const STEPS = [0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];
const tickLabel = (ms: number) => (ms < 1 ? (ms < 0.1 ? `${Math.round(ms * 1000)}µ` : `${ms}`) : ms === 1 ? "1ms" : ms >= 1000 ? `${ms / 1000}s` : `${ms}`);

type Grip = "look" | "atk" | "rel";
const LANES: Grip[] = ["look", "atk", "rel"];

let coarseMq: MediaQueryList | null | undefined;
const isCoarse = () => {
  if (coarseMq === undefined) coarseMq = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : null;
  return coarseMq?.matches ?? false;
};

/** ONE place that knows where everything is — the draw loop, the hit-test and the drags read it. */
function layout(w: number, h: number, dev: CompFx) {
  const m = modeOf(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
  const look = clamp(dev.getParam("lookahead"), 0, LOOK_MAX);
  const attack = m.atkFixed ?? clamp(dev.getParam("attack"), m.atk[0], m.atk[1]);
  const release = clamp(dev.getParam("release"), m.rel[0], m.rel[1]);
  const big = isCoarse();
  const L = big ? 10 : 8, // room for a whole handle at each end
    R = w - L;
  const lh = h / 3;
  // In each lane: its numbers in a thin band along the top, the 0 dB line under them, and
  // DEPTH_MAX dB just above the lane's foot (the rail of a held handle runs under that).
  const y0 = (lane: number) => lane * lh + 11;
  const y1 = (lane: number) => (lane + 1) * lh - 5;
  const yDb = (lane: number, db: number) => y0(lane) + (clamp(db, 0, DEPTH_MAX) / DEPTH_MAX) * (y1(lane) - y0(lane));
  const logX = (r: [number, number]) => (ms: number) => L + (Math.log(clamp(ms, r[0], r[1]) / r[0]) / Math.log(r[1] / r[0])) * (R - L);
  const logT = (r: [number, number]) => (x: number) => r[0] * Math.exp(clamp((x - L) / (R - L), 0, 1) * Math.log(r[1] / r[0]));
  const atkX = logX(m.atk),
    xAtk = logT(m.atk),
    relX = logX(m.rel),
    xRel = logT(m.rel);
  // Before the hit runs left to right INTO the hit at the right edge: 10 ms early at the left.
  const lookX = (ms: number) => R - (clamp(ms, 0, LOOK_MAX) / LOOK_MAX) * (R - L);
  const xLook = (x: number) => clamp((R - x) / (R - L), 0, 1) * LOOK_MAX;
  const depth = clamp(PLOT_MAX - transfer(PLOT_MAX, curveParamsOf(dev)), 0, DEPTH_MAX);
  return {
    m,
    big,
    sc: Math.round(dev.getParam("scSrc")) > 0,
    look,
    attack,
    release,
    depth,
    L,
    R,
    lh,
    y0,
    y1,
    yDb,
    atkX,
    xAtk,
    relX,
    xRel,
    lookX,
    xLook,
    grips: {
      look: { x: lookX(look), y: y0(0), shown: true, lo: lookX(LOOK_MAX), hi: lookX(0) },
      atk: { x: atkX(attack), y: yDb(1, depth), shown: m.atkFixed === null, lo: L, hi: R },
      rel: { x: relX(release), y: y0(2), shown: true, lo: L, hi: R },
    },
  };
}
type Lay = ReturnType<typeof layout>;

/** What a press takes: the handle of the lane it is in (the whole lane is that handle's). `on`: on
 *  the handle itself (it keeps the offset it was pressed with); otherwise the handle goes there. */
function pick(G: Lay, x: number, y: number, coarse: boolean): { g: Grip; on: boolean } | null {
  const g = LANES[clamp(Math.floor(y / G.lh), 0, 2)];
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
      const { L, R, m } = G;
      const hot = drag.current?.g ?? hover.current;
      const gr = dev.gainReduction;
      grSmooth += (gr - grSmooth) * (gr > grSmooth ? 0.5 : 0.08);
      const body = G.sc ? SC_COLOR : accent;

      // ── each lane's scale: faint dB lines, its time ticks numbered along its foot, its 0 dB line
      ctx.font = "8px ui-monospace, monospace";
      ctx.textAlign = "left";
      for (let lane = 0; lane < 3; lane++) {
        if (lane > 0) {
          ctx.fillStyle = "rgba(255,255,255,0.07)";
          ctx.fillRect(0, Math.round(lane * G.lh), w, 1);
        }
        ctx.fillStyle = "rgba(255,255,255,0.04)";
        for (const db of [12, 24]) ctx.fillRect(L, Math.round(G.yDb(lane, db)), R - L, 1);
        // Numbers in the band above the 0 dB line, each just right of its line. Whole decades are
        // placed first; a 2 or a 5 only where it does not run into one.
        const marks: [number, string, boolean][] = []; // x, label, a decade
        if (lane === 0) marks.push([G.lookX(10), "10ms", true], [G.lookX(5), "5", false]);
        else {
          const r = lane === 1 ? m.atk : m.rel,
            X = lane === 1 ? G.atkX : G.relX;
          for (const ms of STEPS) if (ms > r[0] * 1.001 && ms < r[1] * 0.999) marks.push([X(ms), tickLabel(ms), Math.abs(Math.log10(ms) - Math.round(Math.log10(ms))) < 1e-6]);
        }
        const placed: [number, number][] = [];
        const fits = (a: number, b: number) => a >= 1 && b <= w - 2 && placed.every(([p, q]) => b + 3 < p || a > q + 3);
        for (const decade of [true, false])
          for (const [x, label, d] of marks) {
            if (d !== decade) continue;
            const a = Math.round(x) + 2,
              b = a + ctx.measureText(label).width;
            if (!fits(a, b)) continue;
            placed.push([a, b]);
            ctx.fillStyle = "rgba(255,255,255,0.3)";
            ctx.fillText(label, a, lane * G.lh + 9);
          }
        for (const [x] of marks) {
          ctx.fillStyle = "rgba(255,255,255,0.07)";
          ctx.fillRect(Math.round(x), lane * G.lh + 2, 1, G.y1(lane) - lane * G.lh - 2);
        }
        ctx.fillStyle = "rgba(255,255,255,0.18)";
        ctx.fillRect(0, Math.round(G.y0(lane)), w, 1);
      }
      // the hit, at the right edge of the first lane
      ctx.fillStyle = "rgba(255,255,255,0.3)";
      ctx.fillRect(Math.round(R), 2, 1, G.lh - 4);

      // ── the gain through one hit, wrapped across the lanes
      const atHit = G.look > 0 ? G.look / (G.look + G.attack) : 0; // how far down it is at the hit
      const gl = G.grips.look.x,
        ga = G.atkX(G.attack),
        gr2 = G.grips.rel.x;
      const lanePath: ((y: (e: number) => number) => void)[] = [
        (y) => {
          ctx.moveTo(0, y(0));
          ctx.lineTo(gl, y(0));
          for (let x = gl + 1; x < R; x += 1) ctx.lineTo(x, y(atHit * Math.sin(((x - gl) / Math.max(1, R - gl)) * (Math.PI / 2))));
          ctx.lineTo(R, y(atHit));
          ctx.lineTo(w, y(atHit));
        },
        (y) => {
          ctx.moveTo(0, y(atHit));
          ctx.lineTo(L, y(atHit));
          for (let x = L + 1; x < ga; x += 1) ctx.lineTo(x, y(atHit + (1 - atHit) * m.fall((x - L) / Math.max(1, ga - L))));
          ctx.lineTo(ga, y(1));
          ctx.lineTo(w, y(1));
        },
        (y) => {
          ctx.moveTo(0, y(1));
          ctx.lineTo(L, y(1));
          for (let x = L + 1; x < gr2; x += 1) ctx.lineTo(x, y(m.climb((x - L) / Math.max(1, gr2 - L))));
          ctx.lineTo(gr2, y(0));
          ctx.lineTo(w, y(0));
        },
      ];
      for (let lane = 0; lane < 3; lane++) {
        const top = G.y0(lane);
        const yAt = (e: number) => G.yDb(lane, e * G.depth);
        ctx.save();
        ctx.beginPath();
        lanePath[lane](yAt);
        ctx.lineTo(w, top);
        ctx.lineTo(0, top);
        ctx.closePath();
        ctx.fillStyle = `color-mix(in srgb, ${body} ${G.sc ? 20 : 14}%, transparent)`;
        ctx.fill();
        ctx.clip();
        const now = G.yDb(lane, grSmooth);
        if (now > top + 0.5) {
          ctx.fillStyle = `color-mix(in srgb, ${body} 40%, transparent)`;
          ctx.fillRect(0, top, w, now - top);
        }
        ctx.restore();
        // the program release's range, on the release lane's 0 dB line
        if (lane === 2 && m.band) {
          const b0 = Math.max(L, G.relX(G.release * m.band[0])),
            b1 = Math.min(R, G.relX(G.release * m.band[1]));
          ctx.fillStyle = `color-mix(in srgb, ${accent} 45%, transparent)`;
          ctx.fillRect(b0, top - 1, b1 - b0, 3);
        }
        ctx.strokeStyle = accent;
        ctx.lineWidth = G.big ? 2.25 : 1.75;
        ctx.lineJoin = "round";
        if ((lane === 2 && m.band) || (lane === 1 && m.atkFixed !== null)) ctx.setLineDash([3, 3]); // set by the device
        ctx.beginPath();
        lanePath[lane](yAt);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // ── the rail of the handle you are on: how far it goes, along its lane's foot
      if (hot && G.grips[hot].shown) {
        const g = G.grips[hot],
          lane = LANES.indexOf(hot);
        ctx.fillStyle = "rgba(255,255,255,0.55)";
        ctx.fillRect(Math.min(g.lo, g.hi), G.y1(lane) + 1, Math.max(1, Math.abs(g.hi - g.lo)), 2);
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
      if (G.grips.atk.shown) dot(ga, G.grips.atk.y, hot === "atk");
      dot(gr2, G.grips.rel.y, hot === "rel");
      {
        const on = hot === "look",
          r = on ? hr + 2 : hr + 0.5,
          y = G.grips.look.y;
        ctx.beginPath();
        ctx.moveTo(gl, y - r);
        ctx.lineTo(gl + r, y);
        ctx.lineTo(gl, y + r);
        ctx.lineTo(gl - r, y);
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

  const scene = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!canvas || !dev) return null;
    const r = canvas.getBoundingClientRect();
    return { dev, G: layout(r.width, r.height, dev), x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // The grip is at the (virtual) pointer, less the offset it was picked up with — so it travels
  // exactly as far as the pointer does, and stops where its lane ends.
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
    } else if (d.g === "atk") set("attack", G.xAtk(x));
    else set("release", G.xRel(x));
  };

  // The readout's middle zone: a name and a number, hovered or held — nothing else.
  const report = () => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    const g = drag.current?.g ?? hover.current;
    if (!dev || !g) return setHot(null);
    const m = modeOf(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
    if (g === "look") {
      const l = dev.getParam("lookahead");
      setHot(l > 0 ? `LOOKAHEAD ${l.toFixed(1)} ms` : "LOOKAHEAD OFF");
    } else if (g === "atk") setHot(`ATTACK ${fmtAtk(m.atkFixed ?? clamp(dev.getParam("attack"), m.atk[0], m.atk[1]))}`);
    else setHot(`RELEASE ${fmtRel(clamp(dev.getParam("release"), m.rel[0], m.rel[1]))}`);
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
    drag.current = { g: hit.g, dx: hit.on ? s.x - s.G.grips[hit.g].x : 0, vx: s.x, px: e.clientX, x0: e.clientX, moved: !hit.on };
    setHover(hit.g);
    canvasRef.current?.setPointerCapture(e.pointerId);
    if (!hit.on) apply(); // a press in a lane, off its handle: the handle goes there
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
      const hit = s ? pick(s.G, s.x, s.y, e.pointerType === "touch") : null;
      setHover(hit?.on ? hit.g : null); // only a grip you are ON lights
    }
    report();
  };
  const onUp = (e: React.PointerEvent) => {
    drag.current = null;
    const s = e.type === "pointerup" && e.pointerType === "mouse" ? scene(e) : null;
    const hit = s ? pick(s.G, s.x, s.y, false) : null;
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
    const hit = s ? pick(s.G, s.x, s.y, false) : null;
    resetGrip(hit?.on ? hit.g : undefined);
    report();
  };

  return <canvas ref={canvasRef} className="comp-ar-pad" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />;
}
