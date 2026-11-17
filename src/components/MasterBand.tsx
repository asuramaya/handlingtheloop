import { useEffect, useRef } from "react";
import type { AudioEngine } from "@htl/audio";

// ★ THE MASTER IS A HAIRLINE ACROSS THE WHOLE BOARD, sitting directly above the crossfader inside
// its own row. It costs no line of its own and — crucially — it does not FLANK the fader, so the
// fader keeps its full width and its centre on the deck seam at every screen size.
//
// It is also simply a better master meter than the 130px pill it replaces: a wide, thin level bar
// with the limiter biting in from the right is what a master looks like on real gear, and at board
// width it has the resolution to show a mix breathing rather than a lump moving.
//
// Three signals, deliberately separated so they never fight (the direct-manipulation rule):
//   • the FILL from the left  — live output level
//   • a TICK                  — the volume you set
//   • a RED BITE from the right — gain reduction, the ceiling working
// Level and GR are written straight to the DOM on one rAF; only the tick goes through React, and
// only when you move it.
//
// ★ IT DOES NOT JUMP TO WHERE YOU CLICKED. Every other fader here is an <input type=range>, which
// means a click on the track teleports the value — fine for a crossfader, unacceptable for the
// MASTER, where a stray click near the left end silences the room mid-set. So this is a RELATIVE
// drag: the value moves by how far you moved, from wherever it was. A click that does not move does
// nothing at all.
const FLOOR_DB = -60;
const DECAY = 1.1; // per-frame fall (instant attack, slow decay — VU ballistics)
const GR_FULL_DB = 12;
// ★ THE METER EXISTED AND ITS SCALE HID THE ONE THING IT WAS ASKED TO SHOW. The operator ruled that
// the master limiter's gain reduction be SURFACED (their reasoning: their ears are relative to
// speakers and to how loudly a track was mastered, so the CONDITION is the objective part). It was
// already surfaced — here, rAF-driven, since before the ruling. What nobody checked is the RANGE.
//
// The reported phenomenon is the cross-deck punch, measured at 1.88 dB hot and 0.00 dB at mid mix
// (489901b3). Linear against a 12 dB full scale, 1.88 dB is 16% of a band that is a few pixels
// tall — so the meter was working correctly and could not show the defect it was pointed at. An
// instrument whose range excludes its subject is tonight's family in a display rather than a test.
//
// A square-root map keeps 12 dB at the top (heavy limiting still has somewhere to go) while giving
// the 0-3 dB region, where this defect lives, most of the width: 1.88 dB now reads 40% instead of
// 16%. The mapping is pinned by masterGrMeter.test.ts, because "looks better" is not a measurement.
export const grMeterFraction = (grDb: number): number => Math.sqrt(Math.max(0, Math.min(1, grDb / GR_FULL_DB)));

export function MasterBand({ engine, value, onChange, disabled, vertical = false }: { engine: AudioEngine; value: number; onChange: (v: number) => void; disabled?: boolean; vertical?: boolean }) {
  // Turned a quarter ANTI-clockwise on a phone on its side (the level fills from the bottom up), so
  // "along the band" is UP the screen: minus clientY, and its length is the box's height.
  const along = (e: { clientX: number; clientY: number }) => (vertical ? -e.clientY : e.clientX);
  const verticalRef = useRef(vertical);
  verticalRef.current = vertical;
  const lvlRef = useRef<HTMLSpanElement>(null);
  const grRef = useRef<HTMLSpanElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; v: number; w: number } | null>(null);
  const live = useRef({ value, onChange, disabled });
  live.current = { value, onChange, disabled };
  const nudge = (d: number) => {
    const L = live.current;
    if (L.disabled) return;
    L.onChange(Math.max(0, Math.min(1, L.value + d)));
  };

  useEffect(() => {
    let raf = 0;
    let peak = -100;
    const tick = () => {
      const db = engine.masterLevelDb();
      peak = db >= peak ? db : peak - DECAY;
      const lvl = Math.max(0, Math.min(1, (peak - FLOOR_DB) / -FLOOR_DB));
      if (lvlRef.current) lvlRef.current.style.width = `${(lvl * 100).toFixed(1)}%`;
      const gr = grMeterFraction(engine.masterGr);
      if (grRef.current) grRef.current.style.width = `${(gr * 100).toFixed(1)}%`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [engine]);

  // ★ PARITY WITH EVERY OTHER FADER HERE. As the SMART chip the master was a ValueCell, which
  // carries a wheel handler and a right-click reset; as a hand-rolled band it had neither. A
  // desktop DJ scrolls over a control — losing that was a regression, not a design choice.
  // Non-passive, because a wheel over a fader must not also scroll the page behind it.
  useEffect(() => {
    const node = boxRef.current;
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      if (live.current.disabled) return;
      e.preventDefault();
      nudge(e.deltaY < 0 ? 0.02 : -0.02);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      e.preventDefault();
      const pos = verticalRef.current ? -e.clientY : e.clientX;
      const next = Math.max(0, Math.min(1, d.v + (pos - d.x) / d.w));
      live.current.onChange(next);
    };
    const up = () => { drag.current = null; };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);

  const pct = `${(Math.max(0, Math.min(1, value)) * 100).toFixed(1)}%`;
  return (
    <div
      ref={boxRef}
      className={`mband ${disabled ? "disabled" : ""}`}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label="Master output level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      title={`Master ${Math.round(value * 100)} — drag to set, double-click for unity. Red from the right is the limiter working.`}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        const r = boxRef.current?.getBoundingClientRect();
        const w = (vertical ? r?.height : r?.width) ?? 1;
        // A full board-width throw would make the master hair-trigger, so the drag is geared to a
        // fraction of it: the whole range is a comfortable arm's move, not a twitch.
        drag.current = { x: along(e), v: value, w: Math.max(120, w * 0.5) };
      }}
      onDoubleClick={() => { if (!disabled) onChange(1); }}
      // Right-click resets to unity, as it does on every ValueCell on this board.
      onContextMenu={(e) => { e.preventDefault(); if (!disabled) onChange(1); }}
      onKeyDown={(e) => {
        if (disabled) return;
        const step = e.shiftKey ? 0.01 : 0.05;
        if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); onChange(Math.max(0, value - step)); }
        if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); onChange(Math.min(1, value + step)); }
      }}
    >
      <span className="mband-paint">
        <span ref={lvlRef} className="mband-lvl" />
        <span ref={grRef} className="mband-gr" />
        <span className="mband-tick" style={{ left: pct }} />
      </span>
    </div>
  );
}
