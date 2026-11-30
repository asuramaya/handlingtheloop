import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import { CompFx, type Deck } from "@htl/audio";

// LOOKAHEAD · ATTACK · RELEASE — three sliders, each the box's full width. The picture of what they
// do is on the transfer curve beside this box, not here (operator, 2026-11-30, after an envelope in
// sections, three columns and three wrapped lanes: "how about just sliders/handles no curve, what
// if it alters the main curve next to it instead"). What they do shows in CompViz's scrolling view
// behind the curve: the audio in, the audio out and the gain reduction, as they happen.
//
//   LOOKAHEAD  a diamond; 0 at the left, 10 ms at the right.
//   ATTACK     ▼ (the gain going down); this mode's attack range, log.
//   RELEASE    ▲ (the gain coming back); this mode's release range, log.
//
// ★ EACH MODE HAS ITS OWN RANGES (operator, same day: "adaptive range across comp modes ... there
// is not enough travel for each one to have its own proper feel"): a slider's whole width is the
// times that mode is for (RANGES below). The ticks are 1-2-5 steps, decades taller; there are no
// numbers — the readout names the value of the slider under the pointer. OPTO's attack is fixed at
// 10 ms: its track is dashed and its marker hollow, and it cannot be moved. Where the device spreads
// the release around the setting (GLUE with AUTO, OPTO), the band it wanders through is drawn on
// the release track.
//
// ★ THE SLIDERS ANSWER BACK (operator, 2026-11-30: "lets work on the sliders again to make them
// feel more feedbacky"). From the worklet's own trace (CompFx.trace), measured, not predicted:
//   • the ATTACK track glows while the compressor is pulling the gain DOWN, and the RELEASE track
//     while it is letting it back UP — brighter the faster — so the two phases can be watched
//     taking turns with the music. Lookahead has no glow of its own: it does not have a phase.
//   • where the device runs its own release (GLUE with AUTO, OPTO), a bright tick on the release
//     track marks the release it is using at this moment, inside the band it can move in.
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
}
function modeOf(mode: number, auto: boolean): Mode {
  if (mode === 1) return { atk: [0.02, 0.8], rel: [50, 1100], atkFixed: null, band: null }; // FET
  if (mode === 2) return { atk: [1, 100], rel: [150, 3000], atkFixed: 10, band: OPTO_BAND }; // OPTO
  if (mode === 3) return { atk: [0.02, 0.5], rel: [50, 1000], atkFixed: null, band: null }; // LIMIT
  return { atk: [0.1, 30], rel: [50, 1500], atkFixed: null, band: auto ? GLUE_BAND : null }; // GLUE
}
const fmtAtk = (a: number) => (a < 1 ? `${(a * 1000).toFixed(0)} µs` : `${a.toFixed(1)} ms`);
const fmtRel = (r: number) => (r >= 1000 ? `${(r / 1000).toFixed(2)} s` : `${r.toFixed(0)} ms`);
const STEPS = [0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];
const isDecade = (ms: number) => Math.abs(Math.log10(ms) - Math.round(Math.log10(ms))) < 1e-6;

export type Grip = "look" | "atk" | "rel";
const ROWS: Grip[] = ["look", "atk", "rel"];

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
  const L = big ? 14 : 12, // room for a whole marker at each end
    R = w - L;
  const rh = h / 3;
  const yOf = (row: number) => Math.round(row * rh + rh / 2) + 0.5;
  const logX = (r: [number, number]) => (ms: number) => L + (Math.log(clamp(ms, r[0], r[1]) / r[0]) / Math.log(r[1] / r[0])) * (R - L);
  const logT = (r: [number, number]) => (x: number) => r[0] * Math.exp(clamp((x - L) / (R - L), 0, 1) * Math.log(r[1] / r[0]));
  const lookX = (ms: number) => L + (clamp(ms, 0, LOOK_MAX) / LOOK_MAX) * (R - L);
  const xLook = (x: number) => clamp((x - L) / (R - L), 0, 1) * LOOK_MAX;
  return {
    m,
    big,
    look,
    attack,
    release,
    L,
    R,
    rh,
    yOf,
    lookX,
    xLook,
    atkX: logX(m.atk),
    xAtk: logT(m.atk),
    relX: logX(m.rel),
    xRel: logT(m.rel),
    grips: {
      look: { x: lookX(look), shown: true },
      atk: { x: logX(m.atk)(attack), shown: m.atkFixed === null },
      rel: { x: logX(m.rel)(release), shown: true },
    },
  };
}
type Lay = ReturnType<typeof layout>;

/** What a press takes: the slider of the row it is in (the whole row is that slider's). `on`: on
 *  the marker itself (it keeps the offset it was pressed with); otherwise the marker goes there. */
function pick(G: Lay, x: number, y: number, coarse: boolean): { g: Grip; on: boolean } | null {
  const g = ROWS[clamp(Math.floor(y / G.rh), 0, 2)];
  const p = G.grips[g];
  if (!p.shown) return null;
  return { g, on: Math.abs(x - p.x) <= (coarse || G.big ? 16 : 10) };
}

export function CompArPad({ deck, slot, accent, set, setHot }: CompArPadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // `vx` is a VIRTUAL pointer x (canvas px): it moves a fifth as far as the real one while SHIFT is
  // held — the same fine mode the curve has. `dx` is the offset the marker was picked up with.
  const drag = useRef<null | { g: Grip; dx: number; vx: number; px: number; x0: number; moved: boolean }>(null);
  const hover = useRef<Grip | null>(null);
  const lastTap = useRef(0); // double-tap reset — see onDown

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const box = watchBox(canvas); // watched, not polled — see canvasBox.ts
    let raf = 0;
    // the live activity glows (0 … 1), and where the live-release tick is drawn (px)
    let atkAct = 0,
      relAct = 0,
      relTick = -1;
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
      const mr = G.big ? 7.5 : 6.5; // marker size

      // ── what the compressor is doing now: is the gain going down (attack) or up (release), and
      // how fast — the deepest reduction of the last 4 blocks against the 4 before (~10.7 ms)
      const S = CompFx.TRACE_STRIDE,
        N = CompFx.TRACE_LEN;
      const at = (k: number, j: number) => dev.trace[((((dev.traceCount - 1 - k) % N) + N) % N) * S + j];
      let dGr = 0;
      if (dev.traceCount > 8) {
        for (let k = 0; k < 4; k++) dGr += at(k, 4) - at(k + 4, 4);
        dGr /= 4;
      }
      atkAct = Math.max(Math.min(1, Math.max(0, dGr) / 1.2), atkAct * 0.86);
      relAct = Math.max(Math.min(1, Math.max(0, -dGr) / 0.35), relAct * 0.9);
      const act: Record<Grip, number> = { look: 0, atk: m.atkFixed === null ? atkAct : 0, rel: relAct };

      for (let row = 0; row < 3; row++) {
        const g = ROWS[row];
        const y = G.yOf(row);
        const p = G.grips[g];
        const isHot = hot === g;
        const fixed = g === "atk" && !p.shown;
        if (row > 0) {
          ctx.fillStyle = "rgba(255,255,255,0.05)";
          ctx.fillRect(6, Math.round(row * G.rh), w - 12, 1);
        }
        // ticks: 1-2-5 steps, decades taller (the lookahead: every ms, 5 taller)
        const ticks: [number, boolean][] = [];
        if (g === "look") for (let ms = 1; ms < LOOK_MAX; ms++) ticks.push([G.lookX(ms), ms === 5]);
        else {
          const r = g === "atk" ? m.atk : m.rel,
            X = g === "atk" ? G.atkX : G.relX;
          for (const ms of STEPS) if (ms > r[0] * 1.001 && ms < r[1] * 0.999) ticks.push([X(ms), isDecade(ms)]);
        }
        for (const [x, tall] of ticks) {
          ctx.fillStyle = tall ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.1)";
          const th = tall ? 7 : 4;
          ctx.fillRect(Math.round(x), y - th, 1, th * 2);
        }
        // the program release's band, around the release
        if (g === "rel" && m.band) {
          const b0 = Math.max(L, G.relX(G.release * m.band[0])),
            b1 = Math.min(R, G.relX(G.release * m.band[1]));
          ctx.fillStyle = `color-mix(in srgb, ${accent} 22%, transparent)`;
          ctx.fillRect(b0, y - 5, b1 - b0, 10);
        }
        // the track, and the part of it up to the marker
        ctx.fillStyle = isHot ? "rgba(255,255,255,0.3)" : "rgba(255,255,255,0.13)";
        if (fixed) {
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = "rgba(255,255,255,0.18)";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(L, y);
          ctx.lineTo(R, y);
          ctx.stroke();
          ctx.setLineDash([]);
        } else {
          ctx.fillRect(L, y - 1, R - L, 2);
          ctx.fillStyle = `color-mix(in srgb, ${accent} ${isHot ? 90 : 65}%, transparent)`;
          ctx.fillRect(L, y - 1.5, Math.max(0, p.x - L), 3);
          // the live glow, along the filled part
          if (act[g] > 0.02) {
            ctx.save();
            ctx.shadowColor = accent;
            ctx.shadowBlur = 4 + 10 * act[g];
            ctx.fillStyle = `color-mix(in srgb, ${accent} ${Math.round(40 + 60 * act[g])}%, #fff ${Math.round(25 * act[g])}%)`;
            ctx.fillRect(L, y - 1.5 - act[g], Math.max(0, p.x - L), 3 + act[g] * 2);
            ctx.restore();
          }
        }
        // the release the device is using now, where it runs its own (only while it is working)
        if (g === "rel" && m.band && dev.traceCount > 0) {
          const live = at(0, 5),
            working = at(0, 4) > 0.3;
          if (working && live > 0) {
            const tx = clamp(G.relX(live), L, R);
            relTick = relTick < 0 ? tx : relTick + (tx - relTick) * 0.35;
            ctx.fillStyle = "rgba(255,255,255,0.85)";
            ctx.fillRect(Math.round(relTick) - 1, y - 7, 2, 14);
          } else relTick = -1;
        }

        // the marker: ◆ lookahead, ▼ attack (the gain going down), ▲ release (coming back)
        const r = isHot ? mr + 1.5 : mr;
        const x = p.x;
        ctx.beginPath();
        if (g === "look") {
          ctx.moveTo(x, y - r);
          ctx.lineTo(x + r, y);
          ctx.lineTo(x, y + r);
          ctx.lineTo(x - r, y);
        } else if (g === "atk") {
          ctx.moveTo(x - r, y - r * 0.8);
          ctx.lineTo(x + r, y - r * 0.8);
          ctx.lineTo(x, y + r * 0.9);
        } else {
          ctx.moveTo(x - r, y + r * 0.8);
          ctx.lineTo(x + r, y + r * 0.8);
          ctx.lineTo(x, y - r * 0.9);
        }
        ctx.closePath();
        if (fixed) {
          ctx.fillStyle = "#07090c";
          ctx.fill();
          ctx.strokeStyle = `color-mix(in srgb, ${accent} 60%, transparent)`;
          ctx.lineWidth = 1.3;
          ctx.stroke();
        } else {
          ctx.fillStyle = isHot ? "#fff" : g === "look" && G.look === 0 ? "#07090c" : accent;
          ctx.fill();
          ctx.strokeStyle = isHot ? "#fff" : g === "look" && G.look === 0 ? accent : "rgba(7,9,12,0.9)";
          ctx.lineWidth = 1.3;
          ctx.stroke();
        }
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

  // The marker is at the (virtual) pointer, less the offset it was picked up with — so it travels
  // exactly as far as the pointer does, and stops at its track's ends.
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

  // Hover lights a whole row, not only its marker: the row is the slider.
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
      resetGrip(hit?.g);
      report();
      return;
    }
    lastTap.current = e.timeStamp;
    if (!hit) return;
    drag.current = { g: hit.g, dx: hit.on ? s.x - s.G.grips[hit.g].x : 0, vx: s.x, px: e.clientX, x0: e.clientX, moved: !hit.on };
    setHover(hit.g);
    canvasRef.current?.setPointerCapture(e.pointerId);
    if (!hit.on) apply(); // a press on a track, off its marker: the marker goes there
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
      setHover(hit?.g ?? null);
    }
    report();
  };
  const onUp = (e: React.PointerEvent) => {
    drag.current = null;
    const s = e.type === "pointerup" && e.pointerType === "mouse" ? scene(e) : null;
    const hit = s ? pick(s.G, s.x, s.y, false) : null;
    setHover(hit?.g ?? null);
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
    resetGrip(hit?.g);
    report();
  };

  return <canvas ref={canvasRef} className="comp-ar-pad" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />;
}
