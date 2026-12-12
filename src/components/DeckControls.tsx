import { isClip } from "@htl/studio/source";
import { PadSource } from "./PadSource";
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { useEmit, useRefresh } from "../App/spine";
import type { Deck, FxKind, PadMode } from "@htl/audio";
import { HOT_CUE_BANK, cueBankBase, PAD_MODE_SHIFT, PAD_MODE_RESERVED } from "@htl/audio";
import { deckPadBase, GLOBAL_COUNT, type SamplerApi, type SamplerPad } from "./useSampler";
import { setKitBank, useKitBank } from "@htl/state/kitBank";
import { padsForDeck, fxPadArg, fxPadPress, fxPadRelease, fxPadIsOn } from "./fxPads";
import { stemsToMask, maskToStems } from "./StemPicker";
import { stemRowState } from "./stemRowState";
import { Menu } from "./ContextMenu";
import { SampleEditor } from "./SampleEditor";
import { sectionAt } from "@htl/analysis/sectionCues";
import { cueSectionsOnPads } from "./sectionCuePads";
import { SECTION_COLOR } from "@htl/analysis/sectionNames";
import { useDeckStackHeight } from "./lib/useDeckStackHeight";
import type { StemName } from "@htl/stems";
import { nextSkip, skipLabel, skipTitle, TEMPO_RANGES, PITCH_RANGES } from "@htl/state";
import { ValueCell } from "./ValueCell";
import { useLongPress } from "./useLongPress";
import { FxStrip, type FxStripCtl } from "./FxStrip";
import { quantizedHotCue, quantizedTogglePlay } from "./quantizedTransport";
import { cueDown, cueUp } from "./cueButton";
import { jogMode } from "./jogMode";
import { LevelFader } from "./LevelFader";
import { hw } from "./hwPress";
import { VIEW_BOARD_ID } from "../App/listenerFocus";
import { isBent, useLiveRate } from "./useLiveRate";
import { harmonicDistance } from "@htl/analysis";
import type { Division } from "@htl/clock/noteRepeat";
import type { LooperPhase } from "@htl/studio/takeLooper";
import { REPEAT_ACTION, encodeRepeat } from "@htl/studio/takeWire";

const REPEAT_DIVS = ["1/4", "1/8", "1/16", "1/32"] as const;
const TAKE_BARS = [1, 2, 4, 8];
const TAKE_REC_GLYPH: Record<LooperPhase, string> = { empty: "●", armed: "◌", recording: "■", overdub: "■", playing: "⊕" };
const TAKE_REC_TITLE: Record<LooperPhase, string> = {
  empty: "Record a loop of pad hits, starting on the next bar",
  armed: "Waiting for the bar line — tap to cancel recording",
  recording: "Recording (flips to overdub on the first wrap) — tap to stop recording",
  overdub: "Overdubbing — tap to stop recording",
  playing: "Loop playing — tap to overdub onto it",
};
type RepeatStraight = (typeof REPEAT_DIVS)[number];

// Per-stem cells (under the PITCH foot). Each is a level knob AND the mute toggle:
// tap = mute / unmute, scroll/drag = level. `kbd` is the global keyboard hint.
const STEM_CELLS: { name: StemName; label: string; kbd: string }[] = [
  { name: "drums", label: "DRUM", kbd: "V" },
  { name: "bass", label: "BASS", kbd: "B" },
  { name: "vocals", label: "VOICE", kbd: "N" },
  { name: "other", label: "INST", kbd: "M" },
];

interface DeckControlsProps {
  id: "A" | "B";
  deck: Deck;
  accent: string;
  otherDeck: Deck; // the other deck (for the EQ clash view + copy-to)
  otherAccent: string;
  focused: boolean;
  onFocus: () => void;
  expanded: boolean; // this deck is solo'd (its lane is expanded) → controls go full-width
  collapsed: boolean; // the OTHER deck is solo'd → this deck's controls hide
  mirror: boolean;
  shift: boolean;
  stemPending: boolean; // this deck's stems are still loading (downloading/separating)
  stemPendingPct?: number | null; // load progress 0–100 for the placeholder label
  otherStemPending: boolean; // the OTHER deck's stems are loading (so reserve the row to stay aligned)
  tempoRange: number;
  pitchRange: number;
  levelGainDb: number; // post-crossfade attenuation for this deck's level meter
  onCycleTempoRange: () => void;
  onCyclePitchRange: () => void;
  onToggleShift: () => void;
  onSync: () => void;
  onKey: () => void;
  /** Grid lock for the whole board (App.toggleGridLock): the ⌗ button no longer toggles only this deck. */
  onGridLock: () => void;
  /** A listener following the host (App): show the FX page (and that effect) or the controls. `n`
   *  changes on every follow move, so the same target can be shown again after the listener moved. */
  follow?: { fx: boolean; kind?: FxKind; slot?: number; n: number } | null;
  /** SYNC / KEY are BOARD-wide (a role spans both decks): a session device that does not hold both
   *  decks may not press them (the server refuses the intent; audit 2026-11-11). Shown disabled. */
  roleLocked?: boolean;
  cueFader?: boolean; // a separate cue device is selected → CUE becomes a headphone-level fader
  /** What the controller's HI/MID/LOW/CFX knobs drive right now (App eqStemMode), or undefined with
   *  no controller. The bank tags that row; on the board the SMART CFX lamp mirrors it. */
  knobs?: "eq" | "stems";
  locked?: boolean; // a watch-only / off-seat deck: the whole bank is non-interactive (control blocked)
  emitControls: (id: "A" | "B") => void; // re-broadcast a deck's whole control state (after SYNC / RESET)
  sampler?: SamplerApi; // shared sampler — this deck's 8 region pads fill the SAMPLER pad-mode
  onFxSelect?: (id: "A" | "B", i: number) => void; // surface this deck's selected FX index (for gamepad bypass)
  fxCtlRef?: MutableRefObject<FxStripCtl | null>; // hardware (FLX BEAT FX) drives this strip's selection/add-mode
}

// The 8 beat-loop sizes, sorted ascending, in a 4×2 grid that mirrors the hot-cue
// pads. Each has its own key, left→right top→bottom: U I O P / H J K L.
const LOOP_SIZES: { n: number; label: string; kbd: string }[] = [
  { n: 0.0625, label: "1/16", kbd: "U" },
  { n: 0.125, label: "1/8", kbd: "I" },
  { n: 0.25, label: "1/4", kbd: "O" },
  { n: 0.5, label: "1/2", kbd: "P" },
  { n: 1, label: "1", kbd: "H" },
  { n: 2, label: "2", kbd: "J" },
  { n: 4, label: "4", kbd: "K" },
  { n: 8, label: "8", kbd: "L" },
];

// The four mode buttons + their SHIFT-layer labels (peer mode in PAD_MODE_SHIFT). U·I·O·P.
// SMP = the deck's LOCAL sample pads (slices of this track); its shift peer GLBL = the account's
// GLOBAL sample bank (uploaded one-shots).
const PAD_MODE_BTNS: { base: PadMode; label: string; shiftLabel: string; kbd: string }[] = [
  { base: "cue", label: "CUE", shiftLabel: "CUE2", kbd: "U" }, // CUE2 = hot cues 9–16
  { base: "fx", label: "FX", shiftLabel: "FX2", kbd: "I" },
  { base: "loop", label: "LOOP", shiftLabel: "ROLL", kbd: "O" },
  { base: "sampler", label: "SMP", shiftLabel: "GLBL", kbd: "P" },
];

// One deck's performance controls: jog / loop section, hot-cue pads, then the
// SYNC·KEY·FX·dB rack over the CUE·PLAY·SHIFT foot. A SHIFT modifier (also the
// keyboard Shift key) remaps:
//   • jog ◀◀ ◀ ▶ ▶▶ → MOVE the active loop (grid-locked) instead of jumping
//   • ⌗ → a skip-size selector (1/16 beat … 8 bars) instead of the grid magnet
//   • a pad → save the active loop to that pad (empty) / clear it (set)
// `mirror` flips deck B so the two banks are symmetric around the center mixer.
export function DeckControls({ id, deck, accent, otherDeck, otherAccent, focused, onFocus, expanded, collapsed, mirror, shift, stemPending, stemPendingPct, otherStemPending, tempoRange, pitchRange, levelGainDb, onCycleTempoRange, onCyclePitchRange, onToggleShift, onSync, onKey, onGridLock, follow, roleLocked, cueFader, knobs, locked, emitControls, sampler, onFxSelect, fxCtlRef }: DeckControlsProps) {
  const emit = useEmit();
  const refresh = useRefresh();
  // Beat size currently rolling (Shift-held loop pad), or null. A roll engages a
  // beat-loop on press and snaps back on-beat on release (deck.rollOut).
  const rolling = useRef<number | null>(null);
  const endRoll = () => {
    if (rolling.current == null) return;
    rolling.current = null;
    deck.rollOut(); // broadcasts the roll's result (inactive loop + snap-back position) via onLoopEdit
    refresh();
  };
  // (The hot-cue HOLD preview went 2026-11-15: a hot cue now plays from its mark on the press, see
  // quantizedHotCue, so there is nothing for a hold to add.)
  // Performance-pad mode lives on the DECK (so the keymap/MIDI route 1-8 by it); this is
  // just the UI mirror + persistence. Restore the saved mode onto the deck once on mount.
  // PHONE PAGE. The bank shows PERFORM or FX, never both — measured, the two together want
  // 656px of a 517px board, so on a phone one of them is always the other's cost.
  // It carries NO switch of its own: picking an effect is already the gesture that opens it,
  // and the deck's own lane header is already the deck selector. A dedicated control for
  // either would be a second way to say something the interface can already say — so the only
  // thing the page owes is a way OUT, which lives on the FX page itself (see FxStrip).
  // Deliberately LOCAL state, and deliberately NOT deck.padMode: pad mode is room-synced and
  // wired to the FLX4's hardware bank buttons, so folding the page into it would mean a
  // controller press — or another device in the session — silently re-laying-out your phone.
  const [page, setPage] = useState<"perform" | "fx">("perform");
  // TEMPO and KEY follow a bend from the outer jog ring as it happens (useLiveRate.ts).
  useLiveRate(deck);
  const bent = isBent(deck);
  // ★ THE CHAIN, SHOWN (operator, 2026-11-16: "when syncing tempo/pitch in z chained mode, revisit the
  // ui feedback of such an action"). Key lock off (Z) chains pitch to tempo, so a SYNC that moves the
  // tempo moves the key with it, and the board said so only as a KEY number creeping. Now:
  //   riding: the lock between TEMPO and KEY lights as a link while the pitch is riding the tempo;
  //   chainPulse: the KEY readout pulses when a SYNC engages and drags the pitch with it;
  //   clash: if that leaves the two decks' keys incompatible (Camelot distance > 1), KEY is offered.
  const riding = !deck.keylock && Math.abs(deck.livePitchSemis - deck.pitch) > 0.05;
  const otherLiveKey = otherDeck.liveKey;
  const clash = riding && deck.keyRole === "off" && !!deck.liveKey && !!otherLiveKey && harmonicDistance(deck.liveKey, otherLiveKey) > 1;
  const [chainPulse, setChainPulse] = useState(false);
  const prevSync = useRef(deck.syncRole);
  useEffect(() => {
    const was = prevSync.current;
    prevSync.current = deck.syncRole;
    if (was !== "slave" && deck.syncRole === "slave" && !deck.keylock) {
      setChainPulse(true);
      const t = window.setTimeout(() => setChainPulse(false), 900);
      return () => window.clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck.syncRole]);
  // Following the host: open (or close) this deck's FX page, and on it the effect being worked.
  const followN = follow?.n;
  useEffect(() => {
    if (!follow) return;
    setPage(follow.fx ? "fx" : "perform");
    if (follow.fx && follow.slot != null) fxCtlRef?.current?.selectSlot(follow.slot);
    else if (follow.fx && follow.kind) fxCtlRef?.current?.selectKind(follow.kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followN]);
  // ★ THE DRIVER'S VIEW CROSSES (operator, 2026-11-16: "when i opened eq it would not load the detailed
  // view on the iphone, so that transport needs work"). Opening a device's panel sent nothing, so a
  // following listener only learned of it from the knobs, and the EQ's main gains are board knobs, not
  // its panel. A driver now announces its view as a board `view` (App/listenerFocus.ts): `fx:<kind>`
  // when it picks a device or opens the FX page on one, `perform` when the page closes. Not sent on
  // mount (a board coming up is not a look), nor from a watch-only screen (that one is the follower).
  const viewSent = useRef<string | null>(null);
  const viewKind = useRef<string | null>(null);
  const sendView = (v: string) => {
    if (locked || viewSent.current === v) return;
    const first = viewSent.current === null;
    viewSent.current = v;
    if (!first) emit({ kind: "board", deck: id, id: VIEW_BOARD_ID, arg: v });
  };
  const onDeviceSelect = (i: number) => {
    onFxSelect?.(id, i);
    const k = deck.fxDeviceAt(i)?.kind;
    if (!k) return;
    viewKind.current = `${k}:${i}`; // the kind, and the slot (which device, so which chain)
    sendView(`fx:${viewKind.current}`);
  };
  useEffect(() => {
    if (page === "fx") sendView(viewKind.current ? `fx:${viewKind.current}` : "fx:");
    else if (viewSent.current !== null) sendView("perform");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  // The stem-mixer row: cells / this deck loading / a silent alignment spacer / nothing.
  // "Marked" covers a mirror still waiting for the host's envelopes — see stemRowState.ts.
  const stemRow = stemRowState({
    ready: deck.stemControlsReady,
    marked: deck.hasStems,
    pending: stemPending,
    otherShowsRow: otherDeck.stemControlsReady || otherDeck.hasStems || otherStemPending,
  });
  // The control surface's own height, measured on the MIX page and held across the turn to the
  // FX page — see useDeckStackHeight for why this cannot be a CSS number.
  const [stackEl, setStackEl] = useState<HTMLDivElement | null>(null);
  useDeckStackHeight(stackEl, page === "perform");
  const PAD_MODE_KEY = `htl:padMode:${id}`;
  const padRestored = useRef(false);
  if (!padRestored.current) {
    padRestored.current = true;
    const saved = localStorage.getItem(PAD_MODE_KEY);
    if (saved === "loop" || saved === "cue" || saved === "cue2" || saved === "sampler" || saved === "fx" || saved === "roll" || saved === "global") deck.setPadMode(saved);
  }
  // True when the deck is parked in a SHIFTED-layer mode (ROLL/GLOBAL/…) — used to persistently tint
  // the bank so it's obvious you're on the second layer even after releasing shift.
  const inShiftedMode = deck.padMode === "roll" || deck.padMode === "global" || deck.padMode === "fx2";
  // ★ WATCH-ONLY IS GUARDED HERE, NOT BY THE CLASS. `.bank.locked { pointer-events: none }` and
  // the stage shield were all that stopped a listener working this bank, and a class that happens
  // to sit over a handler is not a guard — the same shape found in DeckLane's drop, SongOverview's
  // drop, FxStrip's mutators and the crossfader. Most of these cannot reach the session (App's
  // emit is gated on room.controlling), but they change what THIS device plays, and the operator's
  // rule is that performers and listeners stay in sync — so local divergence is the violation.
  // The REMOTE path is untouched: a follower applies the host's padMode and FX-pad throws through
  // boardActions/fxPads, never through these pointer handlers.
  const changePadMode = (m: PadMode) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    deck.setPadMode(m);
    try {
      localStorage.setItem(PAD_MODE_KEY, m);
    } catch {
      /* ignore */
    }
    emit({ kind: "board", deck: id, id: "padMode", arg: m }); // sync + record the bank switch
    refresh();
  };
  // SMP pad-mode: this deck's 8 LOCAL region pads (a slice of the shared sampler bank).
  const smpBase = deckPadBase(id);
  const kitBank = useKitBank(); // the KIT bank the SMP pads play (kitBank.ts)
  const smpPads: SamplerPad[] = sampler ? sampler.pads.slice(smpBase, smpBase + 8) : [];
  // GLOBAL pad-mode (SMP-shift): the account's 8 GLOBAL one-shots (the bank that also lives on the
  // top strip). Triggered/assigned right here so the strip can shed them.
  const glbPads: SamplerPad[] = sampler ? sampler.pads.slice(0, GLOBAL_COUNT) : [];
  const [smpMenu, setSmpMenu] = useState<{ i: number; x: number; y: number } | null>(null);
  const [smpEdit, setSmpEdit] = useState<{ i: number; x: number; y: number } | null>(null); // the pad open in the sample editor
  const glbFileInput = useRef<HTMLInputElement>(null);
  const glbPickPad = useRef<number | null>(null);
  const openGlbPicker = (i: number) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    glbPickPad.current = i;
    glbFileInput.current?.click();
  };
  const onGlbFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    const f = e.target.files?.[0];
    const i = glbPickPad.current;
    e.target.value = "";
    if (f && i != null && sampler) void sampler.assignFile(i, f);
  };
  // Press a LOCAL sample pad: empty (track loaded) → grab a region; filled → trigger (gate =
  // hold, loop = toggle, one-shot = retrigger). Mirrors the global strip's pad behaviour.
  // NOTE REPEAT (MPC-style): pick a division and a HELD pad repeats on THIS deck's grid until
  // released (ruling 3efa87e3). null = off, pads play as before. Local to this board for now.
  const [repeatDiv, setRepeatDiv] = useState<RepeatStraight | null>(null);
  const [repeatTriplet, setRepeatTriplet] = useState(false);
  const take = sampler?.takes[id];
  const takePhase: LooperPhase = take?.phase ?? "empty";
  const [takeBars, setTakeBars] = useState<number>(2);
  // REC: empty → lay a loop and record; while recording/armed → punch out (it keeps playing);
  // a playing loop → overdub onto it. SHIFT+REC = undo the last take.
  // The SMP OPTIONS menu (note repeat + loop recording) opens from the SMP mode button —
  // right-click, or long-press on touch. It replaced a row of buttons under the pads (operator,
  // 2026-12-01: "doesn't work for the ui, needs to be removed and reworked elsewhere").
  const [smpOpts, setSmpOpts] = useState<{ x: number; y: number } | null>(null);
  const smpOptsLong = useLongPress<null>((_v, x, y) => { if (!locked) setSmpOpts({ x, y }); });
  // The CUE button's own menu (right-click / long-press): the track's SECTIONS, and one act that puts
  // them on the empty cue pads.
  const [cueOpts, setCueOpts] = useState<{ x: number; y: number } | null>(null);
  const cueOptsLong = useLongPress<null>((_v, x, y) => { if (!locked) setCueOpts({ x, y }); });
  /** SECTION CUES: each section start on an EMPTY pad of the bank on show (never over the DJ's own),
   *  sent to the room as a cue save, exactly as a hand-set cue is. */
  const cueSections = () => {
    if (locked) return;
    const base = cueBankBase(deck.padMode === "cue2" ? "cue2" : "cue");
    const slots = Array.from({ length: HOT_CUE_BANK }, (_, p) => base + p);
    cueSectionsOnPads(deck, deck.beatgrid, id, slots, emit);
    refresh();
  };
  const takeRecPress = () => {
    if (locked || !take) return;
    if (shift) take.undo();
    else if (takePhase === "empty") take.record(takeBars);
    else if (takePhase === "playing") take.overdub();
    else take.stopRecording();
    refresh();
  };
  const smpDown = (pad: SamplerPad) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    if (!sampler) return;
    if (pad.kind === "empty") {
      if (shift) return;
      if (pad.hasTrack) { sampler.assignRegion(pad.index); refresh(); return; }
      // Nothing to grab: where else its sound can come from (record / import).
      const el = document.querySelector(`.bank[data-deck="${id}"] .smp-bank [data-cue="${(pad.index % 8) + 1}"]`)?.getBoundingClientRect();
      setSmpEdit({ i: pad.index, x: el ? el.left + el.width / 2 : 40, y: el ? el.top + el.height / 2 : 40 });
      return;
    }
    if (shift) { sampler.clearPad(pad.index); refresh(); return; } // SHIFT on a filled pad = clear it
    const division = (repeatTriplet ? `${repeatDiv}T` : repeatDiv) as Division;
    if (repeatDiv && sampler.holdRepeat(pad.index, division)) {
      // The room runs the same repeat on its own copy of this deck (it records nothing; this board does).
      emit({ kind: "board", deck: id, id: REPEAT_ACTION, phase: "down", arg: encodeRepeat(pad.index, division, 50) });
      refresh();
      return;
    }
    if (pad.mode === "loop" || pad.mode === "bounce") pad.playing ? sampler.stop(pad.index) : sampler.trigger(pad.index);
    else sampler.trigger(pad.index);
    refresh();
  };
  const smpUp = (pad: SamplerPad) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    if (sampler?.releaseRepeat(pad.index)) emit({ kind: "board", deck: id, id: REPEAT_ACTION, phase: "up", arg: pad.index });
    if (sampler && pad.mode === "gate") { sampler.release(pad.index); refresh(); }
  };
  // Touch long-press on a sample pad opens its config menu — the right-click equivalent, which was
  // desktop-only (so inaccessible on touch). Shared by SMP + GLBL; tap still triggers immediately.
  const smpLong = useLongPress<SamplerPad>((pad, x, y) => { if (locked) return; if (pad.route === "master") { if (pad.kind !== "empty") setSmpMenu({ i: pad.index, x, y }); } else setSmpEdit({ i: pad.index, x, y }); });
  // Press a GLOBAL pad: empty → file picker; filled → trigger (SHIFT = clear). Same grammar as SMP.
  const glbDown = (pad: SamplerPad) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    if (!sampler) return;
    if (pad.kind === "empty") { openGlbPicker(pad.index); return; }
    if (shift) { sampler.clearPad(pad.index); refresh(); return; }
    if (pad.mode === "loop" || pad.mode === "bounce") pad.playing ? sampler.stop(pad.index) : sampler.trigger(pad.index);
    else sampler.trigger(pad.index);
    refresh();
  };
  // Right-click an FX pad = REVEAL its effect's control surface in the rack below (tweak / "mode
  // making"). No load — the device is already a live resident; this just selects its tab. CENS has
  // no backing device, so it has nothing to reveal. (Touch reveals via the rack tabs directly.)
  // Right-click an FX pad = open that effect's own menu, exactly as right-clicking a sampler pad
  // opens that pad's. (Touch reaches the same controls the other way: a press reveals the device's
  // panel in the rack below, and a long-press on an FX pad cannot open a menu because a long press
  // IS the momentary throw.)
  const fxReveal = (e: React.MouseEvent, slot: number) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    e.preventDefault();
    const kind = padsForDeck(deck)[slot]?.kind;
    if (kind) fxCtlRef?.current?.openMenu(kind, e.clientX, e.clientY);
  };
  // The gesture itself lives in fxPads (shared by touch, keyboard and MIDI) — this is just the
  // pointer transport for it.
  const fxPadDown = (e: React.PointerEvent, slot: number) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const { fired, off, repeat, kind, alt } = fxPadPress(deck, id, slot, shift || e.shiftKey); // SHIFT → toggle the latch
    if (repeat) return;
    if (fired) emit({ kind: "board", deck: id, id: "fxPad", phase: "down", arg: fxPadArg(deck, slot, alt) });
    if (off) emit({ kind: "board", deck: id, id: "fxPad", phase: "up", arg: fxPadArg(deck, slot) });
    // ★ PRESS IS REVEAL. You threw it, so it is what you are looking at — which closes the hole
    // chains opened, where a pad could engage something that was not on screen.
    if (kind) fxCtlRef?.current?.selectKind(kind);
    refresh();
  };
  const fxPadUp = (slot: number, el?: HTMLElement) => {
    if (locked) return; // watch-only: see the lock note above changePadMode
    const rel = fxPadRelease(deck, id, slot);
    if (rel) emit({ kind: "board", deck: id, id: "fxPad", phase: "up", arg: fxPadArg(deck, slot, rel === "alt") });
    // ★ Drop the focus a click leaves behind. Chrome shows :focus-visible on the last-clicked
    // element the moment you touch the KEYBOARD — so clicking a pad and then playing the bank
    // from 1-8 painted a focus ring on whichever pad you happened to click last, which reads as
    // one pad being mysteriously special. A pad is not a form control; it does not keep focus.
    el?.blur();
    refresh();
  };
  // The FX bank scrolls now instead of crushing (cues-loops.css) — but a pad thrown from
  // OFF-SCREEN (keyboard 1-8, MIDI, a co-DJ's board mirror) gave no clue it fired. Scroll
  // whichever pad is actually engaged into view, same idea as FxStrip's tab auto-scroll —
  // source-agnostic since it reacts to the resulting STATE, not the trigger. A no-op via
  // the browser's own "nearest" logic when it's already visible.
  const fxBankRef = useRef<HTMLDivElement>(null);
  const activeFxIdx = padsForDeck(deck).findIndex((pad) => pad && fxPadIsOn(deck, pad));
  useEffect(() => {
    if (deck.padMode !== "fx" && deck.padMode !== "fx2") return;
    if (activeFxIdx < 0) return;
    const el = fxBankRef.current?.children[activeFxIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeFxIdx, deck.padMode]);
  // ★ THE CHOKEPOINT FOR THIS BANK'S BUTTONS. Every act() site drives — jog/beat-jump, SKIP,
  // QUANTIZE, KEY, SYNC — and none of them looks, so the lock belongs here rather than repeated at
  // five call sites. They were guarded only by `.bank.locked { pointer-events: none }` and the stage
  // shield: the same "covered, not guarded" shape as the drops and the crossfader.
  const act = (fn: () => void) => () => {
    if (locked) return; // watch-only
    fn();
    refresh();
  };
  // Broadcast the deck's current playhead as a seek (after a jump/cue) so co-DJs follow.
  const emitSeek = () => emit({ kind: "transport", deck: id, action: "seek", position: deck.position() });
  // Loop-boundary adjust mode (Shift-IN / Shift-OUT armed) takes priority: the jog
  // buttons step the armed edge — until the loop is exited. Otherwise Shift (or a live
  // loop) moves the whole loop, and a plain press jumps the playhead — both by the deck's skip.
  // ★ A LIVE LOOP TRAVELS, AS ON THE KEYBOARD AND MIDI (operator, 2026-11-11: session sync audit):
  // the on-screen arrows beat-jumped the head inside an active loop while the keys moved the loop.
  // Adjust and move broadcast their absolute result themselves (deck.onLoopEdit).
  const jog = (beats: number) =>
    act(() => {
      const jogHow = jogMode({ adjusting: !!deck.adjusting, shift, loopActive: !!deck.loop?.active });
      if (jogHow === "adjust") deck.adjustStep(beats);
      else if (jogHow === "move") deck.moveLoop(beats);
      else {
        deck.beatJump(beats);
        emitSeek();
      }
    });
  // CUE-point action (set / jump-to-cue / START-on-shift). Shared by the plain CUE
  // button and — when a separate cue device is selected — the CUE fader's tap.
  // ★ CUE IS ONE STATE MACHINE FOR EVERY SURFACE (cueButton.ts, rekordbox / FLX4 rules): playing →
  // back to the mark and pause; paused elsewhere → set the mark; paused ON the mark → play while held,
  // release returns. The press does the work and the release ends a hold; there is no hold delay any
  // more, so taps at the mark each play a burst from it. Watch-only decks never reach it (`locked`).
  const cuePress = () => {
    if (locked) return; // watch-only: the cue moves this device's playhead
    cueDown(deck, id, emit, shift);
    refresh();
  };
  const cueRelease = () => {
    if (locked) return;
    cueUp(deck, id, emit);
    refresh();
  };
  // The CUE fader's tap (a separate cue device): a press and its release, at once.
  const cueAction = () => {
    cuePress();
    cueRelease();
  };

  return (
    <div className={`bank ${mirror ? "mirror" : ""} ${shift ? "shifted" : ""} ${inShiftedMode ? "in-shifted-mode" : ""} ${deck.adjusting ? "adjusting" : ""} ${focused ? "focused" : ""} ${expanded ? "expanded" : ""} ${collapsed ? "collapsed" : ""} ${locked ? "locked" : ""} page-${page}`} data-deck={id} data-knobs={knobs} style={{ ["--accent" as string]: accent }} onPointerDownCapture={onFocus}>
      <div className="bank-main" ref={setStackEl}>
        {/* Beat-jump / loop-move row (SHIFT remaps it to move the loop; the ⌗ in
            the middle is the grid magnet, or the skip selector under SHIFT). */}
        <div className="jog">
          <button className="jog-btn" title={deck.adjusting ? `Nudge ${deck.adjusting} marker back` : shift || deck.loop?.active ? "Move loop back" : "Jump back"} data-hw={hw(id, "jogBack")} onClick={jog(-deck.skipBeats)}>◀◀<span className="kbd">↓</span></button>
          <button className="jog-btn" title={deck.adjusting ? `Nudge ${deck.adjusting} marker back a beat` : shift || deck.loop?.active ? "Move loop back a beat" : "Back a beat"} data-hw={hw(id, "jogBackBeat")} onClick={jog(-1)}>◀<span className="kbd">←</span></button>
          {shift ? (
            <button
              className="jog-btn mag skip"
              data-hw={hw(id, "jumpSizeUp", "jumpSizeDown")}
              title={skipTitle(deck.skipBeats)}
              onClick={act(() => {
                deck.skipBeats = nextSkip(deck.skipBeats);
                emit({ kind: "skip", deck: id, beats: deck.skipBeats });
              })}
            >
              {skipLabel(deck.skipBeats)}
              <span className="kbd">G</span>
            </button>
          ) : (
            <button
              className={`jog-btn mag ${deck.quantizing ? "on" : ""}`}
              data-hw={hw(id, "grid")}
              onClick={act(() => {
                onGridLock();
              })}
            >
              ⌗<span className="kbd">G</span>
            </button>
          )}
          <button className="jog-btn" title={deck.adjusting ? `Nudge ${deck.adjusting} marker forward a beat` : shift || deck.loop?.active ? "Move loop forward a beat" : "Forward a beat"} data-hw={hw(id, "jogFwdBeat")} onClick={jog(1)}>▶<span className="kbd">→</span></button>
          <button className="jog-btn" title={deck.adjusting ? `Nudge ${deck.adjusting} marker forward` : shift || deck.loop?.active ? "Move loop forward" : "Jump forward"} data-hw={hw(id, "jogFwd")} onClick={jog(deck.skipBeats)}>▶▶<span className="kbd">↑</span></button>
        </div>

        {/* SLIP moved to a Controls setting (it's a scrub behaviour); BRAKE is the Vinyl
            Speed pause brake; REV/CENSOR stay engine-only (reuse: sampler bounce, FX). */}

        {/* Manual loop strip — ALWAYS visible (IN / OUT / EXIT), constant across pad modes. */}
        <div className="loops">
          {/* IN / OUT drop the loop boundaries; while looping a plain press picks that edge up for
              the jog / a drag / the arrows, and SHIFT-IN / SHIFT-OUT move it to the playhead.
              RELOOP/EXIT toggles the loop; SHIFT clears it outright. */}
          <button
            className={`loop-btn ${deck.loopInPoint != null ? "armed" : ""} ${deck.adjusting === "in" ? "adjust" : ""}`}
            data-hw={hw(id, "loopIn")}
            title={deck.adjusting === "in" ? "Tap to put the loop-in edge down" : deck.loop?.active ? "Pick up the loop-in edge: the jog, a drag or the arrows move it (snaps to grid when ⌗ is on) · SHIFT: move it to the playhead" : "Loop in"}
            onClick={(e) => {
              // Already armed → a plain tap disarms (no need to re-hold Shift to release).
              if (locked) return; // watch-only: a loop is the host's to place
              if (shift || e.shiftKey) deck.loopIn(); // SHIFT: move the in edge to the playhead
              else deck.pressIn(); // while looping: pick the edge up for the jog (rekordbox / FLX4)
              refresh();
            }}
          >
            IN<span className="kbd">Q</span>
          </button>
          <button
            className={`loop-btn ${deck.adjusting === "out" ? "adjust" : ""}`}
            data-hw={hw(id, "loopOut")}
            title={deck.adjusting === "out" ? "Tap to put the loop-out edge down" : deck.loop?.active ? "Pick up the loop-out edge: the jog, a drag or the arrows move it (snaps to grid when ⌗ is on) · SHIFT: move it to the playhead" : "Loop out"}
            onClick={(e) => {
              // Already armed → a plain tap disarms (no need to re-hold Shift to release).
              if (locked) return; // watch-only
              if (shift || e.shiftKey) deck.loopOut(); // SHIFT: move the out edge to the playhead
              else deck.pressOut(); // while looping: pick the edge up for the jog
              refresh();
            }}
          >
            OUT<span className="kbd">W</span>
          </button>
          <button
            className={`loop-btn ${deck.loop?.active ? "on" : ""}`}
            data-hw={hw(id, "loopExit")}
            disabled={!deck.loop}
            title={shift ? "Clear the loop" : deck.loop && !deck.loop.active ? "Reloop" : "Exit loop"}
            onClick={(e) => {
              if (locked) return; // watch-only
              // Each broadcasts its own result (a clear wipes the region on receivers too).
              if (shift || e.shiftKey) deck.clearLoop();
              else if (deck.loop?.active) deck.exitLoop();
              else deck.reloop();
              refresh();
            }}
          >
            {shift ? "CLEAR" : deck.loop && !deck.loop.active ? "RELOOP" : "EXIT"}
            <span className="kbd">E</span>
          </button>
        </div>

        {/* Pad bank: a CUE / LOOP mode selector swaps ONLY these 8 pads — hot cues, or the
            beat-loop sizes (folds the old separate loop-size row in). */}
        {/* Order mirrors the FLX4's physical bank buttons left-to-right: CUE · FX · LOOP · SMP
            (HOT CUE / PAD FX1 / BEAT JUMP / SAMPLER); U·I·O·P read across in the same order. */}
        {/* Hold SHIFT and the four mode buttons reveal their shifted peers (LOOP→ROLL, SMP→SONG;
            CUE/FX peers reserved) — more modes without overloading the pads. */}
        <div className={`pad-mode ${shift ? "shifted" : ""}`}>
          {PAD_MODE_BTNS.map(({ base, label, shiftLabel, kbd }) => {
            if (base === "sampler" && !sampler) return null;
            const peer = PAD_MODE_SHIFT[base];
            const hasPeer = peer !== base; // cue maps to itself = no shift peer (blank slot)
            const activeIsPeer = hasPeer && deck.padMode === peer; // currently IN the shifted mode (e.g. ROLL)
            const activeIsBase = deck.padMode === base;
            // Show the shifted label when you're IN the peer mode (persists after releasing shift —
            // so the button never lies about which layer you're in) OR while previewing via shift.
            const showPeer = hasPeer && (activeIsPeer || shift);
            // Click target: a PLAIN click always lands on the base (so it RETURNS from the peer, e.g.
            // FX2→FX); only shift goes to the peer. (`showPeer` drives the label/highlight, NOT this —
            // using it here trapped you in the peer, since showPeer stays true while you're in it.)
            const eff = shift && hasPeer ? peer : base;
            const reserved = showPeer && PAD_MODE_RESERVED.has(peer); // a labelled-but-unwired peer
            const lbl = showPeer ? shiftLabel : label;
            const on = showPeer ? activeIsPeer : activeIsBase; // highlight tracks the ACTUAL active mode
            const isSmp = base === "sampler";
            const smpRec = isSmp && (takePhase === "recording" || takePhase === "overdub" || takePhase === "armed");
            return (
              <button
                key={base}
                data-hw={hw(id, `padMode${base[0].toUpperCase()}${base.slice(1)}`)}
                disabled={reserved}
                className={`${on ? "on" : ""} ${showPeer ? "alt" : ""} ${reserved ? "reserved" : ""} ${smpRec ? "smp-rec" : ""}`}
                title={reserved ? `${shiftLabel} — coming soon` : activeIsPeer ? `In ${shiftLabel} (shifted) mode` : isSmp ? "Right-click / long-press: note repeat & loop recording" : undefined}
                onClick={() => { if (!reserved) changePadMode(eff); }}
                {...(isSmp ? { onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); if (!locked) setSmpOpts({ x: e.clientX, y: e.clientY }); }, ...smpOptsLong.bind(null) } : {})}
                {...(base === "cue" ? { onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); if (!locked) setCueOpts({ x: e.clientX, y: e.clientY }); }, ...cueOptsLong.bind(null) } : {})}
              >
                {lbl}<span className="kbd">{kbd}</span>
                {isSmp && repeatDiv && <span className="pad-mode-badge">{repeatDiv}{repeatTriplet ? "T" : ""}</span>}
                {isSmp && !repeatDiv && on && kitBank > 0 && <span className="pad-mode-badge">{"ABCDEFGH"[kitBank]}</span>}
              </button>
            );
          })}
        </div>

        {(deck.padMode === "loop" || deck.padMode === "roll") && (
        <div className={`loop-sizes ${deck.padMode === "roll" ? "roll-mode" : ""}`}>
          {LOOP_SIZES.map((s, i) => {
            const active = deck.loop?.active && deck.loop.beats === s.n;
            return (
              <button
                key={s.n}
                data-hw={hw(id, `hotcue${i + 1}`, `beatLoop${i + 1}`)}
                className={`loop-btn ${active || rolling.current === s.n ? "on" : ""}`}
                title={deck.padMode === "roll" ? `Loop roll ${s.label} — hold` : `Beat loop ${s.label}`}
                onPointerDown={(e) => {
                  // Rolling lives ONLY in ROLL mode now (no more shift-hold-roll in LOOP — that
                  // fought the LOOP→ROLL mode switch). Press engages the loop, release snaps back.
                  if (locked) return; // watch-only
                  if (deck.padMode !== "roll") return;
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  rolling.current = s.n;
                  deck.setBeatLoop(s.n); // broadcasts its region via deck.onLoopEdit
                  refresh();
                }}
                onPointerUp={endRoll}
                onPointerCancel={endRoll}
                onClick={(e) => {
                  if (locked) return; // watch-only
                  if (deck.padMode === "roll") return; // ROLL handled by the pointer events above
                  if (shift || e.shiftKey) return; // LOOP-mode pad+shift is freed (was roll) — no-op
                  // Re-clicking the ACTIVE size exits; a different size resizes; else set.
                  if (active) deck.exitLoop();
                  else deck.setBeatLoop(s.n);
                  refresh();
                }}
              >
                {s.label}
                <span className="kbd">{i + 1}</span>
              </button>
            );
          })}
        </div>
        )}

        {(deck.padMode === "cue" || deck.padMode === "cue2") && (
        <div className={`hotcues ${deck.padMode === "cue2" ? "cue-bank2" : ""}`}>
          {Array.from({ length: HOT_CUE_BANK }, (_, p) => {
            // CUE pads are hot cues 1–8, CUE 2 pads 9–16: `i` is the hot-cue SLOT, `p` the pad.
            const i = cueBankBase(deck.padMode) + p;
            const set = deck.slotIsSet(i);
            const isLoop = deck.hotLoops[i] != null;
            return (
              <button
                key={i}
                className={`pad ${set ? "set" : ""} ${isLoop ? "loop" : ""}`}
                data-cue={p + 1}
                data-hw={hw(id, `hotcue${p + 1}`)}
                title={shift ? "Clear cue" : isLoop ? "Recall loop" : set ? "Hot cue — plays from here, every press" : "Hot cue — tap to set"}
                // ★ ON THE PRESS, every time (operator, 2026-11-15: hot cues could not be spammed like
                // CUE and PLAY). It acted on the click (the release) and needed a 220 ms hold to sound
                // from a paused deck; quantizedHotCue now plays from the mark on any press.
                onPointerDown={(e) => {
                  if (locked) return; // watch-only
                  if (e.button !== 0) return;
                  if (shift || e.shiftKey) {
                    // SHIFT on a cue pad = clear, ALWAYS (the old shift=save-loop was the vestigial
                    // hotLoops path — a saved region is a SONG sample now, not a cue-pad loop).
                    deck.clearHotCue(i);
                    emit({ kind: "hotcue", deck: id, slot: i, action: "clear" });
                  } else {
                    quantizedHotCue(deck, id, i, emit, refresh);
                  }
                  refresh();
                }}
              >
                {shift && set ? <span className="pad-clr">CLR</span> : isLoop ? "↻" : i + 1}
                {!shift && !isLoop && set && sectionAt(deck.beatgrid, deck.hotCues[i]) && <span className="pad-sec">{sectionAt(deck.beatgrid, deck.hotCues[i])}</span>}
              </button>
            );
          })}
        </div>
        )}

        {/* SMP — the deck's 8 pads of the KIT (deck A: the bank's pads 1–8, B: 9–16), sounding through
            this channel. Empty = ＋ (grab the active loop / 4 beats); filled = tap to play, any track's sound. */}
        {deck.padMode === "sampler" && sampler && (
        <div className="hotcues smp-bank">
          {smpPads.map((pad, i) => (
            <button
              key={pad.index}
              className={`pad smp ${pad.kind === "empty" ? "" : "set"} ${pad.playing ? "playing" : ""} ${pad.stems ? "stemmed" : ""}`}
              data-cue={i + 1}
              data-hw={hw(id, `hotcue${i + 1}`)}
              title={
                pad.kind === "empty"
                  ? pad.hasTrack ? `Slice a region from deck ${id} · hold for mic / master / import` : "Record or import a sound"
                  : `${pad.name || "sample"} · ${pad.mode}${pad.stems ? ` · ${pad.stems.join("+")}` : ""} — tap to play · SHIFT = clear · right-click for options`
              }
              onPointerDown={(e) => { if (e.button === 0) smpDown(pad); }}
              onPointerUp={() => smpUp(pad)}
              onPointerLeave={() => smpUp(pad)}
              {...smpLong.bind(pad)}
              onContextMenu={(e) => { e.preventDefault(); setSmpEdit({ i: pad.index, x: e.clientX, y: e.clientY }); }}
              // ★ DROP A FILE ON ANY PAD (desktop): it is imported onto that pad.
              onDragOver={(e) => { if (!locked && e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.currentTarget.classList.add("drop"); } }}
              onDragLeave={(e) => e.currentTarget.classList.remove("drop")}
              onDrop={(e) => {
                e.currentTarget.classList.remove("drop");
                if (locked) return;
                const f = e.dataTransfer.files?.[0];
                if (!f) return;
                e.preventDefault();
                e.stopPropagation(); // the board's own drop (load a track) must not take it too
                void sampler.importClip(pad.index, f).then(() => refresh());
              }}
            >
              {shift && pad.kind !== "empty" ? <span className="pad-clr">CLR</span> : pad.kind === "empty" ? "+" : pad.name || i + 1}
              {!shift && pad.stems && <span className="pad-stem" aria-hidden="true">{pad.stems.map((s) => s[0].toUpperCase()).join("")}</span>}
              <span className="kbd">{i + 1}</span>
            </button>
          ))}
        </div>
        )}

        {/* GLOBAL (SMP-shift) — the account's 8 GLOBAL one-shots (master-routed, uploaded clips).
            The same bank as the top strip; here so the strip can become controls-only. Empty = ＋
            (file picker); filled = tap to play · SHIFT = clear · right-click for options. */}
        {deck.padMode === "global" && sampler && (
        <div className="hotcues smp-bank glb-bank">
          <input ref={glbFileInput} type="file" accept="audio/*" hidden onChange={onGlbFile} />
          {glbPads.map((pad, i) => (
            <button
              key={pad.index}
              className={`pad smp glb ${pad.kind === "empty" ? "" : "set"} ${pad.playing ? "playing" : ""} ${pad.uploading ? "uploading" : ""}`}
              data-cue={i + 1}
              data-hw={hw(id, `hotcue${i + 1}`)}
              title={
                pad.kind === "empty"
                  ? "Load an audio file into this global pad"
                  : `${pad.name || "sample"} · ${pad.mode} — tap to play · SHIFT = clear · right-click for options`
              }
              onPointerDown={(e) => { if (e.button === 0) glbDown(pad); }}
              onPointerUp={() => smpUp(pad)}
              onPointerLeave={() => smpUp(pad)}
              {...smpLong.bind(pad)}
              onContextMenu={(e) => { e.preventDefault(); if (pad.kind !== "empty") setSmpMenu({ i: pad.index, x: e.clientX, y: e.clientY }); }}
            >
              {shift && pad.kind !== "empty" ? <span className="pad-clr">CLR</span> : pad.kind === "empty" ? "＋" : pad.name || i + 1}
              <span className="kbd">{i + 1}</span>
            </button>
          ))}
        </div>
        )}

        {/* FX pad-mode: 8 fixed performance effects (Throws + Motion). All 8 are ALWAYS armed —
            every backing effect is a permanent dormant resident of the rack. Tap = throw (hold-FX
            glow while held); right-click = reveal that effect's panel below to dial it in. */}
        {deck.padMode === "fx" && (
        <div className="hotcues fx-bank" ref={fxBankRef}>
          {padsForDeck(deck).map((pad, i) => (
            <button
              key={pad?.label ?? `empty${i}`}
              className={`pad fx ${pad ? "" : "empty"} ${pad && fxPadIsOn(deck, pad) ? "playing latched" : ""}`}
              data-cue={i + 1}
              data-hw={hw(id, `hotcue${i + 1}`)}
              disabled={!pad}
              title={pad ? `${pad.label} — hold = live, SHIFT = latch · ${pad.hint} · right-click to tweak` : "Empty slot — add an effect to this chain in the rack below"}
              onPointerDown={(e) => fxPadDown(e, i)}
              onPointerUp={(e) => fxPadUp(i, e.currentTarget)}
              onPointerCancel={(e) => fxPadUp(i, e.currentTarget)}
              onContextMenu={(e) => fxReveal(e, i)}
            >
              {pad?.label ?? "—"}
              <span className="kbd">{i + 1}</span>
            </button>
          ))}
        </div>
        )}

        {/* FX2 pad-mode (FX shifted) = THE SECOND BANK: the same 8 pads aimed at the MASTER chain
            while FX follows focus (Deck.padChain). Mirrors rekordbox's PAD FX 1 / PAD FX 2, which
            are two independent banks of ASSIGNMENTS with identical momentary behaviour — not two
            gestures over one set. It also means focusing a stem chain no longer takes away the pads
            you were performing with: master stays one shift away.
            ★ THE BANK SAYS WHICH CHAIN IT IS ON, because the FX strip shows FOCUS and these pads do
            not follow it — the one place the two can disagree, and an unlabelled disagreement is
            how this bank accumulated three contradictory comments in the first place (9ee26ff4).
            Until 2026-09-10 this was an exact duplicate of the bank above. */}
        {/* FX2 (movePads.ts): FREEZE · SPIN · BRAKE · CUT, then the four stems on pads 5-8
            (2026-11-15). Same gesture as the FX bank; the stem pads are toggles. */}
        {deck.padMode === "fx2" && (
        <div className="hotcues fx-bank fx2-bank" ref={fxBankRef}>
          {padsForDeck(deck).map((pad, i) => (
            <button
              key={pad?.label ?? `e${i}`}
              className={`pad fx fx2 ${pad ? "" : "empty"} ${pad && fxPadIsOn(deck, pad) ? "playing" : ""}`}
              data-cue={i + 1}
              data-hw={hw(id, `hotcue${i + 1}`)}
              disabled={!pad}
              title={pad ? `${pad.label} — ${pad.hint} · hold = live, SHIFT = latch` : ""}
              onPointerDown={(e) => fxPadDown(e, i)}
              onPointerUp={(e) => fxPadUp(i, e.currentTarget)}
              onPointerCancel={(e) => fxPadUp(i, e.currentTarget)}
            >
              {pad?.label ?? "—"}
              <span className="kbd">{i + 1}</span>
            </button>
          ))}
        </div>
        )}

        {cueOpts && (
          <Menu
            x={cueOpts.x}
            y={cueOpts.y}
            head={`CUE ${id}`}
            cover={`.bank[data-deck="${id}"]`}
            onClose={() => setCueOpts(null)}
            acts={[{ glyph: "§", title: "Cue the sections (empty pads only)", onClick: () => { cueSections(); setCueOpts(null); } }]}
          >
            <div className="ctx-label">Sections</div>
            <div className="cue-sections" data-cue-sections>
              {deck.beatgrid?.phrases && deck.beatgrid.phrases.length ? (
                Array.from(deck.beatgrid.phrases, (t, k) => {
                  const nm = deck.beatgrid?.phraseNames?.[k];
                  return (
                    <span key={k} className="cue-sec" style={nm ? { color: SECTION_COLOR[nm] } : undefined}>
                      {nm ?? deck.beatgrid?.phraseLabels?.[k] ?? `P${k + 1}`}
                      <i>{`${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`}</i>
                    </span>
                  );
                })
              ) : (
                <span className="cue-sec">—</span>
              )}
            </div>
          </Menu>
        )}

        {smpOpts && sampler && (
          <Menu
            x={smpOpts.x}
            y={smpOpts.y}
            head={`SMP ${id}`}
            // ★ ONE PAGE ON EVERY SCREEN (operator, 2026-12-11: "the mobile equivalents to the desktop views").
            // A phone lays it over this deck's controls, a desk opens the same page as a popover at the
            // cursor; the verbs sit in its foot either way. It used to float at the tap on a phone and lose
            // its LOOP row off the bottom, and lose bank H and the triplet T off the side on a desk.
            cover={`.bank[data-deck="${id}"]`}
            drill
            fit
            className="smp-menu"
            onClose={() => setSmpOpts(null)}
            acts={[
              { glyph: shift ? "↶" : TAKE_REC_GLYPH[takePhase], title: shift ? "Undo the last take" : TAKE_REC_TITLE[takePhase], onClick: () => { takeRecPress(); setSmpOpts(null); } },
              { glyph: "↶", title: "Undo the last take", onClick: () => { if (locked || !take) return; take.undo(); refresh(); } },
              { glyph: "✕", title: "Clear this deck's loop", danger: true, onClick: () => { if (locked || !take) return; take.clear(); refresh(); setSmpOpts(null); } },
            ]}
          >
            {/* THE KIT BANK these pads play (deck A: its pads 1–8, deck B: 9–16) — shared with the song's kit. */}
            <div className="ctx-label">Kit bank</div>
            <div className="smp-modes" data-kit-banks>
              {"ABCDEFGH".split("").map((b, n) => (
                <button key={b} className={kitBank === n ? "active" : ""} title={`Bank ${b}: pads ${b}${id === "A" ? "1–8" : "9–16"}`} onClick={() => setKitBank(n)}>
                  {b}
                </button>
              ))}
            </div>
            {/* NOTE REPEAT: hold a pad and it repeats on this deck's grid. */}
            <div className="ctx-label">Repeat</div>
            <div className="smp-modes">
              <button className={repeatDiv === null ? "active" : ""} title="Off" onClick={() => { if (locked) return; setRepeatDiv(null); }}>
                OFF
              </button>
              {REPEAT_DIVS.map((d) => (
                <button key={d} className={repeatDiv === d ? "active" : ""} title={`Note repeat ${d}${repeatTriplet ? "T" : ""}`} onClick={() => { if (locked) return; setRepeatDiv(d); }}>
                  {d}
                </button>
              ))}
              <button className={repeatTriplet ? "active" : ""} title="Triplets" onClick={() => { if (locked) return; setRepeatTriplet(!repeatTriplet); }}>
                T
              </button>
            </div>
            {/* LOOP: the length REC lays on the next bar line. */}
            <div className="ctx-label">Loop</div>
            <div className="smp-modes">
              {TAKE_BARS.map((n) => (
                <button key={n} className={takeBars === n ? "active" : ""} disabled={takePhase !== "empty"} title={`${n} bar${n > 1 ? "s" : ""}`} onClick={() => { if (locked) return; setTakeBars(n); }}>
                  {n}
                </button>
              ))}
            </div>
          </Menu>
        )}
        {smpEdit && sampler && <SampleEditPop at={smpEdit} owner={{ id, hasStems: !!deck.hasStems }} sampler={sampler} locked={!!locked} onClose={() => setSmpEdit(null)} refresh={refresh} />}
        {smpMenu && sampler && (
          <Menu
            // On a phone the pad's menu takes over this deck's controls, as the effect menus do
            // (operator, 2026-11-17: "some menus clip out of bounds, apply this pattern on mobile").
            cover={`.bank[data-deck="${id}"]`}
            // …and on a desk the same page, sized to its content: PITCH was below the fold of a 240 px menu.
            drill
            fit
            className="smp-menu"
            x={smpMenu.x}
            y={smpMenu.y}
            // A pad's name is its BANK and its place in it (operator, 2026-11-09: "its not a pad its
            // local n or global n"): pads 0-7 are the GLOBAL bank, 8-15 / 16-23 each deck's LOCAL one.
            head={sampler.pads[smpMenu.i].route === "master" ? `GLOBAL ${smpMenu.i + 1}` : `LOCAL ${((smpMenu.i - 8) % 8) + 1}`}
            onClose={() => setSmpMenu(null)}
            acts={[
              // Glyphs, like every other menu in the app — these were sentences at the bottom of
              // their own second implementation. Re-slice only makes sense for a LOCAL region pad;
              // a global pad carries an uploaded file.
              { glyph: "✕", title: "Clear this pad", danger: true, onClick: () => { sampler.clearPad(smpMenu.i); setSmpMenu(null); refresh(); } },
            ]}
          >
            {/* A GLOBAL pad's menu (an uploaded clip). A deck pad opens its sample editor instead, which
                holds everything this did (SampleEditPop). */}
            <div className="ctx-label">Mode</div>
            {/* One letter each, like the stem cells above: S(hot) G(ate) L(oop) B(ounce). The words
                were the only thing in either menu still spelling itself out. */}
            <div className="smp-modes">
              {([
                { m: "oneshot", ch: "S", label: "One-shot" },
                { m: "gate", ch: "G", label: "Gate" },
                { m: "loop", ch: "L", label: "Loop" },
                { m: "bounce", ch: "B", label: "Bounce" },
              ] as const).map((x) => (
                <button key={x.m} className={sampler.pads[smpMenu.i].mode === x.m ? "active" : ""} title={x.label} aria-label={x.label} onClick={() => { sampler.setMode(smpMenu.i, x.m); refresh(); }}>
                  {x.ch}
                </button>
              ))}
            </div>
            <div className="ctx-label smp-lvl"><span>Level</span><span className="smp-lvl-val">{Math.round(sampler.pads[smpMenu.i].gain * 100)}%</span></div>
            <input className="smp-gain" type="range" min={0} max={1.5} step={0.05} value={sampler.pads[smpMenu.i].gain} onChange={(e) => { sampler.setGain(smpMenu.i, Number(e.target.value)); refresh(); }} />
            {/* Pitch: varispeed repitch in semitones (play one grab as any note). Dbl-click the row label to reset. */}
            <div className="ctx-label smp-lvl" onDoubleClick={() => { sampler.setPitch(smpMenu.i, 0); refresh(); }}><span>Pitch</span><span className="smp-lvl-val">{sampler.pads[smpMenu.i].pitch > 0 ? "+" : ""}{sampler.pads[smpMenu.i].pitch} st</span></div>
            <input className="smp-gain smp-pitch" type="range" min={-12} max={12} step={1} value={sampler.pads[smpMenu.i].pitch} onChange={(e) => { sampler.setPitch(smpMenu.i, Number(e.target.value)); refresh(); }} />
          </Menu>
        )}

        {/* The − / + nudge steppers and the ±range pill buttons that used to live here are both
            gone now — TEMPO/KEY are adjusted by drag/scroll/tap on the cells themselves below,
            and Minus/Equal still nudge a semitone/0.5% from the keyboard (pitchDown/pitchUp,
            unchanged — only the on-screen buttons went away, not the bindings). */}

        <div className="bank-load">
          {cueFader ? (
            /* A separate cue device is selected → CUE is a headphone-level "buttonoid"
               (like TRIM/TEMPO): TAP = the cue-point action (set / jump / START-on-shift,
               unchanged), DRAG / SCROLL = this deck's PFL level into the cue device.
               Double-tap kills the cue level. Local monitor only — never broadcast. */
            <ValueCell
              className={`cue cue-fader ${deck.cueLevel > 0 ? "cue-on" : ""}`}
              label={shift ? "START" : "CUE"}
              value={deck.cueLevel}
              min={0}
              max={1}
              step={0.02}
              reset={0}
              kbd="C"
              hw={hw(id, "cue")}
              onTap={() => { cueAction(); refresh(); }}
              onChange={(v) => { deck.setCueLevel(v); refresh(); }}
              format={(v) => `${Math.round(v * 100)}`}
            />
          ) : (
            <button
              className="hw-btn cue"
              data-hw={hw(id, "cue")}
              title={shift ? "Jump to start" : "Cue — playing: back to the mark and pause · paused: set the mark · on the mark: hold to play from it"}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture?.(e.pointerId);
                cuePress();
              }}
              onPointerUp={cueRelease}
              onPointerCancel={cueRelease}
            >
              {shift ? "START" : "CUE"}
              <span className="kbd">C</span>
            </button>
          )}
          {/* PLAY is a button-knob (like the stem cells): tap = play/pause (Shift =
              reset channel), scroll / drag = TRIM gain, shown as a percentage. Double-
              click resets trim to unity. The board's TRIM knob drives the same value. */}
          <ValueCell
            className={`play ${deck.playing ? "playing" : ""} ${shift ? "resetting" : ""}`}
            hw={hw(id, "play")}
            // ★ UNDER SHIFT THE CELL SAYS WHAT IT DOES, WHOLE (operator, 2026-11-17: "replace the number and
            // glyphs with reset instead of making it a little illegible thing on top"): RESET in place of the
            // trim and the play / pause glyphs, not a tiny label over them.
            label="" /* no "TRIM": the glyphs and the number say what it is (operator) */
            value={deck.trim}
            min={0}
            max={2}
            pivot={1}
            kbd="⎵"
            onTap={() => {
              if (locked) return; // watch-only
              if (shift) {
                deck.setTempo(0);
                deck.setFilter(0);
                deck.setTrim(1);
                deck.resetEq(); // gains → 0 dB and every band node back to its default frequency
                deck.setPitch(0);
                deck.setLevel(1); // volume back to centre (unity)
                deck.resetStems(); // also reset stem faders → unity and un-mute all stems
                emit({ kind: "control", deck: id, param: "level", value: 1 });
                emitControls(id);
              } else {
                quantizedTogglePlay(deck, id, emit, refresh);
              }
              refresh();
            }}
            onChange={(v) => { if (locked) return; deck.setTrim(v); refresh(); emit({ kind: "control", deck: id, param: "trim", value: v }); }}
            format={(v) => (shift ? "RESET" : `${Math.round(v * 100)}`)}
          />
          <button
            className={`hw-btn shift ${shift ? "on" : ""}`}
            onClick={onToggleShift}
          >
            SHIFT
            <span className="kbd">⇧</span>
          </button>
        </div>

        {/* TEMPO + KEY knobs, bracketed by KEY-match (left) and SYNC (right) — swapped from
            SYNC-left/KEY-right so the on-screen order reads A···S left-to-right, matching
            where those two keys actually sit on the keyboard (A left of S). */}
        <div className="pitch-row">
          <button
            data-hw={hw(id, "keyMatch")}
            className={`hw-btn key ${deck.keyRole !== "off" || deck.pitch !== 0 ? "on" : ""} ${deck.keyRole === "master" ? "master" : ""} ${clash ? "suggest" : ""}`}
            title={
              clash
                ? `Key lock is off, so the key rides the tempo: this deck sounds in ${deck.liveKey?.camelot}, which clashes with ${otherLiveKey?.camelot} on the other deck. KEY matches them`
                : deck.keyRole === "master"
                ? "KEY MASTER — the other deck matches this one's key (tap to follow it instead)"
                : deck.keyRole === "slave"
                  ? "Key-locked — harmonically matched to the other deck (tap to release)"
                  : "Key match — harmonically shift to be compatible with the other deck"
            }
            // ★ App's pressKey emits the role AND both pitches in order (syncRoles.keyStateIntents); a
            // plain pitch emitted here after it would land on the far follower as a hand on the KEY
            // knob and release the lock it just took (operator, 2026-11-11: session sync audit).
            disabled={roleLocked}
            style={roleLocked ? { opacity: 0.35, cursor: "not-allowed" } : undefined}
            onClick={act(() => {
              if (roleLocked) return;
              onKey();
            })}
          >
            {/* Very narrow phones (same 380px breakpoint the chin already uses to drop its
                label text): the full word doesn't fit next to TEMPO/KEY/SYNC any more —
                fall back to the bare initial rather than let it clip mid-word. Role state
                (master/slave/on) still reads from colour, so the letter alone is enough. */}
            <span className="btn-label-full">{deck.keyRole === "master" ? "KMST" : "KEY"}</span>
            <span className="btn-label-short">K</span>
            <span className="kbd">A</span>
          </button>
          <ValueCell
            label="TEMPO"
            value={deck.tempo}
            min={-tempoRange}
            max={tempoRange}
            step={0.05}
            pivot={0}
            // While the outer ring bends the deck, the READOUT is the sounding tempo (useLiveRate), lit
            // like KEY's glide; the knob itself stays on the fader, where the bend returns to.
            className={bent ? "gliding" : ""}
            onChange={(v) => { if (locked) return; deck.setTempo(v); refresh(); emit({ kind: "control", deck: id, param: "tempo", value: v }); }}
            format={(v) => {
              const t = bent ? deck.liveTempo : v;
              return `${t > 0 ? "+" : ""}${t.toFixed(bent ? 2 : 1)}`;
            }}
            onTap={() => { onCycleTempoRange(); refresh(); }}
            kbd="F"
          >
            {/* Which of the 6 tempo-range tiers is active — a tap cycles it, this shows where
                you landed without needing digits (there's no room for "±50%" at mobile widths). */}
            <div className="range-ticks">
              {TEMPO_RANGES.map((r) => (
                <span key={r} className={`range-tick ${r === tempoRange ? "active" : ""}`} />
              ))}
            </div>
          </ValueCell>
          {/* Key lock: sits BETWEEN the two values it relates (not inside either one) — it's
              the relationship, not a property of TEMPO or KEY alone. A real bordered button
              (not a bare floating icon) with its own Z kbd hint — a dedicated key, not a ⇧F
              combo (that read as confusing: F already does something plain-pressed, and
              overloading its shift for a persistent toggle wasn't obvious). Shape/colour IS
              the state readout too: locked is quiet, unlocked swings the shackle open and
              picks up the board's shift-tint/glow language. */}
          <button
            data-hw={hw(id, "keylock")}
            className={`keylock-btn ${deck.keylock ? "locked" : "unlocked"} ${riding ? "riding" : ""}`}
            title={
              riding
                ? `Key lock OFF — the pitch is riding the tempo: ${deck.livePitchSemis - deck.pitch >= 0 ? "+" : ""}${(deck.livePitchSemis - deck.pitch).toFixed(2)} st. Tap to lock the key (or Z).`
                : deck.keylock
                ? "Key lock ON — pitch holds steady as tempo changes. Tap to decouple (or Z)."
                : "Key lock OFF — pitch rides with tempo, vinyl-style. Tap to relock (or Z)."
            }
            onClick={() => {
              if (locked) return; // watch-only
              const on = !deck.keylock;
              deck.setKeylock(on);
              emit({ kind: "toggle", deck: id, param: "keylock", value: on });
              refresh();
            }}
          >
            {riding ? (
              // The key is riding the tempo: the lock becomes a LINK, two joined links between
              // the two cells it chains (operator, 2026-11-17: the glow "is not very pleasing").
              <svg className="keylock-icon keylock-link" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <rect x="1.2" y="5.2" width="7.6" height="5.6" rx="2.8" />
                <rect x="7.2" y="5.2" width="7.6" height="5.6" rx="2.8" />
              </svg>
            ) : (
              <svg className="keylock-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <rect x="3" y="7" width="10" height="7" rx="1.5" />
                <path className="keylock-shackle" d="M5.5 7 V5.5 a2.5 2.5 0 0 1 5 0 V7" />
              </svg>
            )}
            <span className="kbd">Z</span>
          </button>
          <ValueCell
            label="KEY"
            value={deck.pitch}
            min={-pitchRange}
            max={pitchRange}
            step={1}
            pivot={0}
            // Tap/scroll still set the integer manual shift, but the READOUT shows the LIVE sounding
            // pitch (incl. the keylock-off Smart-Fader glide), so the cell isn't dead during a blend.
            className={`${Math.abs(deck.livePitchSemis - deck.pitch) > 0.05 ? "gliding" : ""} ${chainPulse ? "chain-pulse" : ""}`}
            onChange={(v) => { if (locked) return; deck.setPitch(Math.round(v)); refresh(); emit({ kind: "control", deck: id, param: "pitch", value: Math.round(v) }); }}
            format={() => {
              const live = deck.livePitchSemis;
              return Math.abs(live - deck.pitch) > 0.05
                ? `${live > 0 ? "+" : ""}${live.toFixed(1)}`
                : `${deck.pitch > 0 ? "+" : ""}${deck.pitch}`;
            }}
            onTap={() => { onCyclePitchRange(); refresh(); }}
            kbd="D"
          >
            <div className="range-ticks">
              {PITCH_RANGES.map((r) => (
                <span key={r} className={`range-tick ${r === pitchRange ? "active" : ""}`} />
              ))}
            </div>
          </ValueCell>
          <button
            data-hw={hw(id, "sync")}
            className={`hw-btn sync ${deck.syncRole !== "off" ? "on" : ""} ${deck.syncRole === "master" ? "master" : ""}`}
            title={
              deck.syncRole === "master"
                ? "MASTER — the other deck follows this one (tap to follow it instead)"
                : deck.syncRole === "slave" && deck.syncPhaseFree
                  ? "Tempo synced — your jog nudge holds the beat where you put it (tap to re-lock the beat to the grid)"
                  : deck.syncRole === "slave"
                  ? "Synced — following the other deck (tap to release)"
                  : "Beat sync — lock tempo + phase to the other deck"
            }
            // ★ No emitControls here any more: App's pressSync sends the role, the tempos and the align
            // seek in the order a receiver needs (syncRoles.syncStateIntents). Re-broadcasting the whole
            // strip after it put an unmarked tempo on the far follower, which released the lock.
            disabled={roleLocked}
            style={roleLocked ? { opacity: 0.35, cursor: "not-allowed" } : undefined}
            onClick={act(() => {
              if (roleLocked) return;
              onSync();
            })}
          >
            <span className="btn-label-full">{deck.syncRole === "master" ? "MASTER" : deck.syncRole === "slave" && deck.syncPhaseFree ? "BPM" : "SYNC"}</span>
            <span className="btn-label-short">{deck.syncRole === "master" ? "M" : "S"}</span>
            <span className="kbd">S</span>
          </button>
        </div>

        {/* STEMS foot: tap = mute / unmute, scroll/drag = level 0–150% (1 = unity).
            Dimmed when muted. HIDDEN entirely when the deck has no stems — mix-only
            mobile or the "Off" model — so the row doesn't sit there dead. It returns
            when stems exist locally (desktop split/neural) OR as a remote display in a
            session whose host streams its stem envelopes — but for a REMOTE deck only
            once those envelopes actually land (stemControlsReady), so the cells never sit
            above a single combined waveform while the host hasn't / can't stream them. */}
        {/* MOBILE stems are a global preference now (Settings ▸ Stems), not a per-deck button. */}
        {stemRow === "cells" ? (
        <div className="stems-row">
          {STEM_CELLS.map((s) => (
            <ValueCell
              key={s.name}
              label={s.label}
              kbd={s.kbd}
              active={deck.stemActive(s.name)}
              value={deck.stemLevel(s.name)}
              min={0}
              max={1.5}
              reset={1}
              onTap={() => {
                if (locked) return; // watch-only
                if (shift) {
                  deck.soloStem(s.name); // Shift+tap = solo this stem (mute the rest)
                  STEM_CELLS.forEach((c) => emit({ kind: "stem", deck: id, stem: c.name, on: deck.stemActive(c.name) }));
                } else {
                  deck.toggleStem(s.name);
                  emit({ kind: "stem", deck: id, stem: s.name, on: deck.stemActive(s.name) });
                }
                refresh();
              }}
              onChange={(v) => { if (locked) return; deck.setStemGain(s.name, v); refresh(); emit({ kind: "stemGain", deck: id, stem: s.name, value: v }); }}
              format={(v) => `${Math.round(v * 100)}`}
            />
          ))}
        </div>
        ) : stemRow === "loading" ? (
          // THIS deck's stems are on the way (its own fetch/separation, or a mirror whose envelopes
          // haven't landed). Same height as the cells, so the swap doesn't move the stack.
          <div className="stems-row stems-pending" aria-live="polite">
            <span className="stems-pending-dot" />
            Stems loading{stemPendingPct != null ? ` ${Math.round(stemPendingPct)}%` : "…"}
          </div>
        ) : stemRow === "reserve" ? (
          // No stems HERE, but the other deck shows a row: a silent spacer keeps two side-by-side
          // decks aligned. It says nothing (it used to say "loading", falsely) and collapses on a
          // phone, where the other deck is off screen. See stemRowState.ts.
          <div className="stems-row stems-reserve" aria-hidden="true">
            {/* Says what the space is (operator, 2026-11-17: "add a marker placeholder ... that says no
                stems"), at the stem cells' exact height so the two decks' FX racks line up. */}
            No stems
          </div>
        ) : null}

        {/* FX strip (bottom third) — the channel-strip device rack. The EQ tab is the
            full-width Pro-Q-style response curve (drag a node sideways = frequency,
            up/down = gain; mid wheel = bell width; right-click / double-click = reset).
            Further tabs are stacked effects (delay…); + adds one. */}
        <div className="eq-row">
          <FxStrip deck={deck} id={id} accent={accent} otherDeck={otherDeck} otherAccent={otherAccent} emitControls={emitControls} onSelect={onDeviceSelect} onOpenFx={() => setPage("fx")} fxPageOpen={page === "fx"} onCloseFx={() => setPage("perform")} ctlRef={fxCtlRef} locked={locked} />
        </div>

        {/* Channel volume — a horizontal level fader (rendered at the bank TOP via
            CSS order). Deck A mirrors so both decks grow outward from the centre. */}
        <LevelFader
          deck={deck}
          accent={accent}
          level={deck.level}
          gainDb={levelGainDb}
          label={id}
          mirror={id === "A"}
          onLevel={(v) => { if (locked) return; deck.setLevel(v); refresh(); emit({ kind: "control", deck: id, param: "level", value: v }); }}
        />
      </div>
    </div>
  );
}


/** A deck pad's SAMPLE EDITOR — and its whole menu (operator, 2026-12-11: the pad menu "is probably moot
 *  if we roll it all up into the sample editor, makes more sense"). A long-press or right-click on a filled
 *  pad opens it: the waveform, stems, mode, the knobs, and in the foot re-slice and clear. The same page as
 *  every other deck menu: it covers the deck on a phone, opens by the pad on a desk, sized to its content. */
function SampleEditPop({ at, owner, sampler, locked, onClose, refresh }: { at: { i: number; x: number; y: number }; owner: { id: "A" | "B"; hasStems: boolean }; sampler: SamplerApi; locked: boolean; onClose: () => void; refresh: () => void }) {
  const state = sampler.sampleOf(at.i);
  const pad = sampler.pads[at.i];
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  if (!pad) return null;
  const source = <PadSource pad={at.i} source={state?.source ?? null} hasTrack={!!pad.hasTrack} sampler={sampler} locked={locked} onDone={refresh} />;
  // AN EMPTY PAD: only where its sound will come from.
  if (!state)
    return (
      <Menu cover={`.bank[data-deck="${owner.id}"] || main.stage`} drill fit={440} className="smp-menu samp-menu" x={at.x} y={at.y} head={`PAD ${(at.i % 8) + 1}`} onClose={onClose}>
        <div className="samp-line" data-ctl="source">
          {source}
        </div>
      </Menu>
    );
  // A CLIP (a recording / an imported file): no track around it and no stems of its own.
  const clip = isClip(state.source.videoId);
  return (
    <Menu
      // Its rows need more than a deck's section at touch size: then it covers the stage (ContextMenu coverPick).
      cover={`.bank[data-deck="${owner.id}"] || main.stage`}
      drill
      fit={440}
      className="smp-menu samp-menu"
      x={at.x}
      y={at.y}
      onClose={onClose}
      acts={
        locked
          ? []
          : [
              { glyph: "✕", title: "Clear this pad", danger: true, onClick: () => { sampler.clearPad(at.i); onClose(); refresh(); } },
            ]
      }
    >
      <SampleEditor
        state={state}
        locked={locked}
        peaksOf={sampler.peaksOf}
        onPlay={() => sampler.trigger(at.i)}
        onChange={(v, g) => !locked && sampler.editSample(at.i, v, g)}
        source={source}
        clipLen={clip ? sampler.clipLength(state.source.videoId) ?? state.source.end : undefined}
        stems={owner.hasStems && !clip ? { mask: stemsToMask(pad.stems), onCommit: (m) => { if (locked) return; sampler.setStems(at.i, m === 0 ? undefined : maskToStems(m)); refresh(); } } : undefined}
      />
    </Menu>
  );
}
