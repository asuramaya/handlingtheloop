import { createContext } from "react";

type Id = "A" | "B";
/** The host's restore point, asked per item: the act that puts it back, or null when there is nothing to
 *  put back (unchanged, no point yet, or this is not your board). docs/session-state.md. */
export interface RestoreApi {
  /** Kit pads (0–127) by index: one pad, or a bank's sixteen. */
  pads(k: readonly number[]): (() => void) | null;
  /** A chain by name; null = the deck's master chain. */
  chain(deck: Id, name: string | null): (() => void) | null;
  rack(deck: Id): (() => void) | null;
  cues(deck: Id): (() => void) | null;
  /** The whole board: asks first. */
  board(): (() => void) | null;
  /** …and does it. */
  boardNow(): void;
}
export const RestoreContext = createContext<RestoreApi | null>(null);
export const RESTORE_GLYPH = "⟲";
/** The act a menu's foot shows, or nothing. */
export const restoreAct = (go: (() => void) | null | undefined, what: string, close: () => void) =>
  go ? [{ glyph: RESTORE_GLYPH, word: "Restore", title: `Put ${what} back as it was before this session`, onClick: () => { go(); close(); } }] : [];
