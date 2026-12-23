// Pure helpers over a recorded set's log (see useSetReplay). No engine, no React: tested directly.
import { EMPTY_EJECT_MS } from "../room/sessionFollow";
import type { ClientMsg } from "@htl/room";
import type { RecordedEntry } from "./useSetReplay";

type DeckKey = "A" | "B";
/** The track each deck holds, by video id (null = empty). */
export type DeckTracks = Record<DeckKey, string | null>;

/** Fold one recipe message into the tracks the decks hold: a snapshot re-bases both, a load intent
 *  changes one. Mutates and returns `vid`. */
export function trackChange(vid: DeckTracks, m: ClientMsg): DeckTracks {
  if (m.t === "state") {
    const decks = (m.snapshot as { decks?: Partial<Record<DeckKey, { videoId?: string | null }>> } | null)?.decks;
    if (decks) for (const k of ["A", "B"] as DeckKey[]) if (decks[k]) vid[k] = decks[k]!.videoId || null;
  } else if (m.t === "intent" && m.intent.kind === "load") vid[m.intent.deck] = m.intent.videoId || null;
  return vid;
}

/** The tracks the decks hold once the first `end` entries have played. */
export function tracksAt(log: RecordedEntry[], end: number): DeckTracks {
  const vid: DeckTracks = { A: null, B: null };
  for (let i = 0; i < end && i < log.length; i++) trackChange(vid, log[i].m);
  return vid;
}

/** ★ STAMP THE TRACK ON EVERY TICK. A tick names the track it is driving (`vid`), and the follower
 *  uses that to refuse a deck holding the wrong one: it stays quiet while the right track loads,
 *  silences a deck the set had empty, and re-loads a track whose load was lost (decideTickResync).
 *  Sets recorded before ticks carried `vid` (the three public June sets, seen 2026-12-17) gave the
 *  follower nothing to compare, so a seek onto a new track drove the OLD song from the new position
 *  for the seconds the new one took to load, and an empty deck in the set kept playing whatever the
 *  listener had on it. The recipe already says which track each deck holds at every moment, through
 *  its snapshots and load intents, so the stamp is rebuilt from it. A tick that has its own stamp
 *  keeps it. Returns a new log; the input is not mutated. */
export function stampTickTracks(log: RecordedEntry[]): RecordedEntry[] {
  const vid: DeckTracks = { A: null, B: null };
  return log.map((e) => {
    const m = e.m;
    if (m.t !== "tick") {
      trackChange(vid, m);
      return e;
    }
    let changed = false;
    const decks = { ...m.decks };
    for (const k of ["A", "B"] as DeckKey[]) {
      const d = decks[k];
      if (d && d.vid === undefined) {
        decks[k] = { ...d, vid: vid[k] };
        changed = true;
      }
    }
    return changed ? { ...e, m: { ...m, decks } as ClientMsg } : e;
  });
}

/** ★ A DECK THAT BLINKS EMPTY WAS RELOADING, NOT EMPTIED. A host's page reload (or a slow load) ticks
 *  `vid: null` until its own track is back. Live, a follower rides that out (EMPTY_EJECT_MS); a replay
 *  ejects at once, so one such tick threw the track off the deck and the set then stood waiting for it
 *  ("Loading the next track…", seen 2026-12-22). A replay can look ahead: an empty run shorter than that
 *  grace, between two ticks that hold a track, says nothing about the deck and is left out of its ticks.
 *  Returns a new log; the input is not mutated. */
export function dropEmptyBlinks(log: RecordedEntry[], graceMs = EMPTY_EJECT_MS): RecordedEntry[] {
  const drop = new Map<number, Set<DeckKey>>();
  for (const k of ["A", "B"] as DeckKey[]) {
    let held = false; // the deck has held a track by now
    let run: number[] = [];
    log.forEach((e, i) => {
      const d = e.m.t === "tick" ? e.m.decks[k] : undefined;
      if (!d) return;
      if (d.vid === null) {
        if (held) run.push(i);
        return;
      }
      if (run.length && e.t - log[run[0]].t < graceMs) for (const j of run) (drop.get(j) ?? drop.set(j, new Set()).get(j)!).add(k);
      run = [];
      held = true;
    });
  }
  if (!drop.size) return log;
  return log.map((e, i) => {
    const ks = drop.get(i);
    if (!ks || e.m.t !== "tick") return e;
    const decks = { ...e.m.decks };
    for (const k of ks) delete decks[k];
    return { ...e, m: { ...e.m, decks } as ClientMsg };
  });
}

/** The key under which a later intent fully REPLACES an earlier one (an absolute value: a fader, the
 *  crossfader, an effect parameter), or null when every occurrence matters (a jog delta, transport,
 *  a load, a rack change). */
export function absoluteKey(m: ClientMsg): string | null {
  if (m.t === "automix") return "automix";
  if (m.t !== "intent") return null;
  const i = m.intent;
  switch (i.kind) {
    case "crossfade":
      return "xf";
    case "control":
      return `control:${i.deck}:${i.param}`;
    case "stemGain":
      return `stemGain:${i.deck}:${i.stem}`;
    case "fxParam":
      return `fxParam:${i.deck}:${i.chain ?? ""}:${i.slot}:${i.param}`;
    default:
      return null;
  }
}

/** The messages a seek replays to rebuild the board between a snapshot and the target, with every
 *  absolute value reduced to its LAST setting, kept at that setting's place in the order. A fader
 *  ridden for a minute is hundreds of intents whose only lasting effect is the final one; replaying
 *  them all made a seek into a long set stall the page (811 ms measured on a 20-minute set). */
export function collapseForSeek(msgs: ClientMsg[]): ClientMsg[] {
  const last = new Map<string, number>();
  msgs.forEach((m, i) => {
    const k = absoluteKey(m);
    if (k) last.set(k, i);
  });
  return msgs.filter((m, i) => {
    const k = absoluteKey(m);
    return k == null || last.get(k) === i;
  });
}

/** An intent from an older bundle that acts AT THE RECEIVER'S PLAYHEAD (loop in/out/beat, a hot-cue
 *  press or save with no result attached) rather than carrying where it happened. */
export function actsAtPlayhead(m: ClientMsg): DeckKey | null {
  if (m.t !== "intent") return null;
  const i = m.intent;
  if (i.kind === "loop" && i.state === undefined && i.action !== "exit") return i.deck;
  if (i.kind === "hotcue" && i.action !== "clear" && i.cue === undefined && i.loop === undefined && i.position == null) return i.deck;
  return null;
}

/** What a seek replays between the last snapshot and the target, in order (ticks excluded; the
 *  caller fires the last one itself).
 *
 *  ★ THE PLAYHEAD DOES NOT MOVE DURING A REBUILD. A recorded set from an older bundle says only
 *  "loop in", "loop out", "hot cue 3", and the receiver applies each at ITS playhead. Live, the deck
 *  is playing, so those land where the host pressed them; in a seek they arrive in one burst on a
 *  paused deck, every in and out on the same spot: a zero-length loop that froze the deck (seen
 *  2026-12-17 seeking a June set to 11:37, deck A stuck at 2:38 where the host was looping 1:16-1:45).
 *  So the rebuild follows each deck's playhead through the recipe (snapshot, ticks, seeks, play and
 *  pause, loads) and moves the paused deck to where it was before each such intent. Jog deltas are
 *  not followed; the next tick re-anchors. */
export function seekRebuild(entries: RecordedEntry[]): ClientMsg[] {
  const head: Record<DeckKey, { pos: number; at: number; playing: boolean }> = {
    A: { pos: 0, at: 0, playing: false },
    B: { pos: 0, at: 0, playing: false },
  };
  const out: ClientMsg[] = [];
  for (const { t, m } of entries) {
    if (m.t === "state") {
      const decks = (m.snapshot as { decks?: Partial<Record<DeckKey, { position?: number; playing?: boolean }>> } | null)?.decks;
      if (decks) for (const k of ["A", "B"] as DeckKey[]) if (decks[k]) head[k] = { pos: decks[k]!.position ?? 0, at: t, playing: !!decks[k]!.playing };
      continue;
    }
    if (m.t === "tick") {
      for (const k of ["A", "B"] as DeckKey[]) {
        const d = m.decks[k];
        if (d) head[k] = { pos: d.pos, at: t, playing: d.playing };
      }
      continue;
    }
    const deck = actsAtPlayhead(m);
    if (deck) {
      const h = head[deck];
      const position = h.pos + (h.playing ? (t - h.at) / 1000 : 0);
      out.push({ t: "intent", intent: { kind: "transport", deck, action: "seek", position } } as ClientMsg);
    }
    out.push(m);
    if (m.t === "intent") {
      const i = m.intent;
      if (i.kind === "transport") {
        const h = head[i.deck];
        const now = h.pos + (h.playing ? (t - h.at) / 1000 : 0);
        head[i.deck] = { pos: i.action === "seek" && i.position != null ? i.position : now, at: t, playing: i.action === "play" ? true : i.action === "pause" ? false : h.playing };
      } else if (i.kind === "load") head[i.deck] = { pos: 0, at: t, playing: false };
    }
  }
  return collapseForSeek(out);
}

/** What moves a deck's playhead other than time. */
const MOVES_HEAD = new Set(["transport", "jog", "hotcue", "cue", "loop", "loopBounds", "load"]);

/** ★ THE LAST TICK BEFORE A MOMENT IS UP TO A SECOND OLD (a recording keeps about one a second). Landing a
 *  seek or a resume on it left each deck that much behind the set, too little for the follower to correct.
 *  Returns the tick at `i` with every playing deck's playhead carried to `target`; a deck something moved in
 *  between keeps its recorded one. */
export function tickCarriedTo(log: RecordedEntry[], i: number, target: number): ClientMsg {
  const m = log[i].m;
  if (m.t !== "tick") return m;
  const dt = (target - log[i].t) / 1000;
  if (!(dt > 0)) return m;
  const moved = new Set<string>();
  for (let j = i + 1; j < log.length && log[j].t <= target; j++) {
    const x = log[j].m;
    if (x.t === "intent" && MOVES_HEAD.has(x.intent.kind) && "deck" in x.intent) moved.add(x.intent.deck);
  }
  const decks = { ...m.decks };
  for (const k of ["A", "B"] as DeckKey[]) {
    const d = decks[k];
    if (d?.playing && !moved.has(k)) decks[k] = { ...d, pos: d.pos + dt * (d.rate && d.rate > 0 ? d.rate : 1) };
  }
  return { ...m, decks };
}
