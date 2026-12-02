// SONG EDITING — the pure half of the timeline's gestures (SongPanel.tsx), kept out of React so it is
// tested: the snap grid, what a drag does to a clip's edges or position, the drag box, and the
// keyboard map. Everything here is ticks in, ticks out; the panel turns pixels into ticks and the
// result into song edits (engine.studio), which are what cross the room.

import { PPQ } from "@htl/clock/songClock";

/** The snap grid. AUTO follows the zoom, like Ableton's adaptive grid: finer as you zoom in. */
export type SnapMode = "auto" | "bar" | "beat" | "1/8" | "1/16" | "off";
export const SNAP_MODES: readonly SnapMode[] = ["auto", "bar", "beat", "1/8", "1/16", "off"];

/** The snap step in ticks for `mode` at `pxPerBar` zoom (1 = no snap). */
export function snapTicks(mode: SnapMode, pxPerBar: number, bar: number): number {
  switch (mode) {
    case "bar":
      return bar;
    case "beat":
      return PPQ;
    case "1/8":
      return PPQ / 2;
    case "1/16":
      return PPQ / 4;
    case "off":
      return 1;
    default:
      // ~ one grid line per 12–24 px.
      return pxPerBar < 48 ? bar : pxPerBar < 140 ? PPQ : pxPerBar < 280 ? PPQ / 2 : PPQ / 4;
  }
}

export const snap = (t: number, unit: number): number => (unit > 1 ? Math.round(t / unit) * unit : Math.round(t));

/** The shortest a clip may be trimmed to: one snap step, but never under a 1/16. */
export const minLength = (unit: number): number => Math.max(PPQ / 4, unit);

/**
 * MOVE: the delta to apply to every selected block, from dragging the PRIMARY one by `rawDelta` ticks.
 * The primary block's start lands on the grid (not "moves by whole grid steps": a block that sits off
 * the grid snaps onto it), and no block is pushed before bar 1.
 */
export function moveDelta(primaryStart: number, rawDelta: number, unit: number, minStart: number): number {
  const d = snap(primaryStart + rawDelta, unit) - primaryStart;
  return Math.max(d, -minStart) || 0; // (never -0)
}

/** RIGHT edge: the new length of a block dragged by `rawDelta` (its end snaps to the grid). */
export function trimRight(start: number, length: number, rawDelta: number, unit: number): number {
  return Math.max(minLength(unit), snap(start + length + rawDelta, unit) - start);
}

/** LEFT edge: the new start of a block dragged by `rawDelta` (snapped; never past its end, never < 0). */
export function trimLeft(start: number, length: number, rawDelta: number, unit: number): number {
  return Math.max(0, Math.min(start + length - minLength(unit), snap(start + rawDelta, unit)));
}

/** A lane-index shift for a group, clamped so every block stays on a track. */
export function laneDelta(raw: number, laneIdx: readonly number[], lanes: number): number {
  if (laneIdx.length === 0) return 0;
  const lo = Math.min(...laneIdx);
  const hi = Math.max(...laneIdx);
  return Math.max(-lo, Math.min(lanes - 1 - hi, raw));
}

/** The DRAG BOX: ids of the blocks overlapping ticks [t0, t1) on lanes l0..l1 (either order). */
export function boxSelect(blocks: readonly { id: string; laneIdx: number; startTick: number; lengthTicks: number }[], t0: number, t1: number, l0: number, l1: number): string[] {
  const [a, b] = t0 <= t1 ? [t0, t1] : [t1, t0];
  const [la, lb] = l0 <= l1 ? [l0, l1] : [l1, l0];
  return blocks.filter((x) => x.laneIdx >= la && x.laneIdx <= lb && x.startTick < b && x.startTick + x.lengthTicks > a).map((x) => x.id);
}

/** DUPLICATE a selection as a group: every block shifts by the selection's whole span. */
export function groupSpan(blocks: readonly { startTick: number; lengthTicks: number }[]): number {
  if (blocks.length === 0) return 0;
  return Math.max(...blocks.map((b) => b.startTick + b.lengthTicks)) - Math.min(...blocks.map((b) => b.startTick));
}

/** What a key does on the timeline. Null = not ours (it goes to the decks). */
export type SongKey =
  | "loop"
  | "view"
  | "play"
  | "delete"
  | "duplicate"
  | "copy"
  | "cut"
  | "paste"
  | "selectAll"
  | "deselect"
  | "undo"
  | "redo"
  | "nudgeLeft"
  | "nudgeRight"
  | "nudgeLeftBar"
  | "nudgeRightBar"
  | "split"
  | "newTrack"
  | "newBeat"
  | "quantize"
  | "overdub"
  | "edit"
  | "rename"
  | "mute"
  | "solo"
  | "zoomIn"
  | "zoomOut"
  | "home";

/**
 * The song's keys, as the menus SHOW them (one table: a menu row and the key it names can never
 * disagree). Ableton's where the browser lets a page have them; where it does not (Ctrl+T new tab,
 * Ctrl+R reload, Ctrl+Shift+M switch profile) a single key while the song has the keyboard.
 */
export const SONG_KEY_LABEL: Partial<Record<SongKey, string>> = {
  play: "Space",
  delete: "Del",
  duplicate: "Ctrl+D",
  copy: "Ctrl+C",
  cut: "Ctrl+X",
  paste: "Ctrl+V",
  selectAll: "Ctrl+A",
  undo: "Ctrl+Z",
  redo: "Ctrl+Shift+Z",
  loop: "Ctrl+L",
  view: "Tab",
  split: "Ctrl+E",
  newTrack: "T",
  newBeat: "N",
  quantize: "Q",
  overdub: "R",
  edit: "Enter",
  rename: "F2",
  mute: "M",
  solo: "S",
  zoomIn: "=",
  zoomOut: "−",
  home: "Home",
};

export function songKey(e: { key: string; code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): SongKey | null {
  const mod = e.ctrlKey || e.metaKey;
  if (e.code === "Space" && !mod && !e.altKey) return "play";
  if (e.code === "Tab" && !mod && !e.altKey && !e.shiftKey) return "view"; // Ableton: Tab = Arrangement ⇄ Session
  if (mod && !e.altKey) {
    switch (e.code) {
      case "KeyD":
        return "duplicate";
      case "KeyL":
        return "loop"; // Ableton: Loop Selection
      case "KeyC":
        return "copy";
      case "KeyX":
        return "cut";
      case "KeyV":
        return "paste";
      case "KeyA":
        return "selectAll";
      case "KeyZ":
        return e.shiftKey ? "redo" : "undo";
      case "KeyY":
        return "redo";
      case "KeyE":
        return "split"; // Ableton: Split
    }
    return null;
  }
  if (e.altKey) return null;
  if (e.key === "Enter") return "edit";
  if (e.key === "F2") return "rename";
  if (e.key === "Home") return "home";
  if (e.key === "=" || e.key === "+") return "zoomIn";
  if (e.key === "-" || e.key === "_") return "zoomOut";
  if (!e.shiftKey)
    switch (e.code) {
      case "KeyT":
        return "newTrack";
      case "KeyN":
        return "newBeat";
      case "KeyQ":
        return "quantize";
      case "KeyR":
        return "overdub"; // the MPC's REC: loop the beat and play into it
      case "KeyM":
        return "mute";
      case "KeyS":
        return "solo";
    }
  if (e.key === "Delete" || e.key === "Backspace") return "delete";
  if (e.key === "Escape") return "deselect";
  if (e.key === "ArrowLeft") return e.shiftKey ? "nudgeLeftBar" : "nudgeLeft";
  if (e.key === "ArrowRight") return e.shiftKey ? "nudgeRightBar" : "nudgeRight";
  return null;
}
