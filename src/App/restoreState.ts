// The boot restore, as a state machine with an outcome for every deck (operator, 2026-11-18, testing
// a refresh with cached stems on an iPhone: "yes, but buggy, still catching edge cases where it fails
// to resume or silently fails").
//
// ★ WHY THIS EXISTS. The restore was `void loadTrackToDeck(id, track, snapshot)` for each deck and
// nothing else: a load that failed set a status pill (some of which clear themselves after 5 s), a
// load that was aborted or hung said nothing at all, and the stems that were supposed to come back
// with the deck were nobody's business once the load landed. Every way it could go wrong ended in
// the same place — a deck that looks restored and is not — and the only way out was another refresh.
// Here each deck ends in exactly one of: landed (with its stems, or a say-so that they did not come
// back), failed (with a reason and a Retry), stalled (still going, too long, with a Retry), or
// superseded (a session took the deck — not a failure, no notice). The audio context and the playback
// engine get their own notices, because a deck can be perfectly restored into a context nobody has
// tapped yet.

export type DeckKey = "A" | "B";

/** Why a load did not land. */
export type LoadFailKind = "offline" | "decode" | "no-source" | "unplayable" | "fetch";

/** What loadTrackToDeck reports. `stems` settles when the deck's stem derive has finished. */
export type LoadOutcome =
  | { landed: true; stems: Promise<void> }
  | { landed: false; why: "aborted" | "superseded" | "stale" | "failed"; kind?: LoadFailKind; detail?: string };

/** Sort a load failure into something a person can act on. `online` is navigator.onLine. */
export function classifyLoadError(e: unknown, online: boolean): LoadFailKind {
  if (!online) return "offline";
  const name = (e as { name?: string } | null)?.name ?? "";
  const msg = String((e as { message?: string } | null)?.message ?? e ?? "");
  // fetch()'s network-level failure: Chrome "Failed to fetch", Safari "Load failed", Firefox
  // "NetworkError when attempting to fetch resource". navigator.onLine is optimistic (true on a
  // captive portal or a dead Wi-Fi), so these read as offline too.
  if (name === "TypeError" && /fetch|load failed|network/i.test(msg)) return "offline";
  if (/network|failed to fetch|load failed|internet connection/i.test(msg)) return "offline";
  if (name === "EncodingError" || /decod/i.test(msg)) return "decode";
  if (/playable source|no playable/i.test(msg)) return "no-source";
  if (/\b4\d\d\b/.test(msg)) return "unplayable";
  return "fetch";
}

export type DeckRestorePhase = "idle" | "loading" | "landed" | "failed" | "stalled" | "superseded";
/** Stems: "n/a" (none expected), "pending" (expected, derive running), "ok", "missing". */
export type StemRestore = "n/a" | "pending" | "ok" | "missing";

export interface DeckRestore {
  phase: DeckRestorePhase;
  vid: string | null;
  title: string;
  kind?: LoadFailKind;
  detail?: string;
  /** Visible milliseconds spent loading (time with the page hidden does not count toward a stall). */
  loadingMs: number;
  attempt: number;
  stems: StemRestore;
  stemDetail?: string;
  dismissed: boolean;
}

export interface RestoreState {
  decks: Record<DeckKey, DeckRestore>;
}

/** A load that has shown no result for this long while the page was visible is called stalled. */
export const RESTORE_STALL_MS = 45_000;

const idleDeck = (): DeckRestore => ({ phase: "idle", vid: null, title: "", loadingMs: 0, attempt: 0, stems: "n/a", dismissed: false });

export const initialRestore = (): RestoreState => ({ decks: { A: idleDeck(), B: idleDeck() } });

export type RestoreAction =
  | { type: "start"; deck: DeckKey; vid: string; title: string; wantStems: boolean }
  | { type: "landed"; deck: DeckKey }
  | { type: "failed"; deck: DeckKey; kind: LoadFailKind; detail?: string }
  | { type: "superseded"; deck: DeckKey }
  | { type: "stems"; deck: DeckKey; ok: boolean; detail?: string }
  | { type: "stemsRetry"; deck: DeckKey }
  | { type: "tick"; dtMs: number; visible: boolean }
  | { type: "dismiss"; deck: DeckKey };

export function restoreReducer(s: RestoreState, a: RestoreAction): RestoreState {
  const put = (deck: DeckKey, d: Partial<DeckRestore>): RestoreState => ({ decks: { ...s.decks, [deck]: { ...s.decks[deck], ...d } } });
  switch (a.type) {
    case "start": {
      const prev = s.decks[a.deck];
      return put(a.deck, {
        phase: "loading",
        vid: a.vid,
        title: a.title,
        kind: undefined,
        detail: undefined,
        loadingMs: 0,
        attempt: prev.vid === a.vid ? prev.attempt + 1 : 1,
        stems: a.wantStems ? "pending" : "n/a",
        stemDetail: undefined,
        dismissed: false,
      });
    }
    case "landed": {
      const d = s.decks[a.deck];
      // A late answer from an attempt the deck has moved on from (superseded) is not a landing.
      if (d.phase !== "loading" && d.phase !== "stalled") return s;
      return put(a.deck, { phase: "landed" });
    }
    case "failed": {
      const d = s.decks[a.deck];
      if (d.phase !== "loading" && d.phase !== "stalled") return s;
      return put(a.deck, { phase: "failed", kind: a.kind, detail: a.detail, dismissed: false });
    }
    case "superseded": {
      const d = s.decks[a.deck];
      if (d.phase === "idle" || d.phase === "superseded") return s;
      return put(a.deck, { phase: "superseded", stems: "n/a" });
    }
    case "stems": {
      const d = s.decks[a.deck];
      if (d.stems === "n/a" || d.phase !== "landed") return s;
      return put(a.deck, { stems: a.ok ? "ok" : "missing", stemDetail: a.ok ? undefined : a.detail, dismissed: false });
    }
    case "stemsRetry": {
      // A retry of missing stems, or stems that were judged back and then LOST (applied before the
      // playback node existed; the deck re-derives them) — either way the verdict is open again.
      const d = s.decks[a.deck];
      if (d.stems !== "missing" && d.stems !== "ok") return s;
      return put(a.deck, { stems: "pending", stemDetail: undefined });
    }
    case "tick": {
      if (!a.visible) return s;
      let next = s;
      for (const id of ["A", "B"] as DeckKey[]) {
        const d = next.decks[id];
        if (d.phase !== "loading") continue;
        const loadingMs = d.loadingMs + a.dtMs;
        next = { decks: { ...next.decks, [id]: { ...d, loadingMs, phase: loadingMs >= RESTORE_STALL_MS ? "stalled" : "loading" } } };
      }
      return next;
    }
    case "dismiss":
      return put(a.deck, { dismissed: true });
  }
}

/** Offline failures retry by themselves when the connection comes back. */
export function autoRetryDecks(s: RestoreState): DeckKey[] {
  return (["A", "B"] as DeckKey[]).filter((id) => s.decks[id].phase === "failed" && s.decks[id].kind === "offline");
}

export interface AudioHealth {
  /** AudioContext.state */
  ctxState: string;
  /** Both decks' playback nodes attached. */
  playbackReady: boolean;
  /** A deck is in the playing state (so silence right now is a bug the user can hear). */
  anyPlaying: boolean;
  /** A deck holds a track. */
  anyLoaded: boolean;
}

export type NoticeAction = { kind: "retry-load"; deck: DeckKey } | { kind: "retry-stems"; deck: DeckKey } | { kind: "unlock" };

export interface RestoreNotice {
  key: string;
  title: string;
  body: string;
  action: NoticeAction;
  actionLabel: string;
  /** Deck notices can be dismissed; the audio notice goes away when audio works. */
  dismiss?: DeckKey;
}

const FAIL_TEXT: Record<LoadFailKind, string> = {
  offline: "You're offline and this track isn't saved on this device. It will retry when you're back online.",
  decode: "The saved audio couldn't be decoded.",
  "no-source": "Couldn't find a playable source for this track.",
  unplayable: "This track isn't playable right now.",
  fetch: "The download failed.",
};

/** Everything the restore notice should say right now, most urgent first. */
export function restoreNotices(s: RestoreState, audio: AudioHealth): RestoreNotice[] {
  const out: RestoreNotice[] = [];
  // Audio first: with the context held, every deck below is silent whatever its state.
  if (audio.ctxState !== "running" && audio.ctxState !== "closed" && (audio.anyPlaying || audio.anyLoaded)) {
    const interrupted = audio.ctxState === "interrupted";
    if (audio.anyPlaying || interrupted) {
      out.push({
        key: "audio",
        title: interrupted ? "Audio was interrupted" : "Tap to start audio",
        body: interrupted
          ? "Another app, a call or Siri took the sound. Your decks are still here."
          : "The browser holds sound until you touch the page. Your decks are restored and playing.",
        action: { kind: "unlock" },
        actionLabel: interrupted ? "Resume audio" : "Start audio",
      });
    }
  } else if (audio.ctxState === "running" && !audio.playbackReady && audio.anyLoaded) {
    out.push({
      key: "engine",
      title: "Playback engine didn't start",
      body: "The decks are loaded but their audio engine isn't attached, so they'd play silently.",
      action: { kind: "unlock" },
      actionLabel: "Retry",
    });
  }
  for (const id of ["A", "B"] as DeckKey[]) {
    const d = s.decks[id];
    if (d.dismissed) continue;
    const name = d.title || d.vid || "the track";
    if (d.phase === "failed") {
      const why = FAIL_TEXT[d.kind ?? "fetch"];
      out.push({
        key: `load-${id}`,
        title: `Deck ${id} didn't come back`,
        body: `${name}: ${why}${d.detail && d.kind !== "offline" ? ` (${d.detail})` : ""}`,
        action: { kind: "retry-load", deck: id },
        actionLabel: "Retry",
        dismiss: id,
      });
    } else if (d.phase === "stalled") {
      out.push({
        key: `load-${id}`,
        title: `Deck ${id} is taking a long time`,
        body: `${name} has been loading for over ${Math.round(RESTORE_STALL_MS / 1000)} s.`,
        action: { kind: "retry-load", deck: id },
        actionLabel: "Retry",
        dismiss: id,
      });
    } else if (d.phase === "landed" && d.stems === "missing") {
      out.push({
        key: `stems-${id}`,
        title: `Deck ${id}'s stems didn't come back`,
        body: `${name} is playing the plain mix.${d.stemDetail ? ` ${d.stemDetail}` : ""}`,
        action: { kind: "retry-stems", deck: id },
        actionLabel: "Retry stems",
        dismiss: id,
      });
    }
  }
  return out;
}
