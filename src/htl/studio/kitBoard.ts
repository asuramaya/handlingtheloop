// THE KIT BOARD — the document behind the pads: the kit's edits, their undo, and how they reach the room
// and the saved board. This is the part of the studio that is LIVE. The song (lanes, blocks, transport,
// launcher, warp, export) is the DAW layer, parked (daw.ts): it is `Studio` in studio.ts, built on this.
//
// ★ THE DOCUMENT KEEPS ITS WHOLE SHAPE. A song someone made before the arranger was retired still comes in
// from a room or a saved board, is kept, and goes out again unchanged. It is only never played.

import {
  type ArrangementDoc,
  type BoardPad,
  KIT_ID,
  KIT_PADS,
  type Op,
  type PackedDoc,
  type Stamp,
  applyAll,
  diffSong,
  emptyDoc,
  kitOf,
  packDoc,
  padLayers,
  putKitPad,
  songBpm,
  unpackOps,
} from "./arrangement";
import type { SourceRef } from "./source";

export interface KitBoardDeps {
  /** Time for edit STAMPS: server time in a room, wall clock solo (survives a reload, unlike perf). */
  stampMs: () => number;
  /** Who edits — the stamp tie-breaker, and the prefix of every id this board mints. */
  author: string;
  /** LOCAL edits → the room. Never called for applied remote ops. */
  onOps?: (ops: Op[]) => void;
  /** The document changed (local or remote) — the UI re-renders. */
  onChange?: () => void;
}

/** One undoable gesture: what to write to put it back, and what to write to do it again. */
interface UndoEntry {
  undo: Omit<Op, "stamp">[];
  redo: Omit<Op, "stamp">[];
  /** A continuous gesture (a fader drag): later edits with the same key join this entry. */
  key?: string;
  at?: number;
}

/** How long a paused gesture still joins its undo entry (ms). */
const GESTURE_JOIN_MS = 1500;

/** How many gestures undo remembers. */
export const UNDO_DEPTH = 100;

/** The song (transport) fields that are EDITS, not performance: undo takes them back. */
const UNDOABLE_SONG = new Set(["tempoAuto"]);

export class KitBoard {
  protected docState: ArrangementDoc = emptyDoc();
  protected lastStamp = 0;
  /** This board's own edits, undoable: each entry is the setpoints that put things back. */
  protected undoStack: UndoEntry[] = [];
  protected redoStack: UndoEntry[] = [];
  /** Inside batch(): edits join this one entry instead of making their own. */
  protected batching: UndoEntry | null = null;

  constructor(protected readonly d: KitBoardDeps) {}

  get doc(): ArrangementDoc {
    return this.docState;
  }
  /** The tempo a pad with no deck plays at: the one the document holds, else 120. */
  get bpm(): number {
    return songBpm(this.docState);
  }
  // ── THE KIT (arrangement.ts): the board's 8×16 pads, song data ─────────────────────────────────
  /** The kit: pad index (0–127) → its sound. */
  get kit(): Record<number, BoardPad> {
    return kitOf(this.docState);
  }
  /** Load kit pad `i` with a sound (null empties it). An edit: the room gets it, undo takes it back. */
  loadPad(i: number, pad: BoardPad | null, gesture?: string): void {
    if (!(i >= 0 && i < KIT_PADS)) return;
    this.edit(putKitPad(this.stamp(), i, pad), true, gesture);
  }

  /** Every distinct sound the board needs — what the bake layer should warm. */
  get sources(): SourceRef[] {
    const out = new Map<string, SourceRef>();
    for (const p of Object.values(this.kit)) for (const l of padLayers(p)) out.set(JSON.stringify(l.source), l.source);
    return [...out.values()];
  }

  /** Run several edits as ONE undoable gesture (a multi-select move, a group duplicate). */
  batch<T>(fn: () => T): T {
    if (this.batching) return fn();
    const entry: UndoEntry = { undo: [], redo: [] };
    this.batching = entry;
    try {
      return fn();
    } finally {
      this.batching = null;
      if (entry.undo.length) {
        this.undoStack.push(entry);
        if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
        this.redoStack = [];
      }
    }
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /**
   * Undo this board's last gesture. LOCAL undo, multiplayer-safe: it writes the previous values back
   * as NEW setpoints (fresh stamps), so it crosses the room like any edit and every board converges.
   * It never reaches into another board's edits.
   */
  undo(): boolean {
    const e = this.undoStack.pop();
    if (!e) return false;
    this.redoStack.push(e);
    this.replay(e.undo);
    return true;
  }

  redo(): boolean {
    const e = this.redoStack.pop();
    if (!e) return false;
    this.undoStack.push(e);
    this.replay(e.redo);
    return true;
  }

  protected replay(ops: readonly Omit<Op, "stamp">[]): void {
    const stamp = this.stamp();
    this.edit([...ops.map((o) => ({ ...o, stamp })), ...this.replayExtra(ops, stamp)], false);
  }

  // ── the room ───────────────────────────────────────────────────────────────────────────────────

  /** Ops from another board. Never emits. Order-free and idempotent (LWW on stamps). */
  apply(ops: readonly Op[]): void {
    const before = this.docState;
    for (const o of ops) if (o.stamp.t > this.lastStamp) this.lastStamp = o.stamp.t; // never stamp behind what we have seen
    this.docState = applyAll(this.docState, ops);
    if (this.docState !== before) this.changed();
  }

  /** ★ OPS FROM ELSEWHERE THAT THIS BOARD NOW OWNS (the account's kit, server/kit.ts): applied like
   *  `apply`, and the ones that WON handed to the room with their own stamps, so the room converges on
   *  them too. Not undoable: it is a restore, not an edit. */
  adopt(ops: readonly Op[]): Op[] {
    const won: Op[] = [];
    for (const o of ops) {
      const before = this.docState;
      if (o.stamp.t > this.lastStamp) this.lastStamp = o.stamp.t;
      this.docState = applyAll(this.docState, [o]);
      if (this.docState !== before) won.push(o);
    }
    if (won.length) {
      this.changed();
      this.d.onOps?.(won);
    }
    return won;
  }

  /** The whole document, packed, for the board snapshot. */
  snapshot(): PackedDoc {
    return packDoc(this.docState);
  }

  /** Merge a snapshot. Never emits; merging is applying its cells, so nothing newer is lost. */
  applySnapshot(p: unknown): void {
    this.apply(unpackOps(p));
  }

  /** ★ LOAD A SNAPSHOT WHOLE, discarding what is here (docs/session-state.md: the board is replaced
   *  on a visit, never merged). Merging is right between copies of ONE board (a room's guests, two
   *  tabs). Between two boards, it put one person's song and pads into another's. Undo goes too: its
   *  entries describe the board that just left. null/absent = an empty song. Never emits. */
  replaceSnapshot(p: unknown): void {
    this.stopAll();
    this.undoStack = [];
    this.redoStack = [];
    this.docState = applyAll(emptyDoc(), p ? unpackOps(p) : []);
    for (const o of p ? unpackOps(p) : []) if (o.stamp.t > this.lastStamp) this.lastStamp = o.stamp.t;
    this.changed();
  }

  /** Put the song back to `was` (the host's restore point) as an ordinary edit: new stamps, one undo step,
   *  and the room gets it. True when anything changed. */
  putBack(was: unknown): boolean {
    const ops = diffSong(was, this.snapshot());
    if (!ops.length) return false;
    const stamp = this.stamp();
    this.edit(ops.map((o) => ({ ...o, stamp })));
    return true;
  }

  dispose(): void {
    this.stopAll();
  }

  // ── what the song adds (Studio) ────────────────────────────────────────────────────────────────

  /** More setpoints an undo needs (a tempo edit undone while the song plays). */
  protected replayExtra(_ops: readonly Omit<Op, "stamp">[], _stamp: Stamp): Op[] {
    return [];
  }
  /** Silence whatever the document is sounding. The kit sounds nothing by itself. */
  protected stopAll(): void {}
  /** The document changed. */
  protected changed(): void {
    this.d.onChange?.();
  }

  protected stamp() {
    const t = Math.max(this.d.stampMs(), this.lastStamp + 1);
    this.lastStamp = t;
    return { t, author: this.d.author };
  }

  protected edit(ops: Op[], record = true, gesture?: string): void {
    if (record) this.remember(ops, gesture);
    this.docState = applyAll(this.docState, ops);
    this.d.onOps?.(ops);
    this.changed();
  }

  /**
   * Note how to put back what `ops` are about to change. The transport is not undoable (play/stop is
   * not an edit to the song). An entity that did not exist comes back as deleted; a field that had no
   * value comes back as null (every view ignores a null) — never as "missing", which LWW cannot express.
   */
  protected remember(ops: readonly Op[], gesture?: string): void {
    const undo: Omit<Op, "stamp">[] = [];
    const seen = new Set<string>();
    for (const o of ops) {
      if ((o.kind === "song" && !UNDOABLE_SONG.has(o.field) && o.id !== KIT_ID) || o.field === "play") continue; // the transport and the launcher are performance, not edits
      const ent = this.docState.entities[o.kind]?.[o.id];
      if (!ent && o.id !== KIT_ID) { // the kit is never deleted: its first pad comes back empty, below
        const k = `${o.kind}/${o.id}/deleted`;
        if (!seen.has(k)) (seen.add(k), undo.push({ kind: o.kind, id: o.id, field: "deleted", value: true }));
        continue;
      }
      const k = `${o.kind}/${o.id}/${o.field}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const prev = ent?.[o.field]?.value;
      undo.push({ kind: o.kind, id: o.id, field: o.field, value: prev === undefined ? (o.field === "deleted" || o.id === KIT_ID ? false : null) : prev });
    }
    if (undo.length === 0) return;
    // Redo writes the ops again — and lifts the tombstone undo put on anything they CREATED.
    const created = undo.filter((u) => u.field === "deleted" && u.value === true && !ops.some((o) => o.kind === u.kind && o.id === u.id && o.field === "deleted"));
    const redo = [...ops.filter((o) => (o.kind !== "song" || UNDOABLE_SONG.has(o.field) || o.id === KIT_ID) && o.field !== "play").map(({ kind, id, field, value }) => ({ kind, id, field, value })), ...created.map((u) => ({ ...u, value: false }))];
    const last = this.undoStack[this.undoStack.length - 1];
    const now = this.d.stampMs();
    if (gesture && !this.batching && last?.key === gesture && now - (last.at ?? 0) < GESTURE_JOIN_MS) {
      // The same drag, still going: keep the values from before it began; redo goes to where it is now.
      last.redo.push(...redo);
      last.at = now;
      this.redoStack = [];
      return;
    }
    if (this.batching) {
      // Earlier ops in the batch already hold the ORIGINAL values: keep theirs.
      const have = new Set(this.batching.undo.map((u) => `${u.kind}/${u.id}/${u.field}`));
      this.batching.undo.push(...undo.filter((u) => !have.has(`${u.kind}/${u.id}/${u.field}`)));
      this.batching.redo.push(...redo);
      return;
    }
    this.undoStack.push({ undo, redo, key: gesture, at: now });
    if (this.undoStack.length > UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
  }
}
