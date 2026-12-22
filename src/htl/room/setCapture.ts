// SetCapture (Epic G1a) — the host-side recorder for a live broadcast. It tees the
// client's OUTBOUND recipe messages (the same stream a tuned-in listener reconstructs the
// mix from) into a timestamped log while the host is live. On broadcast-end the host POSTs
// the log; it lands in R2 and replays on-device (G1c) through the same engine handlers.
//
// Commands only — NO audio (the legal posture + why a recipe is tiny). We keep the
// recipe-relevant kinds and drop the rest: `stemview`/`lyrics` are display data the device
// regenerates from the track, control-plane handshakes (join/listen/grant…) aren't the mix,
// and 20 Hz `tick`s are a live drift anchor a recording doesn't need (its clock is local) —
// so ticks are downsampled to ~1/sec position anchors. Host-side capture is the v1 choice:
// the recipe is cheap and it dodges the DjRoom write-quota ceiling. Co-DJ intents that flow
// through the server but not this device aren't captured (solo host = full capture; G5), EXCEPT a guest's
// pad presses (recordGuest): everyone plays the host's pads, and a press leaves nothing in a snapshot.
import type { ClientMsg, Intent } from "./protocol";
import { REPEAT_ACTION } from "../studio/takeWire";
import { ENGINE_VERSION } from "./protocol";

export interface CaptureEntry {
  t: number; // ms since capture start
  m: ClientMsg; // the recipe message (state / intent / automix / tick)
}

export interface TrackMark {
  videoId: string;
  title?: string;
  artist?: string;
  at: number; // ms since capture start
}

/** The serialized recipe a host POSTs on broadcast-end (→ R2 log + a D1 `sets` row). */
export interface CapturedSet {
  engineVersion: number;
  duration: number; // ms
  log: CaptureEntry[];
  tracklist: TrackMark[];
  coverVideo: string | null;
}

// Recipe-relevant outbound messages — the deterministic-rebuild stream. Everything else is
// excluded (see the file header for why).
const CAPTURED: ReadonlySet<ClientMsg["t"]> = new Set(["state", "intent", "automix", "tick"]);
const TICK_MIN_MS = 1000; // ≥1s between captured position ticks
const MAX_ENTRIES = 200_000; // safety cap (~hours of intents) so a runaway log can't OOM the tab

export class SetCapture {
  private active = false;
  private t0 = 0;
  private log: CaptureEntry[] = [];
  private marks: TrackMark[] = [];
  private lastTick = -Infinity;
  private cover: string | null = null;
  private guests = new Map<string, number>(); // room peer → its number in the log (never the peer id)

  // The clock is injectable so tests drive it deterministically; live it's the monotonic
  // performance clock (immune to wall-clock jumps mid-set).
  constructor(private clock: () => number = SetCapture.defaultClock) {}
  private static defaultClock(): number {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  get capturing(): boolean {
    return this.active;
  }

  /** Begin a fresh capture (host went live). */
  start(): void {
    this.active = true;
    this.t0 = this.clock();
    this.log = [];
    this.marks = [];
    this.lastTick = -Infinity;
    this.cover = null;
    this.guests.clear();
  }

  /** A guest's intent, as it reaches the host: kept only when it is a pad press or a held repeat. */
  recordGuest(intent: Intent, from: string): void {
    if (!this.active) return;
    if (intent.kind !== "sample" && !(intent.kind === "board" && intent.id === REPEAT_ACTION)) return;
    const by = this.guests.get(from) ?? this.guests.size + 1;
    this.guests.set(from, by);
    this.record({ t: "intent", intent, by });
  }

  /** The tee: every outbound client message passes here. Cheap no-op when not capturing. */
  record(m: ClientMsg): void {
    if (!this.active || !CAPTURED.has(m.t)) return;
    const t = this.clock() - this.t0;
    if (m.t === "tick") {
      if (t - this.lastTick < TICK_MIN_MS) return; // downsample the 20 Hz clock
      this.lastTick = t;
    }
    if (this.log.length >= MAX_ENTRIES) return;
    this.log.push({ t, m });
  }

  /** The host's now-playing changed → a tracklist marker (deduped on consecutive videoId). */
  mark(track: { videoId: string; title?: string; artist?: string }): void {
    if (!this.active || !track.videoId) return;
    const last = this.marks[this.marks.length - 1];
    if (last && last.videoId === track.videoId) return;
    this.marks.push({ videoId: track.videoId, title: track.title, artist: track.artist, at: this.clock() - this.t0 });
    if (!this.cover) this.cover = track.videoId; // first track = the card thumbnail
  }

  /** The recording so far, for a checkpoint that outlives this tab (see captureRecovery). Null when
   *  not capturing. The log is copied, so the caller can store it while capture goes on. */
  checkpoint(): CapturedSet | null {
    if (!this.active) return null;
    return {
      engineVersion: ENGINE_VERSION,
      duration: this.clock() - this.t0,
      log: this.log.slice(),
      tracklist: this.marks.slice(),
      coverVideo: this.cover,
    };
  }

  /** Put an earlier part of THIS broadcast in front of what has been captured since: the host's tab
   *  reloaded mid-set, the room stayed live, and the capture restarted empty. Everything captured
   *  since the restart moves `earlier.duration + gapMs` later, so the set reads as one timeline with
   *  the time the host was away kept as real time. No-op when not capturing. */
  adopt(earlier: CapturedSet, gapMs: number): void {
    if (!this.active) return;
    const shift = earlier.duration + Math.max(0, gapMs);
    const room = MAX_ENTRIES - earlier.log.length;
    this.log = earlier.log.concat(this.log.slice(0, Math.max(0, room)).map((e) => ({ t: e.t + shift, m: e.m })));
    this.marks = earlier.tracklist.concat(this.marks.map((k) => ({ ...k, at: k.at + shift })));
    this.lastTick = this.lastTick + shift;
    this.t0 -= shift;
    this.cover = earlier.coverVideo ?? this.cover;
  }

  /** Stop + return the captured recipe, or null if nothing worth keeping. Idempotent —
   *  a second call (close() racing goPublic(false)) returns null. */
  stop(): CapturedSet | null {
    if (!this.active) return null;
    this.active = false;
    const duration = this.clock() - this.t0;
    const log = this.log;
    const tracklist = this.marks;
    const coverVideo = this.cover;
    this.log = [];
    this.marks = [];
    this.cover = null;
    // A momentary go-live → -off with no real activity isn't a set; don't persist an empty.
    if (log.length === 0 && tracklist.length === 0) return null;
    return { engineVersion: ENGINE_VERSION, duration, log, tracklist, coverVideo };
  }
}
