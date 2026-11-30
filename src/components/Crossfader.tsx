import { useEffect, useRef } from "react";
import type { Deck } from "@htl/audio";

// Equal-power crossfade gains in dB (match AudioEngine.setCrossfade) — fed to the glow
// so each side brightens by its ACTUAL post-crossfade contribution, not its raw channel level.
export function crossfadeGainsDb(crossfade: number): { a: number; b: number } {
  const x = (crossfade + 1) / 2;
  const toDb = (g: number) => 20 * Math.log10(Math.max(g, 1e-4));
  return { a: toDb(Math.cos((x * Math.PI) / 2)), b: toDb(Math.cos(((1 - x) * Math.PI) / 2)) };
}

interface CrossfaderProps {
  deckA: Deck;
  deckB: Deck;
  accentA: string;
  accentB: string;
  crossfade: number;
  onCrossfade: (v: number) => void;
  // ★ TWO KINDS OF "OFF", AND THEY MUST NOT SHARE A CLASS. `locked` is the SESSION lock — someone
  // else has the board, so the bar is inert at the CSS level (pointer-events: none). `enabled` is
  // the DJ's own switch, and the way back from it lives ON the bar (right-click / long-press), so a
  // disabled fader has to stay interactive. Folding the two together is how you build a switch that
  // can be turned off and never on: the SMART chip used to be the escape hatch, and it is gone.
  locked?: boolean; // the crossfader is a whole-board move → blocked for non-full-controllers
  smart?: boolean; // Smart Fader armed → the throw scrubs an auto-transition (tempo morph + bass swap)
  enabled?: boolean; // is the crossfader live at all? (disabled = thrown positions are ignored)
  canControl?: boolean; // may this user toggle either of the above? (false = non-controller in a session)
  onToggleSmart?: () => void; // TAP THE HANDLE — fader ↔ smart (mirrors the `T` key)
  onToggleEnabled?: () => void; // right-click / long-press the bar — enable/disable (mirrors `Shift+T`)
  // Drawn turned a quarter clockwise (a phone on its side: A at the top, B at the bottom, beside the
  // lanes). The native range rotates with it; the handle maths below reads the vertical axis.
  vertical?: boolean;
}

/** The handle's width — the transparent thumb's, and the visible pill's. They are one handle. */
export const HANDLE_W = 38;
/** Stood on end, the handle stops this far short of each end of the track. */
const VERT_INSET = 8;
/** Where the handle's centre sits, measured from the track's left edge. `frac × (w − HANDLE_W) +
 *  HANDLE_W/2` — the same arithmetic the pill's own `left` uses, because it has to be. */
export function handleCentre(trackW: number, crossfade: number): number {
  const frac = Math.max(0, Math.min(1, (crossfade + 1) / 2));
  return frac * (trackW - HANDLE_W) + HANDLE_W / 2;
}
/** Is this x (relative to the track's left) on the handle? ★ The answer decides whether a press is
 *  a BUTTON press or a THROW: everywhere but the handle, a press on this native range jumps the
 *  value to that point, so a hold that began off-handle would toggle the fader AND move it. */
export function isOnHandle(x: number, trackW: number, crossfade: number): boolean {
  return Math.abs(x - handleCentre(trackW, crossfade)) <= HANDLE_W / 2;
}

const FLOOR_DB = -60; // dBFS floor for the glow brightness
const DECAY = 1.1; // per-frame fall (instant attack, slow decay — VU ballistics)

// The A↔B crossfader as a HORIZONTAL bar. The strip is always an A↔B blend gradient; instead of a
// discrete level meter, each side's GLOW brightens with that deck's post-crossfade output (louder =
// brighter), so position (handle), blend (gradient) and level (glow) never fight for the same pixels.
export function Crossfader({ deckA, deckB, accentA, accentB, crossfade, onCrossfade, locked, smart, enabled = true, canControl = true, onToggleSmart, onToggleEnabled, vertical = false }: CrossfaderProps) {
  const frac = (crossfade + 1) / 2; // 0 = full A (left) … 100 = full B (right)
  // A hair of tolerance: the slider's step is 0.01, and a fader sitting at 0.004 is centred as far
  // as anyone looking at it is concerned.
  const centred = Math.abs(crossfade) < 0.02;
  const trackRef = useRef<HTMLDivElement>(null);
  // ★ THE MODE LIVES ON THE FADER. Smart Fader used to be a chip in the I/O strip that meant three
  // unrelated things at once — drag it for MASTER VOLUME, tap it to arm smart, hold it to disable
  // the crossfader — two of which were about this bar and only sat over there because that was the
  // middle of the board. The smart fader is a property of the fader, so it is a property of the
  // fader: TAP THE HANDLE to switch fader ↔ smart, right-click / long-press the bar to disable it.
  //
  // The tap rides the range input rather than the pill (the pill is `pointer-events: none` so the
  // native thumb keeps every drag). A press that neither MOVED nor CHANGED THE VALUE landed on the
  // handle and stayed there — which a throw never does, so a fast mix can never trip the toggle.
  const press = useRef<{ x: number; v: number } | null>(null);
  const hold = useRef<number | undefined>(undefined);
  // The pointer's position ALONG the track. Turned a quarter clockwise, the track's left edge is
  // the screen's top, so its axis is clientY and its length the box's height.
  const along = (e: { clientX: number; clientY: number }) => (vertical ? e.clientY : e.clientX);
  const onHandle = (pos: number) => {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r) return false;
    return vertical ? isOnHandle(pos - r.top - inset, r.height - 2 * inset, crossfade) : isOnHandle(pos - r.left, r.width, crossfade);
  };
  const heldRef = useRef(false); // the long-press fired → swallow the tap that follows it
  // ★ STOOD ON END, THE TRACK IS DRIVEN BY HAND (operator, 2026-11-17: "I cannot slide the a/b fader
  // vertically, it steps and I can only tap to place it"). A native range turned by a CSS transform
  // does not track a finger dragged along it on a phone, so the vertical bar ignores the input and
  // reads the pointer itself: a press off the handle throws there, a drag follows the finger, and a
  // press that stays on the handle is still the tap (smart) / hold (enable) as before.
  // ★ AIR AT THE ENDS OF THE TRACK, not between the track and the caps (operator, 2026-11-17: "margin was
  // added to the wrong place ... need margin in the fader itself"): stood on end, the handle travels
  // VERT_INSET short of each end, so a full throw still shows track beyond it.
  const inset = vertical ? VERT_INSET : 0;
  const fromY = (y: number) => {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r || r.height <= HANDLE_W + 2 * inset) return crossfade;
    const frac = Math.max(0, Math.min(1, (y - r.top - inset - HANDLE_W / 2) / (r.height - 2 * inset - HANDLE_W)));
    return Math.round((frac * 2 - 1) * 100) / 100;
  };
  const vDrag = useRef(false);
  const toggleEnabled = () => { if (canControl) onToggleEnabled?.(); };
  // Live crossfade attenuation per side, read each frame without re-running the rAF.
  const gains = useRef({ a: 0, b: 0 });
  const g = crossfadeGainsDb(crossfade);
  gains.current = g;

  // rAF: read both decks' post-fader levels, apply the crossfade attenuation + VU ballistics, and
  // write a 0..1 brightness to --a-lvl / --b-lvl on the track. CSS turns that into the side glow.
  useEffect(() => {
    let raf = 0;
    let pa = -100;
    let pb = -100;
    const norm = (db: number) => Math.max(0, Math.min(1, (db - FLOOR_DB) / -FLOOR_DB));
    const tick = () => {
      const a = deckA.meterStereo();
      const b = deckB.meterStereo();
      const la = Math.max(a.l, a.r) + gains.current.a;
      const lb = Math.max(b.l, b.r) + gains.current.b;
      pa = la >= pa ? la : pa - DECAY;
      pb = lb >= pb ? lb : pb - DECAY;
      const el = trackRef.current;
      if (el) {
        el.style.setProperty("--a-lvl", norm(pa).toFixed(3));
        el.style.setProperty("--b-lvl", norm(pb).toFixed(3));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [deckA, deckB]);

  return (
    <div
      className={`xfader-bar ${vertical ? "vertical" : ""} ${locked ? "locked" : ""} ${smart ? "smart-armed" : ""} ${enabled ? "" : "xfader-off"}`}
      style={{ ["--xa" as string]: accentA, ["--xb" as string]: accentB }}
      title={smart ? "Smart Fader armed — throw the fader to auto-transition (tempo morph + bass swap)" : undefined}
    >
      {/* NO STATE LABELS. Smart-armed turns the whole track into a breathing A↔B gradient and
          disabled greys it out — both are pictures that already say it, and a pill spelling the
          same thing beside them is a caption on a photograph. */}
      <div
        className="xbar-track"
        ref={trackRef}
        {...(vertical
          ? {
              style: { touchAction: "none" },
              onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
                if (e.button !== 0 || locked) return;
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                heldRef.current = false;
                press.current = { x: e.clientY, v: crossfade };
                vDrag.current = true;
                if (onHandle(e.clientY)) {
                  clearTimeout(hold.current);
                  if (e.pointerType === "touch") hold.current = window.setTimeout(() => { heldRef.current = true; navigator.vibrate?.(8); toggleEnabled(); }, 480);
                } else if (enabled) onCrossfade(fromY(e.clientY));
              },
              onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
                if (!vDrag.current) return;
                const p = press.current;
                if (p && Math.abs(e.clientY - p.x) > 4) clearTimeout(hold.current);
                if (p && Math.abs(e.clientY - p.x) > 4 && enabled) onCrossfade(fromY(e.clientY));
              },
              onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
                vDrag.current = false;
                clearTimeout(hold.current);
                const p = press.current;
                press.current = null;
                if (!p || heldRef.current || !canControl) return;
                if (Math.abs(e.clientY - p.x) < 4 && crossfade === p.v) onToggleSmart?.();
              },
              onPointerCancel: () => { vDrag.current = false; clearTimeout(hold.current); press.current = null; },
              onDoubleClick: () => { if (enabled) onCrossfade(0); },
              onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); toggleEnabled(); },
            }
          : {})}
      >
        {/* Per-side level glow — opacity tracks --a-lvl / --b-lvl (set by the rAF above). */}
        <span className="xglow xglow-a" />
        <span className="xglow xglow-b" />
        <input
          type="range" className="xbar-input" min={-1} max={1} step={0.01} value={crossfade}
          title={`A ↔ B crossfade — double-click re-centres · tap the handle for ${smart ? "FADER" : "SMART"} · right-click, or hold the handle, to ${enabled ? "disable" : "enable"} the fader`}
          // The thumb is transparent now (the .xbar-val pill is the visible handle), so the colour
          // vars live on the pill, not here — this input is just the drag hit-area.
          onChange={(e) => { if (enabled) onCrossfade(Number(e.target.value)); }}
          onDoubleClick={() => { if (enabled) onCrossfade(0); }}
          // ★ PRIMARY BUTTON ONLY. A right-click fires pointerdown/pointerup too, so without this
          // the same gesture toggled the mode AND enable/disable — a right-click that did both.
          // ★ THE HANDLE IS THE BUTTON, THE TRACK IS THE FADER. Both toggles live on the handle and
          // nowhere else, which is what makes them safe on touch:
          //   • the handle is a 38px transparent thumb, so pressing it does NOT jump the value —
          //     anywhere else on the track a press throws the fader to that point, and a hold that
          //     began with a throw is a gesture with a side effect nobody asked for;
          //   • and the hold is CANCELLED BY MOVEMENT. It was not, and it was only cleared on
          //     pointerup — so any touch blend lasting longer than 480 ms fired enable/disable
          //     mid-throw, switching the crossfader off and recentring it. A slow blend is the most
          //     ordinary thing a DJ does.
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            heldRef.current = false;
            press.current = { x: along(e), v: crossfade };
            if (e.pointerType === "touch" && onHandle(along(e))) {
              clearTimeout(hold.current);
              hold.current = window.setTimeout(() => { heldRef.current = true; navigator.vibrate?.(8); toggleEnabled(); }, 480);
            }
          }}
          onPointerMove={(e) => {
            const p = press.current;
            if (p && Math.abs(along(e) - p.x) > 4) clearTimeout(hold.current); // it is a throw, not a hold
          }}
          onPointerUp={(e) => {
            if (e.button !== 0) { press.current = null; return; }
            clearTimeout(hold.current);
            const p = press.current;
            press.current = null;
            if (!p || heldRef.current || !canControl) return;
            // Landed on the handle and never left it: no drag, no value change. Anywhere else on
            // the track the click JUMPS the fader, which is a value change, so this cannot fire.
            if (Math.abs(along(e) - p.x) < 4 && crossfade === p.v) onToggleSmart?.();
          }}
          onPointerCancel={() => { clearTimeout(hold.current); press.current = null; }}
          // Re-centre lives on the double-click (it always has); the right-click is worth more as
          // the enable/disable, which otherwise has no home now the SMART chip is gone.
          onContextMenu={(e) => { e.preventDefault(); toggleEnabled(); }}
        />
        {/* A↔B position (0 = full A, 50 = centre, 100 = full B). The pill IS the handle, and its
            colour says which deck it is favouring.
            ★ DEAD CENTRE FAVOURS NEITHER. `crossfade > 0 ? B : A` has no third answer, so exact
            centre — the one position that means "both equally" — fell through to A and the handle
            quietly claimed a side it was not on. At centre it takes the PLAYHEAD colour instead,
            which is the app's existing neutral: the one marker that belongs to no deck. The
            snap-to-a-side behaviour is unchanged the moment you move off centre. */}
        <div
          className={`lfader-val xbar-val ${centred ? "at-centre" : ""}`}
          style={{
            left: `calc(${frac} * (100% - 38px - ${2 * inset}px) + ${19 + inset}px)`,
            ["--xpct" as string]: crossfade > 0 ? "100%" : "0%",
          }}
        >
          <span>{Math.round(frac * 100)}</span>
        </div>
      </div>
    </div>
  );
}
