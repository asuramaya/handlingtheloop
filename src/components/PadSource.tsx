import { useEffect, useRef, useState } from "react";
import { useEngine } from "../App/spine";
import { isClip, type SourceRef } from "@htl/studio/source";
import { MAX_SAMPLE_MS } from "@htl/media/samples";
import type { SamplerApi } from "./useSampler";

// ★ WHERE A PAD'S SOUND COMES FROM, on the pad itself (operator, 2026-12-11: "the record button and sample
// importer is somehow baked into the same menus instead of scattered all over the place and repeated
// needlessly"; "i still want to be able to record mic samples and import into any given pad").
//
//   DECK    grab from this deck (as tapping an empty pad does)
//   MIC     record the mic: tap starts, tap again lands the take on this pad
//   MASTER  record the room mix as heard, the same way
//   IMPORT  an audio file from this device
//
// One row, the sample editor's first. A recording or a file becomes a CLIP on the pad (useSampler
// assignClip): it plays at once, and is saved to the account's clip library when signed in.
// Taps act at once; while recording, the button that started it is the stop, with the time running.

type Rec = "mic" | "master";
const REC_LABEL: Record<Rec, string> = { mic: "Mic", master: "Master" };

export function PadSource({
  pad,
  source,
  hasTrack,
  sampler,
  locked,
  onDone,
  onRec,
}: {
  /** The deck pad (flat sampler index). */
  pad: number;
  /** The pad's sound now, if any (to show which kind it is). */
  source: SourceRef | null;
  /** A track is on this deck, so DECK can grab. */
  hasTrack: boolean;
  sampler: SamplerApi;
  locked: boolean;
  /** A new sound landed (the editor re-reads the pad). */
  onDone: () => void;
  /** A recording's live label ("■ 0:03"), or null when none is running (the editor's source chip). */
  onRec?: (label: string | null) => void;
}) {
  const engine = useEngine();
  const [rec, setRec] = useState<Rec | null>(null);
  const [secs, setSecs] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const stopTmr = useRef<number | undefined>(undefined);
  const tick = useRef<number | undefined>(undefined);
  const recRef = useRef<Rec | null>(null);
  recRef.current = rec;

  const stop = async () => {
    const was = recRef.current;
    if (!was) return;
    clearTimeout(stopTmr.current);
    clearInterval(tick.current);
    setRec(null);
    const take = await engine.stopCapture();
    if (!take) return void sampler.setError?.("Nothing was recorded.");
    const bytes = await take.blob.arrayBuffer();
    if (await sampler.assignClip(pad, { buffer: take.buffer, bytes, type: take.blob.type, name: `${REC_LABEL[was]} take` })) onDone();
  };
  // Leaving mid-take keeps the take: closing the editor is not a cancel.
  const stopLatest = useRef(stop);
  stopLatest.current = stop;
  useEffect(() => () => void (recRef.current && stopLatest.current()), []);

  const record = async (src: Rec) => {
    if (locked) return;
    if (rec) return void stop();
    if (engine.capturing) return void sampler.setError?.("Already recording.");
    if (src === "mic" && !engine.micReady) {
      const ok = await engine.enableMic();
      if (!ok) return void sampler.setError?.("Mic unavailable: check the browser permission (needs HTTPS).");
    }
    // The recorder's own limit is a hair past ours, so OUR stop always collects the take.
    if (!engine.startCapture(src, MAX_SAMPLE_MS / 1000 + 1)) return void sampler.setError?.("Couldn't start recording.");
    setRec(src);
    setSecs(0);
    const t0 = performance.now();
    tick.current = window.setInterval(() => setSecs(Math.floor((performance.now() - t0) / 1000)), 250);
    stopTmr.current = window.setTimeout(() => void stopLatest.current(), MAX_SAMPLE_MS);
  };

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f && !locked && (await sampler.importClip(pad, f))) onDone();
  };

  const clip = !!source && isClip(source.videoId);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const live = rec ? `■ ${clock}` : null;
  const onRecRef = useRef(onRec);
  onRecRef.current = onRec;
  useEffect(() => onRecRef.current?.(live), [live]);
  const recBtn = (src: Rec) => (
    <button
      className={rec === src ? "active rec-live" : ""}
      disabled={locked || (!!rec && rec !== src)}
      title={rec === src ? "Stop: the take lands on this pad" : `Record ${src === "mic" ? "the mic" : "the room mix"} onto this pad`}
      onClick={() => void record(src)}
    >
      {rec === src ? `■ ${clock}` : REC_LABEL[src]}
    </button>
  );
  return (
    <div className="smp-modes samp-source" data-pad-source>
      <button
        className={source && !clip ? "active" : ""}
        disabled={locked || !hasTrack || !!rec}
        title={hasTrack ? "Grab from this deck" : "Load a track on this deck to grab from it"}
        onClick={() => {
          if (locked) return;
          sampler.assignRegion(pad);
          onDone();
        }}
      >
        Deck
      </button>
      {recBtn("mic")}
      {recBtn("master")}
      <button disabled={locked || !!rec} title="An audio file from this device" onClick={() => file.current?.click()}>
        Import
      </button>
      <input ref={file} type="file" accept="audio/*" hidden onChange={onFile} />
    </div>
  );
}
