// MOVE A PAD (operator, 2026-12-21: "a way to move pad to another position"): Move in the pad's menu picks it
// up, the next SMP pad pressed, on either deck and in any bank, is where it goes. While one is picked up no
// pad press plays or grabs anything. This device's own state: only the move itself crosses the room.
import { useSyncExternalStore } from "react";

let from: number | null = null;
const listeners = new Set<() => void>();
const set = (v: number | null) => {
  if (v === from) return;
  from = v;
  for (const f of listeners) f();
};
/** The kit pad picked up, or null. */
export const pickedPad = () => from;
export const pickPad = (k: number) => set(k);
export const dropPad = () => set(null);
export const usePickedPad = () => useSyncExternalStore((f) => (listeners.add(f), () => void listeners.delete(f)), pickedPad, pickedPad);

/** A press on kit pad `to`. True = it was the target of a move (or put the pad back down): not a press. */
export function placePad(to: number, move: (from: number, to: number) => void): boolean {
  if (from === null) return false;
  const f = from;
  set(null);
  if (f !== to) move(f, to);
  return true;
}
