// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioEngine } from "@htl/audio";
import type { MidiEvent } from "@htl/midi";
import { GamepadEngine } from "./GamepadEngine";

const L3 = 10;
const A = 0;

/** A standard-mapping pad whose buttons the test flips between frames. */
function fakePad() {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }));
  return { id: "test pad", mapping: "standard", connected: true, axes: [0, 0, 0, 0], buttons } as unknown as Gamepad & {
    buttons: { pressed: boolean }[];
  };
}

describe("GamepadEngine sends the key-up a MIDI controller would", () => {
  let pad: ReturnType<typeof fakePad> | null;
  let events: MidiEvent[];
  let libOpen: boolean;
  let gp: GamepadEngine;
  const frame = () => (gp as unknown as { loop: () => void }).loop();
  const buttons = () => events.filter((e) => e.type === "button") as Extract<MidiEvent, { type: "button" }>[];

  beforeEach(() => {
    pad = fakePad();
    events = [];
    libOpen = false;
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("navigator", { getGamepads: () => [pad] });
    gp = new GamepadEngine({
      engine: {} as AudioEngine,
      getFocused: () => "A",
      onEvent: (e) => events.push(e),
      getLibraryOpen: () => libOpen,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("L3 CUE: down on press, up on release (it used to never end the preview)", () => {
    frame();
    pad!.buttons[L3].pressed = true;
    frame();
    frame(); // held: no repeat
    pad!.buttons[L3].pressed = false;
    frame();
    expect(buttons().map((e) => [e.action, e.pressed])).toEqual([
      ["cue", true],
      ["cue", false],
    ]);
  });

  it("a button held when the library opens is released, not left down", () => {
    pad!.buttons[L3].pressed = true;
    frame();
    libOpen = true;
    frame();
    pad!.buttons[L3].pressed = false;
    frame();
    expect(buttons().map((e) => [e.action, e.pressed])).toEqual([
      ["cue", true],
      ["cue", false],
    ]);
  });

  it("switched off in Settings: releases what it held, then ignores the pad", () => {
    let enabled = true;
    gp = new GamepadEngine({ engine: {} as AudioEngine, getFocused: () => "A", onEvent: (e) => events.push(e), getEnabled: () => enabled });
    pad!.buttons[L3].pressed = true;
    frame();
    enabled = false;
    frame();
    pad!.buttons[A].pressed = true;
    frame();
    expect(buttons().map((e) => [e.action, e.pressed])).toEqual([
      ["cue", true],
      ["cue", false],
    ]);
  });

  it("a pad unplugged mid-press releases what it held", () => {
    pad!.buttons[A].pressed = true;
    pad!.buttons[L3].pressed = true;
    frame();
    pad = null;
    frame();
    const ups = buttons().filter((e) => !e.pressed).map((e) => e.action).sort();
    expect(ups).toEqual(["cue", "play"]);
  });
});
