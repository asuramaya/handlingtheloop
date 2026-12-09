// Which KIT BANK (A–H) the pads show — this device's view, for the decks' SMP pads (deck A plays
// pads 1–8 of the bank, deck B pads 9–16; the song panel that also showed it was retired 2026-12-05). Not song data: two people
// in a room can each be on their own bank, as two MPC players would be.
import { useSyncExternalStore } from "react";

const KEY = "htl:kitBank";
const listeners = new Set<() => void>();
let bank = (() => {
  try {
    const n = Number(localStorage.getItem(KEY));
    return Number.isInteger(n) && n >= 0 && n < 8 ? n : 0;
  } catch {
    return 0;
  }
})();

export const kitBank = () => bank;
export function setKitBank(b: number): void {
  if (!(Number.isInteger(b) && b >= 0 && b < 8) || b === bank) return;
  bank = b;
  try {
    localStorage.setItem(KEY, String(b));
  } catch {
    /* private mode */
  }
  for (const f of listeners) f();
}
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
export const useKitBank = () => useSyncExternalStore(subscribe, kitBank, kitBank);

/** The kit pad a deck's SMP pad `slot` (0–7) plays on bank `b`: deck A the bank's pads 1–8, B 9–16. */
export const deckKitPad = (deck: "A" | "B", slot: number, b = bank) => b * 16 + (deck === "A" ? 0 : 8) + slot;
