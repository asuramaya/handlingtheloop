import type { MutableRefObject } from "react";
import type { Deck } from "@htl/audio";
import { useEngine } from "../App/spine";
import { MasterBand } from "./MasterBand";
import { Crossfader } from "./Crossfader";
import { BoardIo } from "./BoardIo";
import { type SamplerApi } from "./useSampler";

// ★ WHAT IS LEFT OF THE I/O STRIP: nothing. The board's row is the crossfader, with the master
// drawn as a hairline directly above it.
//
// The arc, so nobody re-walks it: it began as a full-width strip of seven equal-weight cells above
// the fader, permanently full because its content was gated on `engine.canMic` — which is
// `!!getUserMedia`, i.e. "this is a browser". Gating that properly emptied it. Everything left then
// fitted on one line WITH the fader, which is where the real constraint appeared: the fader's
// centre is a CLAIM (at 50 the mix is equal, and the pixel that says so must be the seam between
// the deck columns), and anything flanking it moves that pixel by half the flanks' difference.
// Balancing the flanks fixes it on a desktop and kills it on a phone — two 163px flanks on a 390px
// board leave the fader 64px of throw. So:
//
//   ★ NOTHING FLANKS THE CROSSFADER, and anything sharing its row must span the FULL width.
//
// The master obeys that by being a BAND, not a pill (MasterBand): full width, a few pixels tall,
// zero width taken from the fader. The devices sit in the fader's own TAILS (BoardIo) — which is
// allowed only because they are EQUAL, so the centre does not move, and only because the master
// left: two 163px flanks on a 390px board leave the fader 64px of throw, two icon tails do not.
//
// They were briefly in the chin, and that was a category error: these are controls you touch WHILE
// PLAYING, and the chin is what you touch while not. Performance controls belong on the performance
// surface; the constraint was never "off the board", it was "not moving the fader's centre".
export function BoardBar({
  master,
  xfader,
  sampler,
  ctlRef,
  micSetRef,
  micToggleRef,
  phones,
  hasMic,
  onMicRoute,
  vertical = false,
}: {
  master?: { value: number; canControl: boolean; onChange: (v: number) => void };
  sampler: SamplerApi;
  ctlRef?: MutableRefObject<{ trigger: (i: number) => void; release: (i: number) => void } | null>;
  micSetRef?: MutableRefObject<((v: number) => void) | null>;
  micToggleRef?: MutableRefObject<(() => void) | null>;
  phones?: { mix: number; level: number; onMix: (v: number) => void; onLevel: (v: number) => void; ownMixer: boolean } | null;
  hasMic?: boolean;
  onMicRoute?: (dest: "master" | "A" | "B") => void;
  // A phone on its side: the strip stands as a column between the waveforms and the controls.
  vertical?: boolean;
  xfader: {
    deckA: Deck; deckB: Deck; accentA: string; accentB: string; crossfade: number;
    onCrossfade: (v: number) => void; locked?: boolean; smart?: boolean; enabled?: boolean;
    canControl?: boolean; kbd?: string; onToggleSmart?: () => void; onToggleEnabled?: () => void;
    vertical?: boolean;
  };
}) {
  const engine = useEngine();
  return (
    <div className={`board-bar ${vertical ? "vertical" : ""}`}>
      {master && (
        <MasterBand engine={engine} value={master.value} onChange={master.onChange} disabled={!master.canControl} vertical={vertical} />
      )}
      {/* BoardIo owns the row: [tail] crossfader [tail]. It has to, because the tails' width is a
          function of which devices exist, and only it knows that. */}
      <BoardIo sampler={sampler} ctlRef={ctlRef} micSetRef={micSetRef} micToggleRef={micToggleRef} phones={phones} hasMic={hasMic} onMicRoute={onMicRoute} vertical={vertical}>
        <Crossfader {...xfader} />
      </BoardIo>
    </div>
  );
}
