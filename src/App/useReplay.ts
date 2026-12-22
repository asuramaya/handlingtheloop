// useReplay — G1c recorded-set replay: drives the SAME live-listener handlers from a LOCAL clock
// (replayDispatch routes a recorded recipe to applyRoomSnapshot/onRoomIntent/onRoomTick) instead of
// the live WS, so a saved set plays back on the decks. playRecordedSet / editTrim launch a replay
// (tuning out of any live listen first, via roomRef.current lazily). Lifted out of App.tsx so this
// concern owns its file. PURE RELOCATION: bodies sed-verbatim; the spine (engine/roomRef) is pulled
// via useSpine, the 3 session handlers + setters arrive via `deps`. Returns: `replay` (drives the
// follow/lock gates + ReplayBar), playRecordedSet/editTrim (Profile/Discover handlers), and
// trimEdit/setTrimEdit (the owner's set-trim controls). See htl-refactor-monoliths.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useSetReplay } from "@htl/replay";
import { setClipSet } from "@htl/media/samples";
import { type SetRecording, downloadBlob, exportFileName, recordStream } from "../htl/replay/setExport";
import type { ClientMsg, Intent, TickDecks } from "@htl/room";
import type { AutoMixMirror } from "@htl";
import { useSpine } from "./spine";

export interface ReplayDeps {
  applyRoomSnapshot: (snapshot: unknown, opts?: { rebuild?: boolean }) => void;
  onRoomIntent: (intent: Intent, at?: number, from?: string) => void;
  onRoomTick: (decks: TickDecks) => void;
  setRemoteAutomix: Dispatch<SetStateAction<AutoMixMirror | null>>;
  setProfileOpen: Dispatch<SetStateAction<boolean>>;
  // Plain (v: boolean) => void, not a state setter: the People dock replaced the standalone
  // Discover dock, so "close Discover" is now a call into the host's own open/close logic
  // rather than a raw setState. Only ever called with a literal here.
  setDiscoverOpen: (v: boolean) => void;
  setPublicHandle: Dispatch<SetStateAction<string | null>>;
  /** The library opens on a first visit; a replay closes it so the decks it drives are visible. */
  setLibOpen: (open: boolean) => void;
  /** The track a deck has DECODED (App's loaded map), for the replay's wait-for-load hold. */
  loadedId: (deck: "A" | "B") => string | null;
  /** The set's track the viewer put their own over on this deck (undefined = none): not waited for. */
  ownTrackOver?: (deck: "A" | "B") => string | null | undefined;
  playSetRef: MutableRefObject<(id: string) => void>;
  /** Called synchronously before a set starts, so the board is set aside before any of the set
   *  lands (docs/session-state.md: a replay is a visit). */
  onStart?: () => void;
}

export interface ReplayApi {
  replay: ReturnType<typeof useSetReplay>;
  playRecordedSet: (id: string, range?: { start: number; end: number }) => void;
  editTrim: (s: { id: string; trimStart?: number | null; trimEnd?: number | null; duration: number }) => void;
  trimEdit: { id: string; start: number; end: number } | null;
  setTrimEdit: Dispatch<SetStateAction<{ id: string; start: number; end: number } | null>>;
  /** The owner records their set to an audio file (replays it, taps the master, downloads at the end). */
  exportSet: (s: { id: string; name: string; range?: { start: number; end: number } }) => void;
  /** The set being exported, null when none. "saving" = the set ended, the file is being written. */
  exporting: { id: string; name: string; phase: "recording" | "saving" } | null;
  /** Why the last export could not run (no recorder in this browser), null otherwise. */
  exportError: string | null;
}

export function useReplay(deps: ReplayDeps): ReplayApi {
  const { engine, roomRef } = useSpine();
  const {
    applyRoomSnapshot,
    onRoomIntent,
    onRoomTick,
    setRemoteAutomix,
    setProfileOpen,
    setDiscoverOpen,
    setPublicHandle,
    setLibOpen,
    loadedId,
    playSetRef,
  } = deps;

  // ── G1c: recorded-set replay ──────────────────────────────────────────────────
  // A replay drives the SAME live-listener handlers from a local clock instead of the WS.
  // replayDispatch routes a recipe message to its handler; pauseAudio halts both decks (they
  // run their own clock once a transport intent starts them). The follow gates below are
  // forced open while replay.active so the handlers don't no-op outside a session.
  const replayDispatch = useCallback(
    (m: ClientMsg, rebuild?: boolean) => {
      if (m.t === "state") applyRoomSnapshot(m.snapshot, { rebuild });
      else if (m.t === "intent") onRoomIntent(m.intent, undefined, `set:${m.by ?? 0}`);
      else if (m.t === "tick") onRoomTick(m.decks);
      else if (m.t === "automix") setRemoteAutomix(m.state as AutoMixMirror | null);
    },
    [applyRoomSnapshot, onRoomIntent, onRoomTick],
  );
  const onEndRef = useRef<() => void>(() => {});
  const replay = useSetReplay({
    dispatch: replayDispatch,
    pauseAudio: () => {
      engine.deck("A").pause();
      engine.deck("B").pause();
    },
    onEnd: () => onEndRef.current(),
    // A track is playable here once this deck has decoded THAT track (not merely started loading it).
    missing: (want) =>
      (["A", "B"] as const).flatMap((d) => {
        const v = want[d];
        if (v && deps.ownTrackOver?.(d) === v) return []; // the viewer is playing their own track here
        return v && !(loadedId(d) === v && engine.deck(d).hasLocalPcm) ? [v] : [];
      }),
    hold: (on) => engine.holdOutput(on),
  });
  // …until that set closes. Not on mount: a /set/ link has already named its set by then.
  useEffect(() => {
    if (!replay.setId) return;
    setClipSet(replay.setId); // again: opening a set over another runs the first one's cleanup after its own start
    return () => setClipSet(null);
  }, [replay.setId]);
  // Replay a recorded set on the decks (from Profile / Discover / a public profile). Tune out
  // of a live broadcast-listen first (only real conflict), prime audio, then close the docks so
  // the board is visible — the replay bar drives from there.
  // Replay a set. `range` plays just the curated [start,end] (the set's trim); omit for full.
  const playRecordedSet = useCallback(
    (id: string, range?: { start: number; end: number }) => {
      if (roomRef.current?.listeningTo) roomRef.current.tuneOut();
      engine.unlock();
      setTrimEdit(null);
      deps.onStart?.();
      setClipSet(id); // its pads may hold uploaded clips: they are fetched as this set's
      replay.play(id, range);
      setProfileOpen(false);
      setDiscoverOpen(false);
      setPublicHandle(null);
      setLibOpen(false); // a shared /set/ link on a first visit opened onto the library, over the decks
    },
    [engine, replay],
  );
  playSetRef.current = playRecordedSet; // wire the /set/ deep-link launcher to the real handler
  // The owner curates a set: replay the FULL recording + open trim controls (set in/out → save).
  const [trimEdit, setTrimEdit] = useState<{ id: string; start: number; end: number } | null>(null);
  const editTrim = useCallback(
    (s: { id: string; trimStart?: number | null; trimEnd?: number | null; duration: number }) => {
      if (roomRef.current?.listeningTo) roomRef.current.tuneOut();
      engine.unlock();
      deps.onStart?.();
      setClipSet(s.id);
      replay.play(s.id); // full, so they can scrub the whole tape
      setTrimEdit({ id: s.id, start: s.trimStart ?? 0, end: s.trimEnd ?? s.duration });
      setProfileOpen(false);
      setPublicHandle(null);
      setLibOpen(false);
    },
    [engine, replay],
  );

  // ── The owner's audio export ─────────────────────────────────────────────────────
  // Replay the set and record the master as it plays (see replay/setExport). The recorder starts
  // with the set's clock, holds while the set is paused (no silence in the file), and the file is
  // downloaded when the set reaches its end. Stopping the replay throws the take away.
  const [exporting, setExporting] = useState<ReplayApi["exporting"]>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const take = useRef<{ rec: SetRecording; release: () => void } | null>(null);
  const exportSet = useCallback(
    (s: { id: string; name: string; range?: { start: number; end: number } }) => {
      setExportError(null);
      playRecordedSet(s.id, s.range);
      setExporting({ id: s.id, name: s.name, phase: "recording" });
    },
    [playRecordedSet],
  );
  const dropTake = () => {
    take.current?.rec.cancel();
    take.current?.release();
    take.current = null;
  };
  // Start with the clock, hold with the pause, and abandon if the replay is stopped or replaced.
  useEffect(() => {
    if (!exporting || exporting.phase !== "recording") return;
    if (!replay.active || replay.setId !== exporting.id) {
      dropTake();
      setExporting(null);
      return;
    }
    const sounding = replay.playing && !replay.buffering; // a wait for a track leaves nothing in the file
    if (sounding && !take.current) {
      const tap = engine.streamMaster();
      const rec = recordStream(tap.stream);
      if (!rec) {
        tap.release();
        setExporting(null);
        setExportError("This browser can't record audio.");
        return;
      }
      take.current = { rec, release: tap.release };
    } else if (take.current) {
      if (sounding) take.current.rec.resume();
      else take.current.rec.pause();
    }
  }, [exporting, replay.active, replay.setId, replay.playing, replay.buffering, engine]);
  onEndRef.current = () => {
    const t = take.current;
    if (!t || !exporting) return;
    take.current = null;
    const name = exporting.name;
    setExporting({ ...exporting, phase: "saving" });
    void t.rec.finish().then((blob) => {
      t.release();
      if (blob) downloadBlob(blob, exportFileName(name, t.rec.ext));
      setExporting(null);
    });
  };
  useEffect(() => () => dropTake(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return { replay, playRecordedSet, editTrim, trimEdit, setTrimEdit, exportSet, exporting, exportError };
}
