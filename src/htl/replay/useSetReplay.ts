// G1c — recorded-set replay. A "set" is a persisted broadcast recipe (commands only; see
// G1a). Replay feeds that recipe log back through the SAME engine handlers a LIVE broadcast
// listener uses (applyRoomSnapshot / onRoomIntent / onRoomTick / setRemoteAutomix in App),
// but driven by a LOCAL clock instead of the WebSocket → a deterministic on-device rebuild of
// the mix. No audio is stored; the device re-resolves each track's source + re-renders. D5's
// engineVersion pins fidelity (a mismatch warns). The host's downsampled ~1/sec ticks are the
// playhead anchors; the intent stream carries transport/cue/loop/fx; the decks play their own
// audio at 1x and the ticks correct drift — exactly the live-listener contract.
import { useCallback, useEffect, useRef, useState } from "react";
import { type ClientMsg, ENGINE_VERSION } from "@htl/room";
import { type DeckTracks, seekRebuild, stampTickTracks, dropEmptyBlinks, tickCarriedTo, trackChange, tracksAt } from "./replayLog";

export interface RecordedEntry {
  t: number; // ms from set start
  m: ClientMsg; // a recipe message (state / intent / tick / automix)
}
export interface RecordedLog {
  engineVersion: number;
  duration: number; // ms
  log: RecordedEntry[];
}

// What the replay needs from App: route a recipe message through the live-listener handlers,
// and a hard "stop the audio" for pause/seek/stop (the decks play their own clock once a
// transport intent starts them, so the driver must be able to halt them directly).
export interface ReplayControl {
  /** `rebuild` = this board is the start of a seek (or of the set): it replaces everything, whatever
   *  the viewer touched meanwhile. */
  dispatch: (m: ClientMsg, rebuild?: boolean) => void;
  pauseAudio: () => void;
  /** The set reached its end (or the clip's out-point) and stopped on its own. */
  onEnd?: () => void;
  /** Of the tracks the set has on its decks right now, the ones this device cannot play yet
   *  (still downloading / decoding). Absent = never wait. */
  missing?: (want: DeckTracks) => string[];
  /** Freeze / unfreeze ALL audio while the set waits for a track (see HOLD below). */
  hold?: (on: boolean) => void;
}

export interface ReplayState {
  setId: string | null; // the set being replayed (null = idle)
  active: boolean; // a set is loaded (playing or paused)
  loading: boolean;
  playing: boolean;
  position: number; // ms
  duration: number; // ms
  engineStale: boolean; // recipe's engineVersion ≠ ours → the rebuild may differ (D5)
  buffering: boolean; // the set is waiting for a track to load (the clock and the audio are held)
  play: (setId: string, clip?: { start: number; end: number }) => void; // load + start (clip = play just [start,end])
  toggle: () => void; // play/pause
  seek: (ms: number) => void;
  stop: () => void; // tear down, release the decks
}

const POS_THROTTLE_MS = 200; // how often the progress UI updates (the clock itself is rAF-precise)
// How long the set waits for one track before playing on without it (a dead source, a failed
// download): the old "graceful gap", only later.
const HOLD_MAX_MS = 20_000;

export function useSetReplay(control: ReplayControl): ReplayState {
  const [setId, setSetId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [engineStale, setEngineStale] = useState(false);
  const [buffering, setBuffering] = useState(false);

  const ctl = useRef(control);
  ctl.current = control;
  const logRef = useRef<RecordedEntry[]>([]);
  const durRef = useRef(0);
  const idxRef = useRef(0); // next entry to fire
  const baseRef = useRef(0); // performance.now() corresponding to position 0
  const posRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const lastUiRef = useRef(0);
  const clipEndRef = useRef(Infinity); // G3: a clip stops the replay at this offset
  const loadSeq = useRef(0); // bumped per play()/stop() so a stale log fetch can't start the wrong set

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // ★ HOLD. The host had each track loaded before they played it; this device downloads it when the
  // recipe says so, and the clock used to run on regardless: the opening seconds of the set, and the
  // head of every track loaded mid-set, played as silence or were skipped by the next tick. Now the
  // clock stops while a track the set has on a deck is not playable here, the audio is frozen with
  // it (the context is suspended, so both decks, tails and pads stop on the same sample and resume
  // from it), and the set carries on from that moment. An export records none of the wait.
  const wantRef = useRef<DeckTracks>({ A: null, B: null }); // the tracks the set has on its decks now
  const baseNeeded = useRef(true); // the next recorded board is a baseline: apply it whole
  // ★ A SEEK THAT HAS TO LOAD A TRACK IS REBUILT AGAIN WHEN IT LANDS. The recorded moves went to a deck still
  // holding the old track, and the new one arrives with a fresh deck: the set's +24 % tempo read 0 after a
  // seek (2026-12-22), so the deck ran slow and was yanked forward every few seconds.
  const rebuildOnLand = useRef(false);
  const holdRef = useRef<{ since: number; last: number } | null>(null);
  const gaveUpRef = useRef<Set<string>>(new Set()); // tracks we stopped waiting for
  const missingNow = (): string[] => {
    const m = ctl.current.missing;
    if (!m) return [];
    const w = wantRef.current;
    const g = gaveUpRef.current;
    return m({ A: w.A && !g.has(w.A) ? w.A : null, B: w.B && !g.has(w.B) ? w.B : null });
  };
  const releaseHold = () => {
    if (!holdRef.current) return;
    holdRef.current = null;
    ctl.current.hold?.(false);
    setBuffering(false);
  };
  const stopClock = () => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (timerRef.current != null) clearInterval(timerRef.current);
    timerRef.current = null;
  };

  // One beat of the clock: fire every entry whose timestamp has arrived, advance the playhead.
  // False once the set has ended (the clock is stopped by then).
  const pump = useCallback((): boolean => {
    const h = holdRef.current;
    if (h) {
      const t = performance.now();
      baseRef.current += t - h.last; // the held time never happened, as far as the set is concerned
      h.last = t;
      const missing = missingNow();
      if (missing.length && t - h.since < HOLD_MAX_MS) {
        ctl.current.hold?.(true); // idempotent: re-freezes if something woke the context meanwhile
        return true;
      }
      for (const v of missing) gaveUpRef.current.add(v); // waited long enough: play on without it
      releaseHold();
      if (rebuildOnLand.current) rebuildAt(t - baseRef.current);
    }
    const elapsed = performance.now() - baseRef.current;
    const log = logRef.current;
    while (idxRef.current < log.length && log[idxRef.current].t <= elapsed) {
      try {
        const m = log[idxRef.current].m;
        trackChange(wantRef.current, m);
        const rebuild = m.t === "state" && baseNeeded.current;
        if (rebuild) baseNeeded.current = false;
        ctl.current.dispatch(m, rebuild);
      } catch {
        /* a single bad entry never kills the set */
      }
      idxRef.current++;
    }
    posRef.current = Math.min(elapsed, durRef.current);
    const now = performance.now();
    if (now - lastUiRef.current > POS_THROTTLE_MS) {
      lastUiRef.current = now;
      setPosition(posRef.current);
    }
    if ((idxRef.current >= log.length && elapsed >= durRef.current) || elapsed >= clipEndRef.current) {
      stopClock();
      ctl.current.pauseAudio();
      const stopAt = Math.min(durRef.current, clipEndRef.current);
      posRef.current = stopAt;
      setPosition(stopAt);
      setPlaying(false); // reached the end / clip-out (stays "active" so the bar shows it)
      ctl.current.onEnd?.();
      return false;
    }
    if (missingNow().length) {
      const t = performance.now();
      holdRef.current = { since: t, last: t };
      ctl.current.hold?.(true);
      setBuffering(true);
    }
    return true;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // rAF while the page is visible (frame-precise). ★ A HIDDEN TAB GETS NO FRAMES, so the set used to
  // freeze the moment you switched tabs, with its audio running on; an owner exporting an hour-long
  // set has to be able to look away. A 250 ms timer carries the clock while hidden; the two are
  // idempotent (both read the wall clock), so overlapping is harmless.
  const loop = useCallback(() => {
    if (pump()) rafRef.current = requestAnimationFrame(loop);
  }, [pump]);

  const startClock = useCallback(() => {
    baseRef.current = performance.now() - posRef.current;
    stopClock();
    rafRef.current = requestAnimationFrame(loop);
    timerRef.current = setInterval(() => {
      if (document.hidden) pump();
    }, 250);
  }, [loop, pump]);

  // The most recent tick at/just-before a position — re-firing it re-asserts the decks'
  // play/pause + playhead (used to resume audio after a pause without a full rebuild).
  const reassert = (target: number) => {
    const log = logRef.current;
    for (let i = Math.min(idxRef.current, log.length) - 1; i >= 0; i--) {
      if (log[i].t <= target && log[i].m.t === "tick") {
        ctl.current.dispatch(tickCarriedTo(log, i, target));
        return;
      }
    }
  };

  // Rebuild deck state at an arbitrary position (seek): apply the last snapshot ≤ target as a
  // baseline, then every intent/automix up to target in order, then the final tick to set the
  // playhead + transport. Skipping intermediate ticks avoids a storm of corrective seeks.
  const rebuildAt = (target: number) => {
    const log = logRef.current;
    releaseHold();
    ctl.current.pauseAudio();
    let lastState = -1;
    let end = 0;
    for (; end < log.length && log[end].t <= target; end++) {
      if (log[end].m.t === "state") lastState = end;
    }
    baseNeeded.current = lastState < 0; // before the set's first board: that one will be the baseline
    if (lastState >= 0) ctl.current.dispatch(log[lastState].m, true);
    let lastTick = -1;
    for (let j = lastState + 1; j < end; j++) if (log[j].m.t === "tick") lastTick = j;
    // Intents + automix in order; faders keep only their last value, and an older set's loop and
    // hot-cue presses land where the playhead was (see seekRebuild).
    for (const m of seekRebuild(log.slice(Math.max(0, lastState), end))) ctl.current.dispatch(m);
    if (lastTick >= 0) ctl.current.dispatch(tickCarriedTo(log, lastTick, target));
    wantRef.current = tracksAt(log, end);
    rebuildOnLand.current = missingNow().length > 0;
    idxRef.current = end;
    posRef.current = target;
    setPosition(target);
  };

  const play = useCallback(
    (id: string, clip?: { start: number; end: number }) => {
      const seq = ++loadSeq.current; // this load supersedes any in-flight one
      stopClock();
      ctl.current.pauseAudio();
      setSetId(id);
      setLoading(true);
      setPlaying(false);
      setPosition(0);
      posRef.current = 0;
      idxRef.current = 0;
      logRef.current = [];
      clipEndRef.current = Infinity;
      releaseHold();
      wantRef.current = { A: null, B: null };
      gaveUpRef.current = new Set();
      baseNeeded.current = true;
      rebuildOnLand.current = false;
      fetch(`/api/sets/${encodeURIComponent(id)}?log=1`, { credentials: "same-origin" })
        .then((r) => (r.ok ? (r.json() as Promise<RecordedLog>) : null))
        .then((data) => {
          if (seq !== loadSeq.current) return; // a newer play()/stop() superseded this fetch
          if (!data) {
            setLoading(false);
            setSetId(null);
            return;
          }
          logRef.current = dropEmptyBlinks(stampTickTracks(data.log ?? [])); // legacy ticks name no track (see replayLog)
          durRef.current = Math.max(0, data.duration || (logRef.current.at(-1)?.t ?? 0));
          setDuration(durRef.current);
          setEngineStale(data.engineVersion !== ENGINE_VERSION);
          setLoading(false);
          // G3: a clip plays just [start,end] — rebuild deck state at the in-point, stop at the out.
          if (clip && clip.end > clip.start) {
            clipEndRef.current = clip.end;
            rebuildAt(Math.max(0, clip.start));
          }
          setPlaying(true);
          startClock();
        })
        .catch(() => {
          setLoading(false);
          setSetId(null);
        });
    },
    [startClock],
  );

  const toggle = useCallback(() => {
    if (!setId) return;
    if (playing) {
      stopClock();
      releaseHold();
      ctl.current.pauseAudio();
      setPlaying(false);
    } else {
      if (posRef.current >= durRef.current) {
        // resume from the end → restart
        rebuildAt(0);
      } else {
        reassert(posRef.current); // re-issue the last tick → decks resume playing
      }
      setPlaying(true);
      startClock();
    }
  }, [setId, playing, startClock]);

  const seek = useCallback(
    (ms: number) => {
      if (!setId) return;
      const target = Math.max(0, Math.min(durRef.current, ms));
      stopClock();
      rebuildAt(target);
      if (playing) startClock();
      else ctl.current.pauseAudio(); // the last tick may say "playing"; a paused set stays paused
    },
    [setId, playing, startClock],
  );

  const stop = useCallback(() => {
    loadSeq.current++; // discard any in-flight log fetch
    stopClock();
    releaseHold();
    ctl.current.pauseAudio();
    setSetId(null);
    setPlaying(false);
    setPosition(0);
    posRef.current = 0;
    idxRef.current = 0;
    logRef.current = [];
  }, []);

  // Clean up the rAF on unmount.
  useEffect(
    () => () => {
      stopClock();
      releaseHold(); // never leave the app's audio frozen
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  return { setId, active: setId !== null, loading, playing, position, duration, engineStale, buffering, play, toggle, seek, stop };
}
