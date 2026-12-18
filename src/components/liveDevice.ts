import type { Deck } from "@htl/audio";

/** The device in `slot` NOW, for a per-frame loop — but only if it is still the same KIND as the one
 *  the loop was started for (`dev0`); otherwise `dev0`.
 *
 *  ★ A RACK CAN CHANGE UNDER A RUNNING LOOP. The visualisers re-read the slot every frame (so a preset
 *  load or a re-built device is drawn, not a stale object), and cast what they found to their own
 *  device type. When a chain edit, a room intent or a set replay put a DIFFERENT effect in that slot,
 *  the cast lied and the frame threw (seen 2026-12-17 replaying a set: "xoverHzOf is not a function",
 *  a saturator's visualiser handed another device). Same kind or the device it started with. */
export function liveDevice<T extends { kind: string }>(deck: Pick<Deck, "fxDeviceAt">, slot: number, dev0: T): T {
  const d = deck.fxDeviceAt(slot) as { kind?: string } | undefined;
  return d && d.kind === dev0.kind ? (d as unknown as T) : dev0;
}
