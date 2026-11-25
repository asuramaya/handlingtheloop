import { useSyncExternalStore } from "react";

// ★ THE LIBRARY'S BROWSE CURSOR IS A CONTROLLER'S CUE (operator, 2026-11-24: "with no midi controller
// plugged, i still get the interface cues for a controller wheel, which is noisy and incorrect").
// The highlighted row is where an FLX4's browse knob sits and what its LOAD buttons load. Without a
// controller it was a second, unexplained highlight next to the selection. It shows when one of the
// two things that drive it is in play: a real (non-virtual) controller is connected, or the arrow
// keys have browsed the library this session.

let hardware = false;
let keyboard = false;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

/** A real controller is (or is no longer) connected. */
export function setBrowseHardware(on: boolean): void {
  if (hardware === on) return;
  hardware = on;
  emit();
}
/** Something browsed the library (the arrows, a gamepad, a controller knob): show the cursor from now on. */
export function noteBrowse(): void {
  if (keyboard) return;
  keyboard = true;
  emit();
}
export function browseCueOn(): boolean {
  return hardware || keyboard;
}
/** For tests. */
export function resetBrowseCue(): void {
  hardware = false;
  keyboard = false;
  emit();
}

export function useBrowseCue(): boolean {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    browseCueOn,
    () => false,
  );
}
