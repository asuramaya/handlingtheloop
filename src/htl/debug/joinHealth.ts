// Join health (operator, 2026-11-18: yes to "guests automatically send a short join-health report
// when a session join goes wrong"). A guest who joins a playing room and, 20 s later, has no
// snapshot, the wrong track, a stopped deck or a follower still seeking to catch up, used to leave
// nothing behind unless they opened Settings ▸ Debug and pressed Send. This looks ONCE per join, at
// JOIN_WINDOW_MS, and sends one kind='join-health' report only if something did not converge.
//
// Cheap by construction: one timer per join, one read of state the app already holds, nothing on
// the hot path. The assessment is a pure function so the rule is testable without a room.
import type { AutoReportInput } from "./report";

export const JOIN_WINDOW_MS = 20_000;
/** A follower that is still seeking this often in the last stretch of the window is not in sync. */
export const DRIFT_SEEKS = 3;
const DRIFT_LOOKBACK_MS = 10_000;
/** Reconnect blips re-join; a session never sends more than this many. */
export const SESSION_CAP = 3;
const RING_TAIL = 80;

type DeckKey = "A" | "B";

export interface JoinState {
  /** The last snapshot this device holds from the room, or null if none arrived. */
  snapshot: { decks: Record<DeckKey, { videoId: string | null; playing: boolean }> } | null;
  /** This device's decks: what is loaded and whether it plays. */
  local: Record<DeckKey, { loaded: string | null; playing: boolean }>;
  /** Did a tick (the anchor's playhead) arrive since the join? */
  ticksSinceJoin: boolean;
  /** Is this device rendering audio (🔊 on / controlling)? A muted passenger defers decoding by
   *  design, so a deck it has not loaded is not a failure. */
  audible: boolean;
  /** Free-form facts for the report (role, room, status): never PII. */
  facts: Record<string, string>;
}

export interface JoinProblem {
  code: "no-snapshot" | "no-ticks" | "not-loaded" | "not-playing" | "drifting";
  deck?: DeckKey;
}

/** What did not converge, or [] if the join is healthy. */
export function assessJoin(s: JoinState, ring: Array<Record<string, unknown>>, nowT: number): JoinProblem[] {
  if (!s.snapshot) return [{ code: "no-snapshot" }];
  const out: JoinProblem[] = [];
  const playing = (["A", "B"] as const).filter((d) => s.snapshot!.decks[d]?.playing && s.snapshot!.decks[d]?.videoId);
  if (playing.length && !s.ticksSinceJoin) out.push({ code: "no-ticks" });
  if (s.audible) {
    for (const d of playing) {
      const want = s.snapshot.decks[d].videoId;
      if (s.local[d].loaded !== want) out.push({ code: "not-loaded", deck: d });
      else if (!s.local[d].playing) out.push({ code: "not-playing", deck: d });
    }
    const seeks = ring.filter((e) => e.ch === "room.follow.seek" && typeof e.t === "number" && nowT - e.t <= DRIFT_LOOKBACK_MS).length;
    if (playing.length && seeks >= DRIFT_SEEKS) out.push({ code: "drifting" });
  }
  return out;
}

/** One signature per combination of failure kinds (decks folded): the admin counts shapes. */
export function joinSignature(p: JoinProblem[]): string {
  return `join:${[...new Set(p.map((x) => x.code))].sort().join("+")}`.slice(0, 64);
}

export function joinReport(p: JoinProblem[], s: JoinState, ring: Array<Record<string, unknown>>): AutoReportInput {
  const rows: Array<[string, string]> = [
    ["problems", p.map((x) => (x.deck ? `${x.code} ${x.deck}` : x.code)).join(", ")],
    ["window", `${JOIN_WINDOW_MS / 1000} s`],
    ["audible", String(s.audible)],
    ["ticks since join", String(s.ticksSinceJoin)],
    ...Object.entries(s.facts),
  ];
  for (const d of ["A", "B"] as const) {
    const sn = s.snapshot?.decks[d];
    rows.push([`deck ${d}`, `room ${sn ? `${sn.videoId ?? "-"} ${sn.playing ? "playing" : "stopped"}` : "-"} · here ${s.local[d].loaded ?? "-"} ${s.local[d].playing ? "playing" : "stopped"}`]);
  }
  // The room-sync events are the story; everything else in the ring is context.
  const tail = ring.slice(-RING_TAIL);
  return {
    kind: "join-health",
    signature: joinSignature(p),
    description: `join did not converge in ${JOIN_WINDOW_MS / 1000} s: ${rows[0][1]}`,
    sections: [{ title: "Join health", rows }],
    events: tail,
  };
}

let sentThisSession = 0;

/** Tests only. */
export function resetJoinHealth(): void {
  sentThisSession = 0;
}

export interface JoinWatchDeps {
  read: () => JoinState;
  ring: () => Array<Record<string, unknown>>;
  send: (r: AutoReportInput) => unknown;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
}

/** Arm at a join; the timer fires once, assesses, and sends at most one report. `stop()` on leave. */
export function watchJoin(deps: JoinWatchDeps): { stop: () => void } {
  const t = deps.setTimer(() => {
    try {
      if (sentThisSession >= SESSION_CAP) return;
      const s = deps.read();
      const ring = deps.ring();
      const p = assessJoin(s, ring, deps.now());
      if (!p.length) return;
      sentThisSession++;
      deps.send(joinReport(p, s, ring));
    } catch {
      /* a health check must never break the session */
    }
  }, JOIN_WINDOW_MS);
  return { stop: () => deps.clearTimer(t) };
}
