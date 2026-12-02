import { describe, expect, it } from "vitest";
import { boxSelect, groupSpan, laneDelta, moveDelta, snapTicks, SONG_KEY_LABEL, songKey, trimLeft, trimRight } from "./songEdit";

const BAR = 3840;
const BEAT = 960;

describe("the snap grid", () => {
  it("fixed modes are what they say; OFF is a single tick", () => {
    expect([snapTicks("bar", 72, BAR), snapTicks("beat", 72, BAR), snapTicks("1/8", 72, BAR), snapTicks("1/16", 72, BAR), snapTicks("off", 72, BAR)]).toEqual([BAR, 960, 480, 240, 1]);
  });
  it("AUTO gets finer as you zoom in", () => {
    expect([20, 72, 200, 320].map((z) => snapTicks("auto", z, BAR))).toEqual([BAR, 960, 480, 240]);
  });
});

describe("dragging", () => {
  it("MOVE puts the dragged block's start ON the grid, and never pushes the group before bar 1", () => {
    expect(moveDelta(BAR, BAR + 700, BAR, 0)).toBe(BAR); // dragged 1.18 bars → lands 1 bar on
    expect(moveDelta(100, 0.3 * BEAT, BEAT, 100)).toBe(-100); // an off-grid block snaps onto the nearest beat
    expect(moveDelta(2 * BAR, -5 * BAR, BAR, BAR)).toBe(-BAR); // the earliest block stops at 0
  });
  it("RIGHT edge snaps the end; never shorter than a step", () => {
    expect(trimRight(0, BAR, 1100, BEAT)).toBe(BAR + BEAT);
    expect(trimRight(0, BAR, -10 * BAR, BEAT)).toBe(BEAT);
  });
  it("LEFT edge snaps the start; never past the end, never before 0", () => {
    expect(trimLeft(BAR, BAR, 1000, BEAT)).toBe(BAR + BEAT);
    expect(trimLeft(BAR, BAR, 5 * BAR, BEAT)).toBe(2 * BAR - BEAT);
    expect(trimLeft(BAR, BAR, -5 * BAR, BEAT)).toBe(0);
  });
  it("a group moves across tracks together, never off the first or last", () => {
    expect(laneDelta(3, [0, 1], 4)).toBe(2);
    expect(laneDelta(-3, [1, 2], 4)).toBe(-1);
    expect(laneDelta(1, [], 4)).toBe(0);
  });
});

describe("selection", () => {
  const blocks = [
    { id: "a", laneIdx: 0, startTick: 0, lengthTicks: BAR },
    { id: "b", laneIdx: 1, startTick: BAR, lengthTicks: BAR },
    { id: "c", laneIdx: 2, startTick: 4 * BAR, lengthTicks: BAR },
  ];
  it("the drag box takes what it touches, dragged either way", () => {
    expect(boxSelect(blocks, BAR - 1, 2 * BAR, 0, 1)).toEqual(["a", "b"]);
    expect(boxSelect(blocks, 5 * BAR, 3 * BAR, 2, 0)).toEqual(["c"]);
    expect(boxSelect(blocks, BAR, 2 * BAR, 0, 0)).toEqual([]); // touching an edge is not overlapping
  });
  it("a group duplicates by its whole span", () => {
    expect(groupSpan(blocks)).toBe(5 * BAR);
    expect(groupSpan([])).toBe(0);
  });
});

describe("the keyboard map (while the song has the keys)", () => {
  const k = (code: string, key = "", mods: Partial<Record<"ctrlKey" | "metaKey" | "shiftKey" | "altKey", boolean>> = {}) =>
    songKey({ code, key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
  it("Ableton's: Space, ⌫, Ctrl/⌘ D C X V A Z, Shift+Z / Y redo, arrows nudge", () => {
    expect(k("Space", " ")).toBe("play");
    expect(k("Backspace", "Backspace")).toBe("delete");
    expect(k("Delete", "Delete")).toBe("delete");
    expect(k("KeyD", "d", { ctrlKey: true })).toBe("duplicate");
    expect(k("KeyD", "d", { metaKey: true })).toBe("duplicate");
    expect(k("KeyV", "v", { ctrlKey: true })).toBe("paste");
    expect(k("KeyZ", "z", { ctrlKey: true })).toBe("undo");
    expect(k("KeyZ", "Z", { ctrlKey: true, shiftKey: true })).toBe("redo");
    expect(k("KeyY", "y", { ctrlKey: true })).toBe("redo");
    expect(k("ArrowLeft", "ArrowLeft")).toBe("nudgeLeft");
    expect(k("ArrowRight", "ArrowRight", { shiftKey: true })).toBe("nudgeRightBar");
    expect(k("Escape", "Escape")).toBe("deselect");
    expect(k("Tab", "Tab")).toBe("view");
    expect(k("KeyL", "l", { ctrlKey: true })).toBe("loop");
  });
  it("the song's own keys while it has the keyboard (Ableton's where the browser allows; single keys where it does not)", () => {
    expect([k("KeyE", "e", { ctrlKey: true }), k("KeyT", "t"), k("KeyN", "n"), k("KeyQ", "q"), k("Enter", "Enter"), k("F2", "F2"), k("KeyM", "m"), k("KeyS", "s"), k("Equal", "="), k("Minus", "-"), k("Home", "Home")]).toEqual([
      "split",
      "newTrack",
      "newBeat",
      "quantize",
      "edit",
      "rename",
      "mute",
      "solo",
      "zoomIn",
      "zoomOut",
      "home",
    ]);
    // The keys the menus print: no two actions share one.
    const labels = Object.values(SONG_KEY_LABEL);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("everything else is left to the decks", () => {
    expect(k("KeyD", "d")).toBeNull(); // plain D is a deck key
    expect(k("KeyS", "s", { ctrlKey: true })).toBeNull();
    expect(k("Space", " ", { altKey: true })).toBeNull();
  });
});
