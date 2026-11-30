import { useCallback, useRef } from "react";
import type { Deck, CompFx } from "@htl/audio";
import { useEmit, useEngine, useRefresh } from "../App/spine";
import { useMicReady } from "./lib/useMicReady";
import { CompViz } from "./CompViz";
import { CompArPad } from "./CompArPad";
import { CompSwitches } from "./CompSwitches";
import { CompHead } from "./CompHead";
import { useFrameSync } from "./useFrameSync";
import { fxParamIntent } from "@htl/room/fxWire";

// COMP surface — a transfer curve you GRAB, an attack/release envelope, and a head; no foot strip
// (2026-11-29: MODE is the node's glyph + tap, AUTO the makeup fader cap's tap, the SC source the head's
// right zone, LOOK the pad's floor — see the note in the render below). The history follows.
//
// ★ THE LAST DEVICE TO JOIN THE RACK'S OWN LAWS. It was the odd one out on three counts:
//   • Its mode row OPENED the panel, sitting directly under FxStrip's device tabs — the exact
//     "one undifferentiated stack of pill buttons" the saturator's row was moved to the foot to
//     escape. Every other device's mode select is the LAST thing in the panel; COMP's is now too.
//   • MODE was four radio buttons where the rest of the rack collapses a value-selector into ONE
//     cycler chip carrying .cyc-pips (Delay's TIME-MODE, Reverb's algorithm, MOD's MODE). Four
//     peers also crowded AUTO — a genuine toggle — into looking like a fifth mode, which it
//     isn't. One chip, tap to step, pips for depth; AUTO and the SC source are its real peers.
//   • It had no Readout strip, alone in a rack of eight devices that all wear one. LEFT says what
//     the device IS (mode · auto), RIGHT carries the sidechain — the setting most responsible for
//     how a buss compressor behaves and the one you cannot see from the knobs.
//
// ★ THRESH/RATIO/KNEE/ATTACK/RELEASE/SC-HP/SC-LP used to be seven more ValueCells indistinguish-
// able from MAKEUP or LOOK — a compressor you can't see is a compressor you can't set, and a flat
// row of orange pills doesn't show you what any of them DO.
//   • CompViz replaces THRESH/RATIO/KNEE with one instrument: a draggable transfer curve (node =
//     threshold, the line above it = ratio, two grips = knee) that breathes with live gain reduction.
//   • CompArPad is the compressor's three TIMES — lookahead, attack, release — as three sliders,
//     each the box's full width, ranged per mode. What they DO is drawn on the curve: one test
//     hit's path across it, as dots (compHit.ts), lit where the touched slider governs it. The box
//     sits to the curve's LEFT, on a phone too, with the SIDECHAIN / AUTO buttons under it.
//   • SC-HP/SC-LP is the shared ribbon (drawFreqRibbon / hitFreqRibbon / dragHp / dragLp /
//     dragBand), and it now sits where Delay's and Reverb's sit: on the READOUT's own canvas, at
//     the top of the panel, spanning its FULL width — CompHead. Two earlier attempts put it in a
//     box of its own beside the curve, then inside the curve's canvas; both failed the same test
//     for the same reason. A frequency ribbon is a RULER (20 Hz .. 20 kHz across three log
//     decades), and two rulers only read as one control when they measure the same span in the
//     same pixels. Inside CompViz it inherited the middle column of a three-column row, so its
//     20 Hz started ~70 px in and its 20 kHz stopped ~60 px short of Reverb's. Sharing a border
//     bought local seamlessness at the price of the alignment that makes a shared widget shared.
interface CompPanelProps {
  deck: Deck;
  id: "A" | "B";
  slot: number;
  accent: string;
}

export function CompPanel({ deck, id, slot, accent }: CompPanelProps) {
  const emit = useEmit();
  const engine = useEngine();
  const refresh = useRefresh();
  const dev = deck.fxDeviceAt(slot) as CompFx | undefined;
  // ONE channel for "what is being touched", shared by all three surfaces and read only by the
  // readout's own rAF. A ref, not state: it changes every frame of a drag, and re-rendering the
  // whole panel to move a caption would be the exact cost useFrameSync exists to avoid.
  const hot = useRef<string | null>(null);
  const setHot = useCallback((v: string | null) => {
    hot.current = v;
  }, []);
  // Which time slider is touched, for the curve to light that part of the test hit's path. A ref
  // for the same reason as `hot`.
  const timeHot = useRef<string | null>(null);
  const onTime = useCallback((g: string | null) => {
    timeHot.current = g;
  }, []);
  // CompViz drags continuously — see useFrameSync.
  const pushFrame = useFrameSync((param, value) => emit(fxParamIntent(deck, id, slot, param, value)), refresh);
  const live = (param: string, value: number) => {
    deck.setFxParam(slot, param, value);
    pushFrame(param, value);
  };

  if (!dev) return null;
  const micReady = useMicReady(engine);

  return (
    <div className="fx-panel sat-panel comp-panel" style={{ ["--accent" as string]: accent }}>
      {/* Readout + the SC-HP/LP ribbon, one canvas, full panel width. The readout's LEFT names the
          mode (and AUTO); its RIGHT names the sidechain SOURCE ahead of the band, and a tap there
          steps the source (INT → the other deck → MIC → SMP). */}
      <CompHead deck={deck} id={id} micReady={micReady} slot={slot} accent={accent} set={live} hot={hot} setHot={setHot} />

      {/* ★ NO FOOT STRIP (operator, 2026-11-29: "i want to remove this strip somehow and make it
          more like the eq where the ux and interaction is all part of the design"). What it held:
            MODE       the threshold handle wears it as a glyph; a tap on the handle steps it
            AUTO       the right of two equal buttons under the time section (CompSwitches)
            SC source  the left of those two buttons (tap steps it); also named in the head
            LOOK       the first of the three time sliders, 0 – 10 ms
          THRESH/RATIO/KNEE are the curve (node, line, grips), MAKEUP the fader in its right gutter;
          ATTACK/RELEASE are the other two time sliders. */}
      <CompViz
        deck={deck}
        slot={slot}
        accent={accent}
        set={live}
        setHot={setHot}
        timeHot={timeHot}
        left={
          <div className="comp-left">
            <CompArPad deck={deck} slot={slot} accent={accent} set={live} setHot={setHot} onTime={onTime} />
            <CompSwitches deck={deck} id={id} slot={slot} accent={accent} micReady={micReady} set={live} setHot={setHot} />
          </div>
        }
      />
    </div>
  );
}
