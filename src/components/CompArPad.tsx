import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import type { Deck, CompFx } from "@htl/audio";

// ATTACK/RELEASE — its own small XY pad to the LEFT of the curve, same family as NoiseViz's
// SWEEP/RES pad: X = ATTACK (log), Y = RELEASE (log, bottom-to-top monotonic — up is slower/more,
// the law every fader in the rack uses). A compressor's transfer curve has exactly one axis pair
// (input dB → output dB); ballistics have none of their own, so they get a pad of their own
// rather than crowding into the curve's or living as two more buttonoids beside it.

interface CompArPadProps {
  deck: Deck;
  slot: number;
  accent: string;
  set: (param: string, value: number) => void;
  setHot: (v: string | null) => void; // names the control under the pointer — see CompHead
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const logMap = (frac: number, min: number, max: number) => min * Math.pow(max / min, clamp(frac, 0, 1));
const logFrac = (v: number, min: number, max: number) => Math.log(clamp(v, min, max) / min) / Math.log(max / min);

const ATTACK_MIN = 0.02,
  ATTACK_MAX = 100;
const RELEASE_MIN = 20,
  RELEASE_MAX = 3000;
// ★ LOOKAHEAD IS THE PAD'S FLOOR (operator, 2026-11-29: the foot strip goes; "make it more like the
// eq where the ux and interaction is all part of the design"). It is a time too — how early the
// detector hears the peak — so it lives with attack and release: a slim strip along the pad's bottom,
// 0 (off) at the left to 10 ms at the right. Drag along it; double-tap it for off.
const LOOK_H = 12;
const LOOK_MAX = 10; // CompFx clamps lookahead to 0..10 ms

// ★ WHAT THE WORKLET ACTUALLY RUNS, PER MODE — because the pad used to let you drag controls the
// mode ignores, and say nothing. compWorklet.ts process(): FET caps the attack at 0.8 ms, LIMIT at
// 0.5 ms (and floors the release at 50 ms); OPTO fixes the attack at 10 ms and runs its own
// two-stage release (60 ms … 2.46 s, by how hard it has been working); GLUE with AUTO on runs its
// own release too (120 ms … 1.02 s, by how deep it is). So each axis has a LIVE RANGE — the part of
// it that changes the sound — or is DEAD, in which case the range is what the mode does by itself.
// The pad draws that: the unused part of an axis is shaded and the dot stops at its edge; a dead
// axis shows the band the mode moves in, and does not take a drag.
function liveRange(mode: number, auto: boolean): { atk: [number, number]; rel: [number, number]; atkDead: boolean; relDead: boolean } {
  if (mode === 1) return { atk: [ATTACK_MIN, 0.8], rel: [RELEASE_MIN, RELEASE_MAX], atkDead: false, relDead: false };
  if (mode === 2) return { atk: [10, 10], rel: [60, 2460], atkDead: true, relDead: true };
  if (mode === 3) return { atk: [ATTACK_MIN, 0.5], rel: [50, RELEASE_MAX], atkDead: false, relDead: false };
  return { atk: [ATTACK_MIN, ATTACK_MAX], rel: auto ? [120, 1020] : [RELEASE_MIN, RELEASE_MAX], atkDead: false, relDead: auto };
}
const fmtAtk = (a: number) => (a < 1 ? `${(a * 1000).toFixed(0)}µs` : `${a.toFixed(1)}ms`);
const fmtRel = (r: number) => (r >= 1000 ? `${(r / 1000).toFixed(2)}s` : `${r.toFixed(0)}ms`);

export function CompArPad({ deck, slot, accent, set, setHot }: CompArPadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragging = useRef<null | "ar" | "look">(null);
  const lastTap = useRef(0); // double-tap / double-click reset — see onDown
  const hoverLook = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    // ★ THE LOOP DOES NOT GATE ON THE DEVICE. It used to bail here when the COMP was not resolvable
    // yet — and since none of this effect's deps change when it later appears, the pad would stay
    // blank for the life of the panel. Same family as the worklet-built-too-early bug: something
    // that gives up on a dependency it was merely EARLY for, with nothing to retry it. The device
    // is re-fetched inside draw() every frame anyway, so the loop can simply skip a frame instead.

    // The box, watched rather than polled — reading canvas.clientWidth inside the loop below
    // forced a layout flush on every frame (see canvasBox.ts for the measurement).
    const box = watchBox(canvas);
    let raf = 0;
    const draw = () => {
      // Re-fetched every frame, never captured once — see CompViz's own comment on this.
      const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
      if (!dev) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = box.w;
      let h = box.h;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const attack = dev.getParam("attack");
      const release = dev.getParam("release");
      const hot = dragging.current === "ar";
      const look = dev.getParam("lookahead");
      // The XY pad is the area above the lookahead strip.
      const fullH = h;
      {
        const ly = fullH - LOOK_H;
        ctx.fillStyle = "rgba(255,255,255,0.04)";
        ctx.fillRect(0, ly, w, LOOK_H);
        ctx.fillStyle = "rgba(255,255,255,0.10)";
        ctx.fillRect(0, ly, w, 1);
        const lx = (clamp(look, 0, LOOK_MAX) / LOOK_MAX) * w;
        if (look > 0) {
          ctx.fillStyle = `color-mix(in srgb, ${accent} ${dragging.current === "look" ? 60 : 38}%, transparent)`;
          ctx.fillRect(0, ly + 1, lx, LOOK_H - 1);
        }
        ctx.fillStyle = look > 0 ? "rgba(255,255,255,0.85)" : "rgba(255,255,255,0.32)";
        ctx.font = "700 8px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(look > 0 ? `LOOK ${Number.isInteger(look) ? look : look.toFixed(1)}ms` : "LOOK OFF", w / 2, ly + LOOK_H / 2 + 0.5);
        ctx.textBaseline = "alphabetic";
      }
      h = fullH - LOOK_H;

      const live = liveRange(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
      const xOf = (ms: number) => logFrac(ms, ATTACK_MIN, ATTACK_MAX) * w;
      const yOf = (ms: number) => (1 - logFrac(ms, RELEASE_MIN, RELEASE_MAX)) * h;
      const axHi = xOf(live.atk[1]);
      const relTop = yOf(live.rel[1]),
        relBot = yOf(live.rel[0]);
      // The part of each axis this mode does not use: shaded, with its edge drawn.
      ctx.fillStyle = "rgba(0,0,0,0.45)";
      if (!live.atkDead && axHi < w - 0.5) ctx.fillRect(axHi, 0, w - axHi, h);
      if (!live.relDead && relBot < h - 0.5) ctx.fillRect(0, relBot, w, h - relBot);
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      if (!live.atkDead && axHi < w - 0.5) ctx.fillRect(Math.round(axHi), 0, 1, h);
      if (!live.relDead && relBot < h - 0.5) ctx.fillRect(0, Math.round(relBot), w, 1);
      // A dead release: the band the mode moves in by itself.
      if (live.relDead) {
        ctx.fillStyle = `color-mix(in srgb, ${accent} 11%, transparent)`;
        ctx.fillRect(0, relTop, w, relBot - relTop);
      }

      // crosshair guides to the live point — cheap, and it's what makes an X/Y pad read as two
      // independent axes instead of one dot floating in a box. The dot sits at what the mode is
      // actually running: inside the live range, or (a dead release) mid-way up the mode's own band.
      const dx = xOf(clamp(attack, live.atk[0], live.atk[1]));
      const dy = live.relDead ? (relTop + relBot) / 2 : yOf(clamp(release, live.rel[0], live.rel[1]));
      // Half-pixel snap for the 1px guides ONLY (the dot keeps its true position). A 1px stroke
      // centred on an integer coordinate straddles two device pixels and renders as a soft 2px
      // band — which at this size does not read as a thin line, it reads as a smudge.
      const gx = Math.round(dx) + 0.5;
      const gy = Math.round(dy) + 0.5;
      ctx.strokeStyle = `color-mix(in srgb, ${accent} ${hot ? 30 : 16}%, transparent)`;
      ctx.lineWidth = 1;
      if (live.atkDead) ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
      ctx.setLineDash([]);
      if (!live.relDead) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(dx, dy, hot ? 4.2 : 3.2, 0, Math.PI * 2);
      if (live.atkDead && live.relDead) {
        // nothing here to hold: the mode decides both
        ctx.strokeStyle = `color-mix(in srgb, ${accent} 60%, transparent)`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else {
        ctx.fillStyle = accent;
        ctx.shadowColor = accent;
        ctx.shadowBlur = hot ? 8 : 0;
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      ctx.fillStyle = "rgba(255,255,255,0.3)";
      // Type that scales with the pad. At its old ~40px width everything had to be 7px; now that
      // the phone layout lets it square out to 108px+, fixed 7px would just be small for no reason.
      const axisPx = Math.max(7, Math.min(11, Math.round(w / 13)));
      ctx.font = `${axisPx}px ui-sans-serif, system-ui, sans-serif`;
      // ★ ONE LABEL PER EDGE, EACH ON ITS OWN AXIS. Both used to anchor to the bottom-LEFT corner
      // at fixed 3px/9px offsets — so ATK and the rotated REL sat on top of each other there at
      // every size, which at the old ~40px width read as one smudge of letters. ATK belongs along
      // the bottom (it IS the x axis) and REL up the left (the y axis); centred on their own edges
      // they cannot collide however the pad is sized.
      ctx.textAlign = "center";
      ctx.fillText(live.atkDead ? `ATK ${fmtAtk(live.atk[0])}` : "ATK", w / 2, h - 3);
      ctx.save();
      ctx.translate(axisPx + 1, h / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(live.relDead && h > 60 ? "REL AUTO" : "REL", 0, 0);
      ctx.restore();

      if (hot && !(live.atkDead && live.relDead)) {
        const atkLabel = fmtAtk(clamp(attack, live.atk[0], live.atk[1]));
        const relLabel = live.relDead ? "auto" : fmtRel(clamp(release, live.rel[0], live.rel[1]));
        ctx.fillStyle = "rgba(255,255,255,0.9)";
        ctx.font = `800 ${Math.max(8, Math.min(13, Math.round(w / 11)))}px ui-monospace, monospace`;
        ctx.textAlign = dx < w / 2 ? "left" : "right";
        ctx.fillText(atkLabel, dx < w / 2 ? Math.min(w - 2, dx + 5) : Math.max(2, dx - 5), dy < h / 2 ? Math.min(h - 4, dy + 20) : Math.max(9, dy - 14));
        ctx.fillText(relLabel, dx < w / 2 ? Math.min(w - 2, dx + 5) : Math.max(2, dx - 5), dy < h / 2 ? Math.min(h - 4, dy + 30) : Math.max(9, dy - 4));
      }

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      box.stop();
    };
  }, [deck, slot, accent]);

  const inLook = (e: React.PointerEvent) => {
    const r = canvasRef.current?.getBoundingClientRect();
    return !!r && e.clientY - r.top >= r.height - LOOK_H;
  };
  const apply = (e: React.PointerEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    if (dragging.current === "look") {
      // Off below a hair, then tenths of a ms — fine enough to place, coarse enough to read.
      const ms = clamp(fx, 0, 1) * LOOK_MAX;
      set("lookahead", ms < 0.3 ? 0 : Math.round(ms * 10) / 10);
      return;
    }
    const fy = 1 - (e.clientY - r.top) / Math.max(1, r.height - LOOK_H);
    // Only the axes this mode listens to, and only as far as it listens: the dot stops at the edge
    // of the shaded part instead of travelling on into values that change nothing.
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    const live = liveRange(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
    if (!live.atkDead) set("attack", clamp(logMap(fx, ATTACK_MIN, ATTACK_MAX), live.atk[0], live.atk[1]));
    if (!live.relDead) set("release", clamp(logMap(fy, RELEASE_MIN, RELEASE_MAX), live.rel[0], live.rel[1]));
  };
  // The readout's middle zone: a name and a number, hovered or held — no descriptions (operator,
  // 2026-11-29). The times are the ones the mode is actually running.
  const report = () => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return setHot(null);
    if (dragging.current === "look" || (!dragging.current && hoverLook.current)) {
      const l = dev.getParam("lookahead");
      return setHot(l > 0 ? `LOOKAHEAD ${l.toFixed(1)} ms` : "LOOKAHEAD OFF");
    }
    const live = liveRange(Math.round(dev.getParam("mode")), dev.getParam("auto") >= 0.5);
    const a = clamp(dev.getParam("attack"), live.atk[0], live.atk[1]),
      r = clamp(dev.getParam("release"), live.rel[0], live.rel[1]);
    setHot(`ATK ${fmtAtk(a)}  ·  REL ${live.relDead ? "auto" : fmtRel(r)}`);
  };

  const onDown = (e: React.PointerEvent) => {
    // ★ DOUBLE-TAP / DOUBLE-CLICK RESETS, caught on POINTERDOWN — the 320ms rule ValueCell and the
    // reverb dome use. It hung off onDoubleClick before, which is a MOUSE event, so the gesture
    // did not exist on touch at all. Right-click resets too, which this pad never had: it is the
    // only draggable surface in the rack that offered no way back except by hand.
    if (e.timeStamp - lastTap.current < 320) {
      lastTap.current = 0;
      dragging.current = null;
      if (inLook(e)) set("lookahead", 0);
      else reset();
      report();
      return;
    }
    lastTap.current = e.timeStamp;
    dragging.current = inLook(e) ? "look" : "ar";
    canvasRef.current?.setPointerCapture(e.pointerId);
    apply(e);
    report();
  };
  const onMove = (e: React.PointerEvent) => {
    hoverLook.current = inLook(e);
    if (dragging.current) apply(e);
    report();
  };
  const onUp = (e: React.PointerEvent) => {
    dragging.current = null;
    setHot(null);
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  // The defaults are the DEVICE's, not numbers restated here — see CompViz's own note. They were
  // literals (10, 250) that matched CompFx's registered defs, which is the kind of agreement that
  // quietly rots the first time the device is retuned.
  const reset = () => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    set("attack", dev.paramDefault("attack"));
    set("release", dev.paramDefault("release"));
  };
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    reset();
    report();
  };

  return <canvas ref={canvasRef} className="comp-ar-pad" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp} onPointerCancel={onUp} onContextMenu={onContextMenu} />;
}
