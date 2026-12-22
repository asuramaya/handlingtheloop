// WHO IS PRESSING. Each other person in the room (or in a recorded set) gets a small number for as long as
// this page lives, so their pads sound on voices of their own (Sampler.ts voiceOf): two people on one pad
// do not cut each other off. 0 and 1 are this board and the take loops.
import { PRESSER_ME, PRESSER_ROOM0 } from "../audio/Sampler";

const numbers = new Map<string, number>();
let next = PRESSER_ROOM0;

/** The number of the sender `from` (a room peer id); no sender = this board. */
export function presserOf(from: string | undefined): number {
  if (from === undefined) return PRESSER_ME;
  let n = numbers.get(from);
  if (n === undefined) numbers.set(from, (n = next++));
  return n;
}

/** Whether presser `who` is someone else who is not among `here` (they left). */
export function presserGone(who: number, here: ReadonlySet<string>): boolean {
  if (who < PRESSER_ROOM0) return false;
  for (const [id, n] of numbers) if (n === who) return !here.has(id);
  return true;
}
