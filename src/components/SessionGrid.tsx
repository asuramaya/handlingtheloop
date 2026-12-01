import { useEffect, useRef, useState } from "react";
import { PPQ, ticksPerBar } from "@htl/clock/songClock";
import type { SessionClipView } from "@htl/studio/arrangement";
import { FOLLOW_ACTIONS, type FollowAction, type FollowSettings, type LaunchSettings } from "@htl/studio/session";
import type { Studio, TrackLauncher } from "@htl/studio/studio";

// THE SESSION VIEW — Ableton's clip launcher (studio/session.ts). Tracks are columns, scenes are rows.
// A clip's ▶ launches it on the next launch line (the song's quantization, or its own); a lit clip is
// playing (its bar fills as its loop goes round), a blinking one is waiting for its line. An empty slot's
// ■ stops its track; the bottom row's ■ do the same; a row's ▶ (right) launches the whole SCENE.
// Every press is ONE setpoint for the room — every board lights the same slots, and follow actions run
// on every board from the same dice with no further messages.

const COL_W = 150;
const ROW_H = 34;

const ACTION_LABEL: Record<FollowAction, string> = { none: "—", stop: "■ Stop", again: "↻ Again", prev: "↑ Prev", next: "↓ Next", first: "⤒ First", last: "⤓ Last", any: "? Any", other: "≠ Other" };

/** Launch quantization choices (ticks; 0 = none). */
export const QUANTS: { label: string; ticks: (bar: number) => number }[] = [
  { label: "none", ticks: () => 0 },
  { label: "1/16", ticks: () => PPQ / 4 },
  { label: "1/8", ticks: () => PPQ / 2 },
  { label: "1/4", ticks: () => PPQ },
  { label: "1/2", ticks: () => PPQ * 2 },
  { label: "1 bar", ticks: (bar) => bar },
  { label: "2 bars", ticks: (bar) => 2 * bar },
  { label: "4 bars", ticks: (bar) => 4 * bar },
];

export function SessionGrid({
  studio,
  locked,
  dndType,
  onDropSource,
  onEdit,
  onLaunched,
}: {
  studio: Studio;
  locked: boolean;
  /** The drag type the panel's capture / deck-loop chips carry. */
  dndType: string;
  onDropSource: (src: string, lane: string, slot: number) => void;
  onEdit: (clipId: string) => void;
  onLaunched?: () => void;
}) {
  const lanes = studio.lanes;
  const clips = studio.sessionClips;
  const rows = studio.session.rows;
  const at = new Map(clips.map((c) => [`${c.lane}#${c.slot}`, c]));
  const [sel, setSel] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const selected = clips.find((c) => c.id === sel) ?? null;

  // What each track's launcher is doing now — polled per frame; React re-renders only when it CHANGES
  // (a launch landing, a follow action firing on its own); the loop bars are written to the DOM directly.
  const [states, setStates] = useState<Record<string, TrackLauncher>>({});
  const key = useRef("");
  const bars = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const st: Record<string, TrackLauncher> = {};
      for (const l of studio.lanes) st[l.id] = studio.trackState(l.id);
      const k = JSON.stringify(Object.entries(st).map(([id, s]) => [id, s.playing, s.queued, s.arrangement]));
      if (k !== key.current) {
        key.current = k;
        setStates(st);
      }
      for (const [lane, s] of Object.entries(st)) {
        const el = bars.current.get(lane);
        if (el) el.style.transform = `scaleX(${studio.clock.playing && s.progress !== null ? s.progress : 0})`;
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [studio]);

  const press = (c: SessionClipView) => {
    if (locked) return;
    studio.launch(c.id);
    onLaunched?.();
  };
  const drop = (lane: string, slot: number) => ({
    onDragOver: (e: React.DragEvent) => {
      if (locked) return;
      const t = e.dataTransfer.types;
      if (!t.includes(dndType) && !t.includes(SLOT_DND)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = t.includes(SLOT_DND) && !(e.ctrlKey || e.metaKey) ? "move" : "copy";
      if (over !== `${lane}#${slot}`) setOver(`${lane}#${slot}`);
    },
    onDragLeave: () => setOver(null),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setOver(null);
      if (locked) return;
      const moved = e.dataTransfer.getData(SLOT_DND);
      if (moved) {
        if (e.ctrlKey || e.metaKey) studio.toSlot(moved, lane, slot);
        else studio.moveSlot(moved, lane, slot);
        return;
      }
      const src = e.dataTransfer.getData(dndType);
      if (src) onDropSource(src, lane, slot);
    },
  });

  if (lanes.length === 0) return <div className="song-empty">Add a track, then put clips in its slots — from the timeline (⇥), ⟲ capture, or a deck loop.</div>;

  return (
    <div className="sess" onPointerDown={(e) => e.stopPropagation()}>
      <div className="sess-scroll">
        <div className="sess-grid" style={{ gridTemplateColumns: `repeat(${lanes.length}, ${COL_W}px) 64px` }}>
          {lanes.map((l) => {
            const st = states[l.id];
            return (
              <div key={l.id} className={`sess-head ${st && !st.arrangement ? "live" : ""}`} title={l.name}>
                <span>{l.name}</span>
                {st && !st.arrangement && (
                  <button className="sess-back1" title="Back to the arrangement (this track)" onClick={() => !locked && studio.backToArrangement(l.id)}>
                    ↩
                  </button>
                )}
              </div>
            );
          })}
          <div className="sess-head scene">Scenes</div>
          {Array.from({ length: rows }, (_, row) => (
            <Row key={row}>
              {lanes.map((l) => {
                const c = at.get(`${l.id}#${row}`);
                const st = states[l.id];
                const k = `${l.id}#${row}`;
                if (!c) {
                  const recHere = studio.recordingSlot?.lane === l.id && studio.recordingSlot.slot === row;
                  return (
                    <div key={k} className={`sess-slot empty ${over === k ? "drop" : ""} ${recHere ? "recording" : ""}`} style={{ height: ROW_H }} {...drop(l.id, row)}>
                      {studio.armed === l.id || recHere ? (
                        <button
                          className={`sess-rec ${recHere ? "on" : ""}`}
                          title={recHere ? "Stop: the take loops from here (on the bar)" : "SESSION RECORD into this slot (starts on the next line)"}
                          onClick={() => {
                            if (locked) return;
                            if (recHere) studio.stopRecording();
                            else studio.recordSlot(l.id, row);
                          }}
                        >
                          ●
                        </button>
                      ) : (
                        <button className="sess-stop" title="Stop this track" onClick={() => !locked && studio.stopTrack(l.id)}>
                          ■
                        </button>
                      )}
                    </div>
                  );
                }
                const playing = st?.playing === c.id;
                const queued = st?.queued === c.id;
                return (
                  <div
                    key={k}
                    data-clip={c.id}
                    className={`sess-slot sess-clip sess-${c.kind} ${playing ? "playing" : ""} ${queued ? "queued" : ""} ${sel === c.id ? "sel" : ""} ${over === k ? "drop" : ""}`}
                    style={{ height: ROW_H }}
                    draggable={!locked}
                    onDragStart={(e) => {
                      e.dataTransfer.setData(SLOT_DND, c.id);
                      e.dataTransfer.effectAllowed = "copyMove";
                    }}
                    onClick={() => setSel(c.id)}
                    onDoubleClick={() => (c.kind === "pads" || (c.kind === "audio" && c.srcBpm)) && onEdit(c.id)}
                    {...drop(l.id, row)}
                  >
                    <button
                      className="sess-launch"
                      title={`Launch (${c.launch.mode}${c.launch.legato ? ", legato" : ""})`}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        setSel(c.id);
                        press(c);
                      }}
                      onPointerUp={() => !locked && (c.launch.mode === "gate" || c.launch.mode === "repeat") && studio.release(c.id)}
                      onPointerLeave={(e) => e.buttons && !locked && (c.launch.mode === "gate" || c.launch.mode === "repeat") && studio.release(c.id)}
                    >
                      ▶
                    </button>
                    <span className="sess-name">
                      {(c.kind === "pads" ? c.name : undefined) ?? (c.kind === "pads" ? "Pad clip" : "Audio")}
                      {c.launch.follow ? <i className="sess-fa" title="Follow actions"> ↪</i> : null}
                    </span>
                    {playing && <span className="sess-bar" ref={(el) => void (el ? bars.current.set(l.id, el) : bars.current.delete(l.id))} />}
                  </div>
                );
              })}
              <div className="sess-scenecell">
                <button className="sess-scene" title={`Launch scene ${row + 1}${studio.session.tempos[row] ? ` — the song goes to ${studio.session.tempos[row]} BPM on its bar` : ""}`} onClick={() => !locked && (studio.launchScene(row), onLaunched?.())}>
                  ▶ {row + 1}
                </button>
                <input
                  className="sess-tempo"
                  type="number"
                  min={20}
                  max={400}
                  step={0.1}
                  placeholder="bpm"
                  title="Scene TEMPO: launching this scene brings the song to it (empty = keep the tempo)"
                  value={studio.session.tempos[row] ?? ""}
                  disabled={locked}
                  onChange={(e) => !locked && studio.setSceneTempo(row, e.target.value === "" ? null : Number(e.target.value))}
                />
              </div>
            </Row>
          ))}
          {lanes.map((l) => (
            <button key={l.id} className="sess-stopall1" title="Stop this track" onClick={() => !locked && studio.stopTrack(l.id)}>
              ■
            </button>
          ))}
          <button className="sess-scene add" title="Add a scene" disabled={locked || rows >= 64} onClick={() => !locked && studio.setSession({ rows: rows + 1 })}>
            + scene
          </button>
        </div>
      </div>
      {selected && <Inspector studio={studio} clip={selected} locked={locked} onEdit={onEdit} onClose={() => setSel(null)} />}
    </div>
  );
}

const Row = ({ children }: { children: React.ReactNode }) => <>{children}</>;

/** Drag payload for moving a session clip between slots. */
export const SLOT_DND = "application/x-htl-slot";

/** The clip's LAUNCH box (Ableton's Clip View → Launch): mode, quantization, legato, follow actions. */
function Inspector({ studio, clip, locked, onEdit, onClose }: { studio: Studio; clip: SessionClipView; locked: boolean; onEdit: (id: string) => void; onClose: () => void }) {
  const bar = ticksPerBar(studio.clock.timeSig);
  const L = clip.launch;
  const set = (v: Partial<LaunchSettings>) => !locked && studio.setLaunch(clip.id, v);
  const f: FollowSettings = L.follow ?? { a: "none", b: "none", chanceA: 100, linked: true, times: 1, ticks: bar };
  const setF = (v: Partial<FollowSettings>) => set({ follow: { ...f, ...v } });
  const quantValue = L.quant === "global" ? "global" : String(L.quant);
  return (
    <div className="sess-insp">
      <b>{(clip.kind === "pads" ? clip.name : undefined) ?? (clip.kind === "pads" ? "Pad clip" : "Audio clip")}</b>
      <label>
        Launch
        <select value={L.mode} disabled={locked} onChange={(e) => set({ mode: e.target.value as LaunchSettings["mode"] })}>
          <option value="trigger">Trigger</option>
          <option value="gate">Gate</option>
          <option value="toggle">Toggle</option>
          <option value="repeat">Repeat</option>
        </select>
      </label>
      <label>
        Quant
        <select value={quantValue} disabled={locked} onChange={(e) => set({ quant: e.target.value === "global" ? "global" : Number(e.target.value) })}>
          <option value="global">Global</option>
          {QUANTS.map((q) => (
            <option key={q.label} value={q.ticks(bar)}>
              {q.label}
            </option>
          ))}
        </select>
      </label>
      <label title="Take over the play position of the clip that was playing">
        <input type="checkbox" checked={L.legato} disabled={locked} onChange={(e) => set({ legato: e.target.checked })} /> Legato
      </label>
      <span className="sess-sep" />
      <label title="Follow action: what happens after this clip has played for its follow time">
        Follow
        <select value={f.a} disabled={locked} onChange={(e) => setF({ a: e.target.value as FollowAction })}>
          {FOLLOW_ACTIONS.map((a) => (
            <option key={a} value={a}>
              {ACTION_LABEL[a]}
            </option>
          ))}
        </select>
        <input type="number" min={0} max={100} value={f.chanceA} disabled={locked} title="Chance of A (%)" onChange={(e) => setF({ chanceA: Number(e.target.value) })} />%
        <select value={f.b} disabled={locked} title="Action B (the rest of the chance)" onChange={(e) => setF({ b: e.target.value as FollowAction })}>
          {FOLLOW_ACTIONS.map((a) => (
            <option key={a} value={a}>
              {ACTION_LABEL[a]}
            </option>
          ))}
        </select>
      </label>
      <label title="Linked: after N plays of the loop. Unlinked: after a fixed time, in bars.">
        after
        {f.linked ? (
          <input type="number" min={1} max={64} value={f.times} disabled={locked} onChange={(e) => setF({ times: Number(e.target.value) })} />
        ) : (
          <input type="number" min={0.25} max={64} step={0.25} value={f.ticks / bar} disabled={locked} onChange={(e) => setF({ ticks: Math.round(Number(e.target.value) * bar) })} />
        )}
        <select value={f.linked ? "loops" : "bars"} disabled={locked} onChange={(e) => setF({ linked: e.target.value === "loops" })}>
          <option value="loops">× loop</option>
          <option value="bars">bars</option>
        </select>
      </label>
      {L.follow && (
        <button disabled={locked} title="No follow action" onClick={() => set({ follow: null })}>
          clear
        </button>
      )}
      <span className="sess-sep" />
      {(clip.kind === "pads" || (clip.kind === "audio" && clip.srcBpm)) && (
        <button title={clip.kind === "pads" ? "Edit its hits" : "Warp: pin its beats"} onClick={() => onEdit(clip.id)}>
          ✎
        </button>
      )}
      <button
        disabled={locked}
        title="Copy it onto the timeline at the playhead"
        onClick={() => {
          if (locked) return;
          const c = studio.copyOf(clip.id);
          if (c) studio.paste(c, { lane: clip.lane, startTick: Math.floor(Math.max(0, studio.positionTick) / bar) * bar });
        }}
      >
        ⇤ arr
      </button>
      <button className="danger" disabled={locked} title="Delete the clip" onClick={() => (locked ? undefined : (studio.removeBlock(clip.id), onClose()))}>
        ✕
      </button>
    </div>
  );
}
