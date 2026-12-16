// useMidiRouting — the onMidiEvent dispatcher lifted out of App.tsx so a MIDI/control-surface
// agent owns this file instead of contending on App. PURE RELOCATION: the body is verbatim from
// App (sed-extracted); the App spine arrives via `deps`, destructured to the original names so the
// closure + its useCallback dep array are unchanged. Consumed by useMidi + useGamepad in App.
import { useCallback, useEffect, useMemo, useRef } from "react";
import { decideSpinFollow, SPIN_MAX_MS, SPIN_STILL_MS } from "./jogSpinFollow";
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import { EQ_MIN_DB, EQ_MAX_DB, cueBankBase, type Deck, type DeckId, type SmartFader } from "@htl";
import { useRoom } from "@htl/room";
import type { MidiEvent } from "@htl/midi";
import { stepSkip, type Settings } from "@htl/state";
import type { LibraryHandle } from "../components/LibraryPanel";
import { pickupStep } from "./pickup";
import { fxPadRelease, fxPadArg } from "../components/fxPads";
import { quantizedPlay } from "../components/quantizedTransport";
import { useSpine } from "./spine";
import { cueUp } from "../components/cueButton";
import { deckAccess } from "./deckAccess";
import { fxParamIntent } from "@htl/room/fxWire";
import { showPress } from "../components/hwPress";
import { isGridEditing } from "@htl/audio/gridShift";
import { noteBrowse } from "../htl/state/browseCue";

/** Quantized loop-edge adjust on the jog: platter roll (track-seconds at 0.0025 s/tick) per beat
 *  step. 0.15 s = 60 ticks ≈ 30° of platter. */
const LOOP_ADJ_ROLL = 0.15;

export interface MidiRoutingDeps {
  settings: Settings;
  room: ReturnType<typeof useRoom>;
  focused: DeckId;
  setFocused: Dispatch<SetStateAction<DeckId>>;
  setZoomFor: (id: DeckId, next: number) => void;
  midiShift: Record<DeckId, boolean>;
  focusShift: boolean;
  shiftLatched: boolean;
  shiftHeld: boolean;
  emitSeekTo: (id: DeckId, pos: number) => void;
  onJogStart: (id: DeckId) => void;
  onJogEnd: (id: DeckId) => void;
  emitJog: (id: DeckId, delta: number) => void;
  /** Share a bend (frame-coalesced `board` bend; audit 2026-11-11). Optional for older callers. */
  emitBend?: (id: DeckId, delta: number) => void;
  canDriveDeckRef: MutableRefObject<(id: DeckId) => boolean>;
  /** The crossfader is a WHOLE-BOARD move — full control only, never a stage DJ (canDriveBoard). */
  boardLockedRef: MutableRefObject<boolean>;
  eqStemModeRef: MutableRefObject<boolean>;
  fxSelRef: MutableRefObject<Record<DeckId, number>>;
  handlersRef: MutableRefObject<Record<string, (deck: Deck, id: DeckId, s: boolean, arg?: number) => void>>;
  libRef: RefObject<LibraryHandle>;
  toggleLibrary: () => void;
  closeLibrary: () => void;
  lockedRef: MutableRefObject<boolean>;
  micVolSetRef: MutableRefObject<((v: number) => void) | null>;
  xfaderEnabledRef: MutableRefObject<boolean>;
  knobPickup: MutableRefObject<Record<string, { caught: boolean; last: number }>>;
  samplerCtl: MutableRefObject<{ trigger: (i: number) => void; release: (i: number) => void } | null>;
  smartFader: SmartFader;
  setMidiShift: Dispatch<SetStateAction<Record<DeckId, boolean>>>;
  setFocusShift: Dispatch<SetStateAction<boolean>>;
  setCrossfade: Dispatch<SetStateAction<number>>;
  setSmartFaderArmed: Dispatch<SetStateAction<boolean>>;
  setCueMixSt: Dispatch<SetStateAction<number>>;
  setCueLevelSt: Dispatch<SetStateAction<number>>;
  setMasterVolSt: Dispatch<SetStateAction<number>>;
  jogVinyl: MutableRefObject<Record<DeckId, boolean>>;
  latest: { readonly current: { zoom: Record<DeckId, number> } };
}

export function useMidiRouting(deps: MidiRoutingDeps) {
  const { engine, refresh, emitRef } = useSpine();
  const {
    settings,
    room,
    focused,
    setFocused,
    setZoomFor,
    midiShift,
    focusShift,
    shiftLatched,
    shiftHeld,
    emitSeekTo,
    onJogStart,
    onJogEnd,
    emitJog,
    emitBend,
    canDriveDeckRef,
    boardLockedRef,
    eqStemModeRef,
    fxSelRef,
    handlersRef,
    libRef,
    toggleLibrary,
    closeLibrary,
    lockedRef,
    micVolSetRef,
    xfaderEnabledRef,
    knobPickup,
    samplerCtl,
    smartFader,
    setMidiShift,
    setFocusShift,
    setCrossfade,
    setSmartFaderArmed,
    setCueMixSt,
    setCueLevelSt,
    setMasterVolSt,
    jogVinyl,
    latest,
  } = deps;
  // Every deck this hook changes comes from `decks.drive(id)` (null when this device may not drive
  // it), or from `decks.local(id)` for the jog hand's own feel. Never from the engine directly:
  // deckAccess.test.ts holds this file to that.
  const decks = useMemo(() => deckAccess(engine, (id) => canDriveDeckRef.current(id)), [engine, canDriveDeckRef]);

  // onMidiEvent-private accumulators (moved verbatim from App — used only by the dispatcher).
  const gridJog = useRef<{ A: number; B: number; timer: number }>({ A: 0, B: 0, timer: 0 });
  const jogTouched = useRef<Record<DeckId, boolean>>({ A: false, B: false });
  // FREE-SPIN FOLLOW (App/jogSpinFollow.ts). After a vinyl-mode touch-up the physical platter
  // keeps turning; while this holds a record for a deck, that deck's grab is still alive and its
  // CC 0x21 (jogBend) ticks drive the platter instead of bending/seeking. `released`/`lastTick` are
  // performance.now() ms. One shared checker timer ends a follow when the platter goes still.
  // `search` marks a PAUSED-ring search rather than a post-release spin: its cap counts from the
  // latest tick, so a long deliberate search is not cut off mid-turn.
  const spinFollow = useRef<Record<DeckId, { released: number; lastTick: number; search?: boolean } | null>>({ A: null, B: null });
  const spinTimer = useRef<number | null>(null);
  // A PLAYING deck's throw is handed to JogEngine's motor catch once measured (SPIN_MEASURE_MS), but
  // the FLX4 platter keeps spinning free for up to a few seconds after. Those 0x21 ticks are not a
  // ring nudge, so they are swallowed (no tempo bend) until the platter goes still. `lastTick` is
  // performance.now() ms.
  const spinDrain = useRef<Record<DeckId, { lastTick: number; from: number } | null>>({ A: null, B: null });
  // The latest jog callbacks/engine, for the timer (which outlives any one render's closure).
  const spinDeps = useRef({ decks, onJogEnd });
  spinDeps.current = { decks, onJogEnd };
  // End a follow: release the grab for real. The platter has settled, so JogEngine's coast starts
  // from the platter's actual (small or play-speed) velocity instead of a stale hand fling.
  const endSpinFollow = useCallback((id: DeckId) => {
    if (!spinFollow.current[id]) return;
    spinFollow.current[id] = null;
    const deck = spinDeps.current.decks.local(id);
    if (deck.grabbing) {
      if (deck.jogReturnsToPlay) spinDrain.current[id] = { lastTick: performance.now(), from: performance.now() };
      deck.scrubEnd();
      spinDeps.current.onJogEnd(id);
    }
    if (!spinFollow.current.A && !spinFollow.current.B && spinTimer.current != null) {
      clearInterval(spinTimer.current);
      spinTimer.current = null;
    }
  }, []);
  // Ask the rule whether a following deck has settled; hand it back if so.
  const checkSpinFollow = useCallback(
    (id: DeckId) => {
      const f = spinFollow.current[id];
      if (!f) return;
      const deck = spinDeps.current.decks.local(id);
      if (!deck.grabbing) {
        // Something else ended the grab (a transport action, a load): nothing left to hand back.
        spinFollow.current[id] = null;
        return;
      }
      const now = performance.now();
      const action = decideSpinFollow({
        returnsToPlay: deck.jogReturnsToPlay,
        vel: deck.jogVelocity,
        rate: deck.rate,
        msSinceTick: now - f.lastTick,
        msSinceRelease: now - f.released,
      });
      if (action === "handoff") endSpinFollow(id);
    },
    [endSpinFollow],
  );
  // The checker runs only while some deck is following; ~15 ms is well inside the 60 ms still
  // window, so a stopped platter is handed back promptly.
  const ensureSpinTimer = useCallback(() => {
    if (spinTimer.current != null) return;
    spinTimer.current = window.setInterval(() => {
      checkSpinFollow("A");
      checkSpinFollow("B");
    }, 15);
  }, [checkSpinFollow]);
  useEffect(
    () => () => {
      if (spinTimer.current != null) clearInterval(spinTimer.current);
    },
    [],
  );
  const loopAdjAcc = useRef<Record<DeckId, number>>({ A: 0, B: 0 });
  // SHIFT + ◀ / ▶ (jumpSizeDown / jumpSizeUp): which of the pair is down per deck, and whether this
  // press became the both-together chord (grid lock) — then neither button steps the size.
  const gridPair = useRef<Record<DeckId, { down: Set<number>; chord: boolean }>>({ A: { down: new Set(), chord: false }, B: { down: new Set(), chord: false } });
  const knobAcc = useRef<Record<string, number>>({});

  const onMidiEvent = useCallback(
    (ev: MidiEvent) => {
      if (lockedRef.current) return; // a watch-only participant can't drive the decks
      // A stepped-up listener may drive ONLY their own deck — block control aimed at the
      // other one (navigation/zoom stay free). A deck-less control event targets `focused`.
      // SHIFT + LOAD only MOVES THE LIBRARY CURSOR (to the deck's track), so it is navigation too.
      const evNav = ev.type === "zoom" || ev.type === "focus" || ev.type === "browse" || ev.type === "selector" || ev.type === "selectorHold" || ev.type === "library" || (ev.type === "load" && !!ev.shift);
      if (!evNav && !decks.drive((ev as { deck?: DeckId }).deck ?? focused)) return;
      // Map a 0..1 knob to dB with a centre detent at 0 dB (DJ EQ convention).
      const eqDb = (v: number) => (v < 0.5 ? EQ_MIN_DB * (0.5 - v) * 2 : EQ_MAX_DB * (v - 0.5) * 2);
      // Stem-volume knob curve: bottom = 0%, CENTRE = 100% (unity), top = 150% (overdrive).
      const stemKnobGain = (v: number) => (v <= 0.5 ? v * 2 : 1 + (v - 0.5));
      // 33⅓ rpm: 720 ticks = one turn = 1.8 s of record. ALWAYS 1:1 — a hand on the platter moves
      // the record exactly as far as vinyl would (operator, 2026-11-02: the scratch half of the old
      // sensitivity knob was cut; a scratch that is not 1:1 with the platter is not a scratch).
      const SEC_PER_TICK = 0.0025;
      // SHIFT + jog = fast track scan: a much coarser step so a flick sweeps the whole track to find
      // a cue (Mixxx uses ~×150 vs scratch). Settings ▸ Platter ▸ Search speed scales this alone.
      const SEARCH_SEC_PER_TICK = 0.05 * settings.jogSensitivity;
      // Jog (platter or ring) editing a loop edge. GRID LOCK on → integrate the motion and
      // spend it one beat at a time via adjustStep (a per-tick adjustBy snaps to the same
      // beat and never advances). Grid lock off → smooth continuous sub-beat adjustBy. One
      // beat per beat-interval of platter motion, so it tracks tempo.
      const loopAdjustJog = (deck: Deck, did: DeckId, sec: number) => {
        if (!deck.quantizing) {
          deck.adjustBy(sec);
          return;
        }
        // ★ ONE BEAT PER LOOP_ADJ_ROLL OF PLATTER (operator, 2026-11-06: loop edges on the jog are
        // "bothersome"). It was one beat per beat-INTERVAL of roll, i.e. ~190 ticks (≈ a quarter
        // turn) per beat at 128 bpm, slower still on slow tracks. Now a fixed ~30° per beat, any bpm.
        const acc = (loopAdjAcc.current[did] ?? 0) + sec;
        const steps = Math.trunc(acc / LOOP_ADJ_ROLL);
        if (steps !== 0) {
          for (let k = 0; k < Math.abs(steps); k++) deck.adjustStep(Math.sign(steps));
          loopAdjAcc.current[did] = acc - steps * LOOP_ADJ_ROLL;
        } else {
          loopAdjAcc.current[did] = acc;
        }
      };
      switch (ev.type) {
        case "shift": {
          // A per-deck controller SHIFT (FLX4) → that deck's shift. A DECKLESS shift
          // (the Starrypad's latching RECORD toggle) → a focus-following latch, so it
          // moves to whichever deck is focused while it's on. Scoped per deck, never both.
          if (ev.deck) {
            const d = ev.deck;
            setMidiShift((m) => (m[d] === ev.down ? m : { ...m, [d]: ev.down }));
          } else {
            setFocusShift(ev.down);
          }
          break;
        }
        case "focus": {
          // A pad-style board (one control set, no per-deck duplication) switches which
          // deck it drives — make ev.deck the focused deck (same ring the keyboard uses).
          setFocused(ev.deck);
          break;
        }
        case "button": {
          // Deck omitted (focus-model board) → drive the focused deck. The effective
          // shift folds in HTL's shift state so e.g. the Starrypad PLAY honours the
          // record-latch (shift) → reset, even though its CC carries no shift bit.
          // Sampler pads are global (route by position), not a deck handler — fire the
          // strip directly. pressed=false releases (gate mode).
          const smp = /^sampler(\d+)$/.exec(ev.action);
          if (smp) {
            const idx = Number(smp[1]);
            if (ev.pressed) samplerCtl.current?.trigger(idx);
            else samplerCtl.current?.release(idx);
            break;
          }
          const id = ev.deck ?? focused;
          const deck = decks.drive(id);
          if (!deck) break;
          // The on-screen twin of this button goes down with it, here and on every screen in the room
          // (hwPress.ts; operator, 2026-11-16: presses on the FLX4 showed nothing on screen).
          showPress(id, ev.action, ev.pressed, (i) => emitRef.current(i));
          // ★ THE GRID PAIR (operator, 2026-11-10): SHIFT + ◀ or ▶ steps the jump size on RELEASE, so
          // that pressing the other one while it is down can be the chord instead: both together
          // toggle grid lock, at the moment the second goes down, and then neither steps.
          const dir = ev.action === "jumpSizeUp" ? 1 : ev.action === "jumpSizeDown" ? -1 : 0;
          if (dir) {
            const g = gridPair.current[id];
            if (ev.pressed) {
              g.down.add(dir);
              if (g.down.size === 2 && !g.chord) {
                g.chord = true;
                handlersRef.current.grid?.(deck, id, false); // grid lock (quantize) toggle, as G
              }
            } else if (g.down.delete(dir)) {
              if (!g.chord) {
                deck.skipBeats = stepSkip(deck.skipBeats, dir);
                emitRef.current({ kind: "skip", deck: id, beats: deck.skipBeats });
              }
              if (!g.down.size) g.chord = false;
            }
            refresh();
            break;
          }
          // MOMENTARY shifted pad-modes: on key-up, ROLL snaps back on-beat (slip) and FX2 throws
          // its effect OFF — that on-while-held behaviour is exactly what distinguishes them from
          // LOOP / FX, which latch. Every other action ignores the release (it already acted on
          // press). Handle it BEFORE the pad-bank switch so a release never reflows the pad mode.
          if (ev.pressed === false) {
            // The CUE button's release ends a hold on the mark (cueButton.ts). It used to be dropped
            // with every other release, so the controller's CUE could never play from the mark.
            if (ev.action === "cue") {
              cueUp(deck, id, (i) => emitRef.current(i));
              refresh();
              break;
            }
            const rel = /^hotcue(\d)$/.exec(ev.action);
            if (rel) {
              const i = Number(rel[1]) - 1;
              if (deck.padMode === "roll") {
                // ★ The roll's RESULT (inactive loop + the snap-back position) goes out through
                // deck.onLoopEdit; the bare "exit" sent here left receivers at the wrapped position
                // (operator, 2026-11-11: session sync audit).
                deck.rollOut();
                refresh();
              } else if (deck.padMode === "fx" || deck.padMode === "fx2") {
                // ★ PARITY. A controller pad releases through the SAME gesture the finger and the
                // key use — quick release latches, held release lets go — instead of fx2 being the
                // only surface that could hold. The press half already shares it: MIDI routes
                // hotcueN through the same HANDLERS entry the keyboard does.
                const rel = fxPadRelease(deck, id, i);
                if (rel) emitRef.current({ kind: "board", deck: id, id: "fxPad", phase: "up", arg: fxPadArg(deck, i, rel === "alt") });
                refresh();
              }
            }
            break;
          }
          // Effective shift. A DECK-ADDRESSED hardware button (FLX, ev.deck set) uses ONLY its
          // own shift (its SHIFT byte or that deck's latch) — never the focus-model/keyboard
          // shift. Otherwise a latched/held shift would silently turn the FOCUSED deck's ▶ into
          // move-loop, so "jog forward" died intermittently on whichever deck had focus (deck B).
          // The focus-model shift (focusShift/latch/keyboard) only applies to a DECKLESS board.
          // ★ A BINDING THAT FIXES ITS SHIFT KEEPS IT (operator, 2026-11-06: SHIFT+SYNC "key sync … the
          // button map does not work"). The FLX4 sends SHIFT+SYNC as its own note, bound to keyMatch
          // with shift forced OFF, but the deck's held SHIFT (midiShift) still turned it into
          // keyMatch's SHIFTED action, reset-pitch, so key sync never engaged.
          const sh = ev.shiftFixed ? ev.shift : ev.shift || midiShift[id] || (ev.deck == null && (focusShift || shiftLatched || shiftHeld));
          // Hardware pad bank → HTL pad mode. The FLX emits a distinct note block per base bank, so a
          // pad press tells us which bank the player is physically in; switch the deck to match BEFORE
          // routing — otherwise every bank stays stuck on whatever software mode was set (all CUE). We
          // only switch when the FAMILY differs, so an active shifted peer (ROLL/FX2/GLBL, set from the
          // shifted bank button) survives a plain pad hit in the same family.
          if (ev.padBank) {
            // A SHIFTED peer's own block (FLX4: CUE2 0x40, FX2 0x50, ROLL 0x60, GLOBAL 0x70) names its
            // mode exactly; a base block only says the family, so a live peer survives it.
            const peer = ev.padBank === "cue2" || ev.padBank === "fx2" || ev.padBank === "roll" || ev.padBank === "global";
            const family = deck.padMode === "fx2" ? "fx" : deck.padMode === "roll" ? "loop" : deck.padMode === "global" ? "sampler" : deck.padMode === "cue2" ? "cue" : deck.padMode;
            // The shifted sampler bank (GLOBAL) is the sampler now: GLBL is gone.
            const want = ev.padBank === "global" ? "sampler" : ev.padBank;
            if (want === "sampler" ? deck.padMode !== "sampler" : peer ? deck.padMode !== want : family !== want) {
              deck.setPadMode(want);
              emitRef.current({ kind: "board", deck: id, id: "padMode", arg: want });
            }
          }
          // Pad workflow: triggering an EXISTING hot cue or a beat loop WHILE PAUSED drops
          // into playback (a pad press "launches"). Velocity-sensitive: a SOFT tap just
          // jumps (audition the spot, stay paused), a FIRM hit plays. Saving a new cue
          // (empty slot) or a shifted action (clear) never plays. Velocity-less buttons
          // (CC) treat as firm. Scoped to the controller — keyboard unchanged.
          const wasPaused = !deck.playing;
          const cueSlot = /^hotcue(\d)$/.exec(ev.action);
          // ★ ONLY A HOT-CUE BANK LAUNCHES (operator, 2026-11-09: "in fx1 the first pad triggers play").
          // The hotcueN action is every bank's pad N, so with hot cue 1 set, PAD FX pad 1 (or a
          // sampler / beat-jump pad) on a paused deck read as "an existing cue" and started it.
          const inCueBank = deck.padMode === "cue" || deck.padMode === "cue2";
          const hadCue = cueSlot && inCueBank ? deck.hotCues[cueBankBase(deck.padMode) + Number(cueSlot[1]) - 1] != null : false;
          const isLoop = /^beatLoop\d$/.test(ev.action);
          const firm = (ev.velocity ?? 127) >= 40; // soft tap < 40 = jump only
          handlersRef.current[ev.action]?.(deck, id, sh); // sets / resizes / EXITS the loop (shared toggle)
          // Triggering an existing cue, or NEWLY engaging a loop, while paused launches
          // playback (firm hit only). EXITING a loop (now inactive) must not start it.
          if (wasPaused && !sh && firm && !deck.playing && !deck.quantizePending && (hadCue || (isLoop && deck.loop?.active))) {
            quantizedPlay(deck, id, (i) => emitRef.current(i), refresh); // grid lock: the launch lands in step
          }
          refresh();
          break;
        }
        case "beatjump": {
          const deck = decks.drive(ev.deck);
          if (!deck) break;
          deck.beatJump(ev.beats);
          emitSeekTo(ev.deck, deck.position());
          refresh();
          break;
        }
        case "fader": {
          if (ev.target === "crossfader") {
            const x = (ev.value - 0.5) * 2;
            // Smart Fader armed → the fader scrubs the auto-transition (tempo morph + bass swap);
            // it drives engine.setCrossfade itself + manipulates both decks, so don't double-apply.
            // Gate on the live instance flag (always current), not the React-mirror ref.
            // ★ THE BOARD LOCK, NOT `controlling`. A stepped-up listener holds controlling=true and
            // one deck; the crossfader needs both, so the server drops the intent (canDriveIntent)
            // while this line already moved the local engine. The on-screen fader guards at its
            // mutator; the hardware fader never did.
            if (boardLockedRef.current) break;
            if (smartFader.isArmed) {
              smartFader.onCrossfade(x);
              setCrossfade(x);
              if (!smartFader.isArmed) setSmartFaderArmed(false); // throw completed → stood down
              if (room.controlling) room.sendIntent({ kind: "crossfade", value: x });
              refresh();
              break;
            }
            if (!xfaderEnabledRef.current) break; // SMART FADER (shift) disabled → ignore the crossfader
            setCrossfade(x);
            engine.setCrossfade(x);
            if (room.controlling) room.sendIntent({ kind: "crossfade", value: x });
            break;
          }
          // Global headphone / mic knobs (no deck): the FLX 🎧 MIX + 🎧 LEVEL + a mappable mic level.
          if (ev.target === "fxWetDry") {
            // BEAT FX LEVEL/DEPTH → the focused deck's SELECTED effect wet/dry ("mix"). Mirror
            // the on-screen knob exactly: set + broadcast the param + refresh so the MIX cell
            // (which reads the live param) actually moves. (No-op if the EQ tab is selected.)
            const fid = ev.deck ?? focused;
            const slot = fxSelRef.current[fid];
            const fdeck = decks.drive(fid);
            if (!fdeck) break;
            fdeck.setFxParam(slot, "mix", ev.value);
            emitRef.current(fxParamIntent(fdeck, fid, slot, "mix", ev.value));
            refresh();
            break;
          }
          if (ev.target === "cueMix") {
            engine.setCueMix(ev.value);
            setCueMixSt(ev.value); // keep the on-screen buttonoid in step with the knob
            break;
          }
          if (ev.target === "cueLevel") {
            engine.setCueLevel(ev.value);
            setCueLevelSt(ev.value);
            break;
          }
          if (ev.target === "micLevel") {
            engine.setMicLevel(ev.value);
            micVolSetRef.current?.(ev.value); // mirror to the sampler-strip MIC cell display
            break;
          }
          if (ev.target === "master") {
            engine.setMasterVolume(ev.value);
            setMasterVolSt(ev.value); // keep the SMART buttonoid's ring/value in step with the knob
            break;
          }
          const id = ev.deck ?? focused;
          const deck = decks.drive(id);
          if (!deck) break;
          const ctl = emitRef.current;
          // ★ SHIFT + TEMPO FADER = KEY SHIFT (operator, 2026-11-06: "find a way to do key shifting,
          // possibly by using the same tempo slider during shift mode"), and ABSOLUTE like the tempo
          // (operator: "the same fix where it jumps so there is no dead zone and the mid point is dead
          // accurate where the groove is on the physical controller"). Held SHIFT, the slider position
          // IS the key: the centre groove = 0 semitones (a whole semitone of travel rounds to it), the
          // ends = ±the KEY range, same span as the on-screen KEY. The first shifted move snaps.
          // The tempo does not move during the gesture.
          if (ev.target === "tempo" && ev.shift) {
            if (!ev.deck) break;
            const r = settings.pitchRange;
            const semis = Math.max(-r, Math.min(r, Math.round((ev.value - 0.5) * 2 * r)));
            if (semis !== deck.pitch) {
              deck.setPitch(semis);
              ctl({ kind: "control", deck: id, param: "pitch", value: deck.pitch });
              refresh();
            }
            break;
          }
          if (ev.target === "tempo") {
            // ★ A SYNCED FOLLOWER IGNORES ITS HARDWARE TEMPO SLIDER (operator, 2026-11-03: "sync
            // problems when using sync/master"). SYNC moves the follower's tempo; the FLX4's slider
            // does not move with it, and any reading (a brush, the fader's own noise) would release
            // the lock and jump the tempo. A CDJ ignores a synced deck's slider; so does this.
            if (engine.syncRole(id) === "slave") break;
            // ★ THE TEMPO SLIDER IS ABSOLUTE: IT JUMPS (operator, 2026-11-06, choosing between the
            // three that cannot all hold while slider and tempo disagree, no dead zone, no jump, a true
            // midpoint: "let it jump so we dont have a dead zone and we keep the true mid point").
            // Pickup made a dead zone; end-stop scaling and catch-up each broke the midpoint. Now the
            // slider position IS the tempo (centre = 0 %): after SYNC, the screen, the auto-mixer or a
            // SHIFT+tempo key shift, the first move snaps the tempo to the slider.
            deck.setTempo((ev.value - 0.5) * 2 * settings.tempoRange);
            ctl({ kind: "control", deck: id, param: "tempo", value: deck.tempo });
            refresh();
            break;
          }
          // Soft-takeover for an ABSOLUTE pickup knob (Starrypad): don't move the param
          // until the knob value sweeps THROUGH its current value — so switching focus /
          // first touch never jumps. Once caught it tracks 1:1 (and reaches 0/max).
          // (The hardware TEMPO slider takes over scaled instead — above.)
          if (ev.pickup) {
            const t = ev.target;
            const key = t;
            let cur01: number | null = null;
            if (t === "level") cur01 = deck.level / 2;
            else if (t === "trim") cur01 = deck.trim / 2;
            else if (t === "pitch") cur01 = (deck.pitch + settings.pitchRange) / (2 * settings.pitchRange);
            else if (t === "stemDrums") cur01 = deck.stemLevel("drums") / 1.5;
            else if (t === "stemBass") cur01 = deck.stemLevel("bass") / 1.5;
            else if (t === "stemVocals") cur01 = deck.stemLevel("vocals") / 1.5;
            else if (t === "stemOther") cur01 = deck.stemLevel("other") / 1.5;
            else if (t === "filterHp") cur01 = deck.hpAmount;
            else if (t === "filterLp") cur01 = deck.lpAmount;
            if (cur01 != null) {
              const next = pickupStep(knobPickup.current[key], cur01, ev.value);
              knobPickup.current[key] = next;
              const caught = next.caught;
              if (!caught) break; // not caught yet → ignore so it never jumps
            }
          }
          switch (ev.target) {
            case "level":
              // The on-screen channel fader spans 0..2 (unity at centre), so map the
              // physical fader 1:1 across that whole range — top of throw = full boost.
              deck.setLevel(ev.value * 2);
              ctl({ kind: "control", deck: id, param: "level", value: deck.level });
              break;
            case "trim":
              deck.setTrim(ev.value * 2);
              ctl({ kind: "control", deck: id, param: "trim", value: deck.trim });
              break;
            // In stem mode (SMART CFX) the column of knobs rides stem volumes instead of EQ/filter,
            // going DOWN the line: HI→drums, MID→bass, LOW→vocals, CFX/filter→other — but ONLY when
            // this deck has separated stems; without them, fall THROUGH to EQ/filter so the knob is
            // never dead. Stem curve: bottom 0% · centre 100% (unity) · top 150% (overdrive).
            case "eqHi":
              if (eqStemModeRef.current && deck.stemControlsReady) { deck.setStemGain("drums", stemKnobGain(ev.value)); refresh(); break; }
              deck.setEqHigh(eqDb(ev.value));
              ctl({ kind: "control", deck: id, param: "eqHigh", value: deck.eqHigh });
              break;
            case "eqMid":
              if (eqStemModeRef.current && deck.stemControlsReady) { deck.setStemGain("bass", stemKnobGain(ev.value)); refresh(); break; }
              deck.setEqMid(eqDb(ev.value));
              ctl({ kind: "control", deck: id, param: "eqMid", value: deck.eqMid });
              break;
            case "eqLow":
              if (eqStemModeRef.current && deck.stemControlsReady) { deck.setStemGain("vocals", stemKnobGain(ev.value)); refresh(); break; }
              deck.setEqLow(eqDb(ev.value));
              ctl({ kind: "control", deck: id, param: "eqLow", value: deck.eqLow });
              break;
            case "filter":
              // The CFX/filter knob is the 4th stem (other) in stem mode; otherwise the colour filter
              // (always live now — its old on/off master is gone, so the knob can't be stuck off).
              if (eqStemModeRef.current && deck.stemControlsReady) { deck.setStemGain("other", stemKnobGain(ev.value)); refresh(); break; }
              deck.setFilter((ev.value - 0.5) * 2);
              ctl({ kind: "control", deck: id, param: "filter", value: deck.filterValue });
              break;
            case "filterHp":
              deck.setHpAmount(ev.value);
              ctl({ kind: "control", deck: id, param: "filter", value: deck.filterValue });
              break;
            case "filterLp":
              deck.setLpAmount(ev.value);
              ctl({ kind: "control", deck: id, param: "filter", value: deck.filterValue });
              break;
            case "pitch":
              // Span the configured KEY range (±settings.pitchRange semitones), same as
              // the on-screen KEY cell — was hardcoded ±12, which capped a board's pitch
              // knob at ±12 even when the range was widened to ±24.
              deck.setPitch(Math.round((ev.value - 0.5) * 2 * settings.pitchRange));
              ctl({ kind: "control", deck: id, param: "pitch", value: deck.pitch });
              break;
            case "stemDrums":
            case "stemBass":
            case "stemVocals":
            case "stemOther": {
              const stem = ({ stemDrums: "drums", stemBass: "bass", stemVocals: "vocals", stemOther: "other" } as const)[ev.target];
              deck.setStemGain(stem, stemKnobGain(ev.value)); // bottom 0% · centre 100% · top 150%
              ctl({ kind: "stemGain", deck: id, stem, value: deck.stemLevel(stem) });
              break;
            }
          }
          refresh();
          break;
        }
        case "knob": {
          // A relative encoder (endless knob) → nudge the target on the focused deck
          // from its CURRENT value by `delta` (a signed fraction of the full range).
          const id = ev.deck ?? focused;
          const deck = decks.drive(id);
          if (!deck) break;
          const ctl = emitRef.current;
          const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
          const d = ev.delta;
          switch (ev.target) {
            case "level":
              deck.setLevel(clamp(deck.level + d * 2, 0, 2));
              ctl({ kind: "control", deck: id, param: "level", value: deck.level });
              break;
            case "trim":
              deck.setTrim(clamp(deck.trim + d * 2, 0, 2));
              ctl({ kind: "control", deck: id, param: "trim", value: deck.trim });
              break;
            case "filter":
              // One bipolar filter shared by two directional knobs: HP knob nudges +
              // (high-pass), the LP knob is inverted so it nudges − (low-pass).
              deck.setFilter(clamp(deck.filterValue + d, -1, 1));
              ctl({ kind: "control", deck: id, param: "filter", value: deck.filterValue });
              break;
            case "tempo": {
              const r = settings.tempoRange;
              deck.setTempo(clamp(deck.tempo + d * 2 * r, -r, r));
              ctl({ kind: "control", deck: id, param: "tempo", value: deck.tempo });
              break;
            }
            case "pitch": {
              // Integer semitones: carry the fractional part across detents (±pitchRange
              // over a full sweep, matching the KEY range) so slow turns still resolve to
              // whole-semitone steps. Was hardcoded ±12.
              const k = `${id}:pitch`;
              const acc = (knobAcc.current[k] ?? 0) + d * 2 * settings.pitchRange;
              const step = Math.trunc(acc);
              knobAcc.current[k] = acc - step;
              if (step) {
                deck.setPitch(deck.pitch + step);
                ctl({ kind: "control", deck: id, param: "pitch", value: deck.pitch });
              }
              break;
            }
            case "stemDrums":
            case "stemBass":
            case "stemVocals":
            case "stemOther": {
              const stem = ({ stemDrums: "drums", stemBass: "bass", stemVocals: "vocals", stemOther: "other" } as const)[ev.target];
              deck.setStemGain(stem, clamp(deck.stemLevel(stem) + d * 1.5, 0, 1.5));
              ctl({ kind: "stemGain", deck: id, stem, value: deck.stemLevel(stem) });
              break;
            }
          }
          refresh();
          break;
        }
        case "jogTouch": {
          // Touching the top plate only GRABS the platter (stops the deck dead, vinyl
          // feel) when the unit is in vinyl/scratch mode. In non-vinyl mode the touch
          // is inert — the top plate just bends (jogTurn scratch:false handles motion),
          // so resting a finger to nudge no longer halts playback.
          const deck = decks.drive(ev.deck);
          if (!deck) break;
          jogTouched.current[ev.deck] = ev.down;
          // GRID EDIT: the platter moves the grid (jogTurn below), so touching it grabs nothing.
          if (isGridEditing(deck)) break;
          if (ev.down) spinDrain.current[ev.deck] = null; // the hand is back on the platter
          if (ev.down) {
            if (spinFollow.current[ev.deck] && deck.grabbing) {
              // The hand caught the still-spinning platter: the grab never ended, so just stop
              // following. A fresh scrubBegin would re-announce a jog start with no end.
              spinFollow.current[ev.deck] = null;
            } else if (jogVinyl.current[ev.deck]) {
              spinFollow.current[ev.deck] = null;
              deck.scrubBegin();
              onJogStart(ev.deck);
            }
          } else if (deck.grabbing && jogVinyl.current[ev.deck]) {
            // Vinyl-mode release: the platter is still the record (App/jogSpinFollow.ts). Keep the
            // grab, let the free-spin ticks drive it, and hand back once it settles. A release
            // with the hand held still hands back on this very check, so it adds no latency.
            const now = performance.now();
            spinFollow.current[ev.deck] = { released: now, lastTick: now };
            ensureSpinTimer();
            checkSpinFollow(ev.deck);
          } else if (deck.scrubbing) {
            deck.scrubEnd();
            onJogEnd(ev.deck);
          }
          break;
        }
        case "jogTurn": {
          // Two top-plate streams, distinguished by ev.scratch (the FLX4 hardware VINYL
          // button picks which CC it sends): the SCRATCH stream moves the platter
          // (position); the BEND stream nudges the tempo (deck.bend self-routes to a
          // frame-search when paused). Latch the mode from whichever arrives.
          const deck = decks.drive(ev.deck);
          if (!deck) break;
          const sec = ev.delta * SEC_PER_TICK;
          // Loop-edge fine-adjust armed (Shift+IN / Shift+OUT) → the platter repositions
          // the loop head rekordbox-style instead of scratching the track. Snap follows the
          // grid magnet (quantize on = whole-beat steps, off = surgical sub-beat).
          if (deck.adjusting) {
            loopAdjustJog(deck, ev.deck, sec);
            break;
          }
          // ★ GRID EDIT (gridShift.ts; operator, 2026-11-19): the jog nudges the grid a millisecond a
          // tick, either way. The FLX4 streams ticks far faster than an edit needs, so they are
          // summed and sent as one step at most every 50 ms (each step is saved and re-locks SYNC).
          if (isGridEditing(deck)) {
            const acc = gridJog.current;
            acc[ev.deck] += ev.delta;
            if (!acc.timer) {
              acc.timer = window.setTimeout(() => {
                acc.timer = 0;
                for (const id of ["A", "B"] as const) {
                  const ticks = acc[id];
                  acc[id] = 0;
                  const d = decks.drive(id);
                  if (ticks && d) handlersRef.current.gridJog?.(d, id, false, ticks);
                }
              }, 50);
            }
            break;
          }
          if (ev.scratch) {
            jogVinyl.current[ev.deck] = true;
            if (jogTouched.current[ev.deck]) {
              // Finger down: a scratch turn drives the platter. (Re-)grab whenever we're NOT
              // already in an active grab — even mid-COAST or mid-MOTOR ramp — so the scratch
              // INTERRUPTS the platter's own motion. Gating on `scrubbing` (true through coast/
              // motor) instead skipped the re-grab AND `scrubMove` (grab-only) swallowed the
              // input, so the platter kept coasting and the jog "did nothing" — the freeze bug.
              if (!deck.grabbing) {
                deck.scrubBegin();
                onJogStart(ev.deck);
              }
              deck.scrubMove(sec, ev.ts);
              emitJog(ev.deck, sec);
            } else {
              deck.bend(sec); // no touch registered → fall back to a bend
              emitBend?.(ev.deck, sec); // ★ shared (audit 2026-11-11)
            }
          } else {
            // Non-vinyl top plate → bend. If we wrongly grabbed (mode just flipped),
            // let the platter go first.
            jogVinyl.current[ev.deck] = false;
            if (deck.scrubbing) {
              deck.scrubEnd();
              onJogEnd(ev.deck);
            }
            deck.bend(sec);
            emitBend?.(ev.deck, sec); // ★ shared (audit 2026-11-11)
          }
          break;
        }
        case "jogBend": {
          // Outer ring (never touched) → momentary pitch-bend / paused frame-search.
          // When loop-edge adjust is armed it repositions the loop head too (parity with
          // the top plate), so either rim or platter nudges the boundary rekordbox-style.
          const deck = decks.drive(ev.deck);
          if (!deck) break;
          if (deck.adjusting) {
            loopAdjustJog(deck, ev.deck, ev.delta * SEC_PER_TICK);
            break;
          }
          // ★ ON THE FLX4 THIS STREAM IS MOSTLY NOT A RING. Measured: CC 0x21 arrives 0% while the
          // top plate is touched and overwhelmingly in the seconds after a touch-up, i.e. it is the
          // platter still turning after the hand left (decision 8283a6e8). While a free-spin follow
          // is live, that turning IS the record moving, so it drives the platter like a scratch.
          // Outside a follow it stays what it was: a nudge (playing) or a frame-search (paused).
          // ★ PAUSED, THE RING IS A SEARCH YOU CAN HEAR. It used to call deck.bend → a silent
          // needleDrop seek per tick, with no screen refresh on this path, so the operator saw
          // "when paused it does nothing in real time then skips the time when main wheel touched
          // again or played". Now a paused turn grips the platter like a light touch: the ticks
          // drive it audibly and visibly (scratch resampler, 1:1 like the platter), and it lets go
          // once the ring has been still for the follow's still window (jogSpinFollow.ts), resting
          // where it stopped. SHIFT + jog remains the coarse fast search.
          const drain = spinDrain.current[ev.deck];
          if (drain) {
            const now = performance.now();
            if (now - drain.lastTick < SPIN_STILL_MS && now - drain.from < SPIN_MAX_MS) {
              drain.lastTick = now; // still the thrown platter spinning out: not a nudge
              break;
            }
            spinDrain.current[ev.deck] = null;
          }
          if (!spinFollow.current[ev.deck] && !deck.playing && !deck.jogging) {
            deck.scrubBegin();
            onJogStart(ev.deck);
            const now = performance.now();
            spinFollow.current[ev.deck] = { released: now, lastTick: now, search: true };
            ensureSpinTimer();
          }
          if (spinFollow.current[ev.deck] && deck.grabbing) {
            const sec = ev.delta * SEC_PER_TICK;
            deck.scrubMove(sec, ev.ts);
            emitJog(ev.deck, sec);
            const f = spinFollow.current[ev.deck]!;
            f.lastTick = performance.now();
            if (f.search) f.released = f.lastTick;
            refresh(); // the playhead moves now, not on the next unrelated repaint
            checkSpinFollow(ev.deck);
            break;
          }
          deck.bend(ev.delta * SEC_PER_TICK);
          emitBend?.(ev.deck, ev.delta * SEC_PER_TICK); // ★ the ring bend crosses (audit 2026-11-11)
          break;
        }
        case "jogSearch": {
          // SHIFT + jog → fast scan through the track (works playing or paused). A
          // coarse needle-drop, coalesced/streamed to session peers like a scrub seek.
          const deck = decks.drive(ev.deck);
          if (!deck) break;
          const sec = ev.delta * SEARCH_SEC_PER_TICK;
          deck.needleDrop(sec);
          emitSeekTo(ev.deck, deck.position());
          refresh();
          break;
        }
        case "zoom": {
          // Relative encoder → zoom the focused deck's waveform (in/out per detent).
          const id = ev.deck ?? focused;
          setZoomFor(id, latest.current.zoom[id] * (ev.delta > 0 ? 0.82 : 1.22));
          break;
        }
        case "selector":
          // Browse-encoder PRESS → jump the browse cursor between the track list and the
          // source list (Collection / Community / playlists), rekordbox tree↔list — not
          // open/close the library (the chin's Library button / Alt already do that).
          libRef.current?.toggleSourceNav();
          break;
        case "selectorHold":
          // HOLD the browse encoder → close the library and hand the board back to the decks. The press
          // that started the hold is undone first (its flip, or its opening), so the library reopens on
          // the side you were on (operator, 2026-11-17: it "does not remember whether I was in the
          // hamburger or the list screen").
          if (libRef.current?.holdSelector() ?? true) closeLibrary();
          break;
        case "browse":
          // Browse encoder → step the library row cursor (opens the panel if it was shut).
          noteBrowse();
          libRef.current?.browse(ev.delta);
          break;
        case "library":
          // Gamepad Guide button → open / close the library dock (which flips the pad into
          // crate-dig mode: the pad reads the live libOpen state to reroute its inputs).
          toggleLibrary();
          break;
        case "load":
          // LOAD A / LOAD B → load the cursor row onto that deck (canDriveDeck already gated
          // this above, so a session passenger can't load over a deck they don't control).
          // SHIFT + LOAD → no load: open the library on the track that deck holds (operator, 2026-11-18:
          // "make shift + load a/b take you to the song on deck, jump to it basically").
          if (ev.shift) libRef.current?.revealDeck(ev.deck);
          else libRef.current?.load(ev.deck);
          break;
      }
    },
    [engine, decks, refresh, settings.tempoRange, settings.pitchRange, settings.jogSensitivity, emitSeekTo, onJogStart, onJogEnd, emitJog, emitBend, room, focused, midiShift, focusShift, shiftLatched, shiftHeld, setZoomFor, toggleLibrary, closeLibrary, ensureSpinTimer, checkSpinFollow],
  );

  return { onMidiEvent };
}
