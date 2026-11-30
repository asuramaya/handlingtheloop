import { useEffect, useRef } from "react";
import { watchBox } from "./canvasBox";
import { curveParamsOf, drawScGlyph, SC_COLOR } from "./CompViz";
import type { Deck, CompFx } from "@htl/audio";

// SIDECHAIN · AUTO — two equal buttons under the time section (operator, 2026-11-30: "sidechain
// and auto buttons should go back under this section, equal size"). They were lamps, then tabs,
// in the curve's top corners.
//
//   SIDECHAIN (left): what the detector listens to. A tap steps it: this deck → the other deck →
//   the mic → the sampler. The source's glyph and name are on the button; it is lit in the
//   sidechain's colour while the source is not this deck (the colour the meters, the head's band
//   and the time section's dip wear then too), with a dashed edge while the mic is chosen but off.
//
//   AUTO (right): auto makeup (and in GLUE, the program release). A tap switches it; lit in the
//   deck's colour while on. A limiter has none, so in LIMIT it is dimmed and does nothing.
//
// The readout names what the pointer is on, as the rest of the panel does.

interface CompSwitchesProps {
  deck: Deck;
  id: "A" | "B";
  slot: number;
  accent: string;
  micReady: boolean;
  set: (param: string, value: number) => void;
  setHot: (v: string | null) => void;
}

type Which = "sc" | "auto";
const GAP = 6;
// this deck → the other deck → the mic → the sampler
const srcName = (src: number, id: "A" | "B") => ["INT", id === "A" ? "B" : "A", "MIC", "SMP"][src];

export function CompSwitches({ deck, id, slot, accent, micReady, set, setHot }: CompSwitchesProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hover = useRef<Which | null>(null);
  const down = useRef<Which | null>(null);
  const micRef = useRef(micReady);
  micRef.current = micReady;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const box = watchBox(canvas);
    let raf = 0;
    const draw = () => {
      const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = box.w,
        h = box.h;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (dev) {
        const bw = (w - GAP) / 2;
        const button = (x: number, lit: boolean, color: string, hot: boolean, dashed: boolean, dim: boolean) => {
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(x + 0.5, 0.5, bw - 1, h - 1, 6);
          else ctx.rect(x + 0.5, 0.5, bw - 1, h - 1);
          ctx.fillStyle = lit ? color : "#07090c";
          ctx.fill();
          if (dashed) ctx.setLineDash([3, 3]);
          ctx.strokeStyle = hot && !dim ? "#fff" : lit ? color : `color-mix(in srgb, ${color} ${dim ? 20 : 45}%, transparent)`;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.setLineDash([]);
        };
        const ink = (lit: boolean, color: string, dim: boolean) => (lit ? "#07090c" : `color-mix(in srgb, ${color} ${dim ? 25 : 75}%, transparent)`);
        const font = `800 ${Math.round(Math.min(12, h * 0.4))}px ui-sans-serif, system-ui, sans-serif`;
        ctx.font = font;
        ctx.textBaseline = "middle";

        // SIDECHAIN
        const src = Math.max(0, Math.min(3, Math.round(dev.getParam("scSrc"))));
        const dead = src === 2 && !micRef.current;
        const scLit = src > 0 && !dead;
        button(0, scLit, SC_COLOR, hover.current === "sc", dead, false);
        const label = srcName(src, id);
        const r = Math.min(9, h * 0.3);
        const tw = ctx.measureText(label).width;
        const cx = bw / 2 - (r * 2 + 5 + tw) / 2;
        drawScGlyph(ctx, src, cx + r, h / 2, r, ink(scLit, SC_COLOR, false));
        ctx.fillStyle = ink(scLit, SC_COLOR, false);
        ctx.textAlign = "left";
        ctx.fillText(label, cx + r * 2 + 5, h / 2 + 0.5);

        // AUTO
        const limit = Math.round(dev.getParam("mode")) === 3;
        const autoOn = !limit && dev.getParam("auto") >= 0.5;
        button(bw + GAP, autoOn, accent, hover.current === "auto", false, limit);
        ctx.fillStyle = ink(autoOn, accent, limit);
        ctx.textAlign = "center";
        ctx.fillText("AUTO", bw + GAP + bw / 2, h / 2 + 0.5);
        ctx.textBaseline = "alphabetic";
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      box.stop();
    };
  }, [deck, slot, accent, id]);

  const at = (e: React.PointerEvent): Which | null => {
    const c = canvasRef.current;
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return e.clientX - r.left < r.width / 2 ? "sc" : "auto";
  };
  const report = (which: Which | null) => {
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev || !which) return setHot(null);
    if (which === "sc") {
      const src = Math.max(0, Math.min(3, Math.round(dev.getParam("scSrc"))));
      return setHot(`SIDECHAIN ${srcName(src, id)}${src === 2 && !micRef.current ? " (off)" : ""}`);
    }
    if (Math.round(dev.getParam("mode")) === 3) return setHot("AUTO OFF");
    const a = curveParamsOf(dev).auto;
    setHot(dev.getParam("auto") >= 0.5 ? `AUTO ON  ${a > 0 ? "+" : ""}${a.toFixed(1)} dB` : "AUTO OFF");
  };
  const setHover = (w: Which | null) => {
    hover.current = w;
    if (canvasRef.current) canvasRef.current.style.cursor = w ? "pointer" : "default";
  };

  const onDown = (e: React.PointerEvent) => {
    down.current = at(e);
    canvasRef.current?.setPointerCapture(e.pointerId);
  };
  const onUp = (e: React.PointerEvent) => {
    const w = at(e);
    const was = down.current;
    down.current = null;
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!was || w !== was) return;
    const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
    if (!dev) return;
    if (w === "sc") set("scSrc", (Math.round(dev.getParam("scSrc")) + 1) % 4);
    else if (Math.round(dev.getParam("mode")) !== 3) set("auto", dev.getParam("auto") >= 0.5 ? 0 : 1);
    report(w);
  };
  const onMove = (e: React.PointerEvent) => {
    const w = at(e);
    setHover(w);
    report(w);
  };
  const onLeave = () => {
    down.current = null;
    setHover(null);
    report(null);
  };

  return <canvas ref={canvasRef} className="comp-switches" onPointerDown={onDown} onPointerUp={onUp} onPointerMove={onMove} onPointerLeave={onLeave} onPointerCancel={onLeave} />;
}
