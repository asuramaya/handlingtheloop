import { describe, expect, it } from "vitest";
import {
  autoRetryDecks,
  classifyLoadError,
  initialRestore,
  RESTORE_STALL_MS,
  restoreNotices,
  restoreReducer,
  type AudioHealth,
  type RestoreAction,
  type RestoreState,
} from "./restoreState";

// The boot restore's state machine (operator, 2026-11-18: a refresh with cached stems on an iPhone
// "still catching edge cases where it fails to resume or silently fails"). The rule under test: every
// deck the restore touches ends in a state that is either fine or SAYS what went wrong with an action
// that can fix it — never a deck that merely looks restored.

const run = (...as: RestoreAction[]): RestoreState => as.reduce(restoreReducer, initialRestore());
const quiet: AudioHealth = { ctxState: "running", playbackReady: true, anyPlaying: true, anyLoaded: true };
const start = (deck: "A" | "B", wantStems = false): RestoreAction => ({ type: "start", deck, vid: `v${deck}`, title: `Track ${deck}`, wantStems });

describe("classifyLoadError", () => {
  it("reads the browser's network failures as offline, whatever navigator.onLine claims", () => {
    expect(classifyLoadError(new TypeError("Failed to fetch"), true)).toBe("offline"); // Chrome
    expect(classifyLoadError(new TypeError("Load failed"), true)).toBe("offline"); // Safari
    expect(classifyLoadError(new TypeError("NetworkError when attempting to fetch resource."), true)).toBe("offline"); // Firefox
    expect(classifyLoadError(new Error("anything"), false)).toBe("offline");
  });
  it("tells a decode failure, a missing source and a 4xx apart", () => {
    expect(classifyLoadError(Object.assign(new Error("Unable to decode audio data"), { name: "EncodingError" }), true)).toBe("decode");
    expect(classifyLoadError(new Error("Couldn't find a playable source for this track."), true)).toBe("no-source");
    expect(classifyLoadError(new Error("audio 403"), true)).toBe("unplayable");
    expect(classifyLoadError(new Error("audio 503"), true)).toBe("fetch");
  });
});

describe("restoreReducer", () => {
  it("a deck that lands with no stems expected is done, and says nothing", () => {
    const s = run(start("A"), { type: "landed", deck: "A" });
    expect(s.decks.A.phase).toBe("landed");
    expect(restoreNotices(s, quiet)).toEqual([]);
  });

  it("a failed load becomes a notice with a Retry, and a retry starts attempt 2", () => {
    let s = run(start("A"), { type: "failed", deck: "A", kind: "decode", detail: "EncodingError" });
    const n = restoreNotices(s, quiet);
    expect(n).toHaveLength(1);
    expect(n[0].action).toEqual({ kind: "retry-load", deck: "A" });
    expect(n[0].body).toContain("couldn't be decoded");
    s = restoreReducer(s, start("A"));
    expect(s.decks.A).toMatchObject({ phase: "loading", attempt: 2 });
    expect(restoreNotices(s, quiet)).toEqual([]); // the retry is running — nothing to act on yet
  });

  it("superseded (a session or a pick took the deck) is not a failure and shows nothing", () => {
    const s = run(start("A", true), { type: "superseded", deck: "A" });
    expect(s.decks.A.phase).toBe("superseded");
    expect(restoreNotices(s, quiet)).toEqual([]);
    // …and a late answer from the abandoned load cannot resurrect it
    expect(restoreReducer(s, { type: "failed", deck: "A", kind: "fetch" }).decks.A.phase).toBe("superseded");
    expect(restoreReducer(s, { type: "landed", deck: "A" }).decks.A.phase).toBe("superseded");
  });

  it("a superseded failure takes its notice with it (the user loaded something else)", () => {
    const s = run(start("B"), { type: "failed", deck: "B", kind: "fetch" }, { type: "superseded", deck: "B" });
    expect(restoreNotices(s, quiet)).toEqual([]);
  });

  it("stems expected and not back after the last derive → a stems notice with its own retry", () => {
    let s = run(start("A", true), { type: "landed", deck: "A" });
    expect(s.decks.A.stems).toBe("pending");
    s = restoreReducer(s, { type: "stems", deck: "A", ok: false, detail: "Offline, and this track's stems aren't saved on this device — playing the mix." });
    const n = restoreNotices(s, quiet);
    expect(n.map((x) => x.key)).toEqual(["stems-A"]);
    expect(n[0].action).toEqual({ kind: "retry-stems", deck: "A" });
    expect(n[0].body).toContain("plain mix");
    expect(n[0].body).toContain("Offline");
    s = restoreReducer(s, { type: "stemsRetry", deck: "A" });
    expect(s.decks.A.stems).toBe("pending");
    s = restoreReducer(s, { type: "stems", deck: "A", ok: true });
    expect(s.decks.A.stems).toBe("ok");
    expect(restoreNotices(s, quiet)).toEqual([]);
  });

  it("a stems verdict before the deck landed is ignored (it belongs to no restore)", () => {
    const s = run(start("A", true), { type: "stems", deck: "A", ok: false });
    expect(s.decks.A.stems).toBe("pending");
  });

  it("stalls only on VISIBLE time — a backgrounded tab is not a stuck load", () => {
    let s = run(start("A"));
    for (let t = 0; t < RESTORE_STALL_MS * 2; t += 1000) s = restoreReducer(s, { type: "tick", dtMs: 1000, visible: false });
    expect(s.decks.A.phase).toBe("loading");
    for (let t = 0; t < RESTORE_STALL_MS; t += 1000) s = restoreReducer(s, { type: "tick", dtMs: 1000, visible: true });
    expect(s.decks.A.phase).toBe("stalled");
    expect(restoreNotices(s, quiet)[0]).toMatchObject({ key: "load-A", action: { kind: "retry-load", deck: "A" } });
    // a stalled load that finally lands is a landing
    expect(restoreReducer(s, { type: "landed", deck: "A" }).decks.A.phase).toBe("landed");
  });

  it("decks are independent: A failing does not touch B", () => {
    const s = run(start("A"), start("B"), { type: "failed", deck: "A", kind: "offline" }, { type: "landed", deck: "B" });
    expect(s.decks.B.phase).toBe("landed");
    expect(restoreNotices(s, quiet).map((n) => n.key)).toEqual(["load-A"]);
  });

  it("only offline failures retry by themselves when the connection returns", () => {
    const s = run(start("A"), start("B"), { type: "failed", deck: "A", kind: "offline" }, { type: "failed", deck: "B", kind: "decode" });
    expect(autoRetryDecks(s)).toEqual(["A"]);
  });

  it("dismiss hides a deck notice until something new happens to that deck", () => {
    let s = run(start("A"), { type: "failed", deck: "A", kind: "fetch" }, { type: "dismiss", deck: "A" });
    expect(restoreNotices(s, quiet)).toEqual([]);
    s = restoreReducer(restoreReducer(s, start("A")), { type: "failed", deck: "A", kind: "fetch" });
    expect(restoreNotices(s, quiet)).toHaveLength(1);
  });
});

describe("restoreNotices — the audio path", () => {
  const s = run(start("A"), { type: "landed", deck: "A" });
  it("a deck restored PLAYING into a context nobody has tapped yet asks for the tap", () => {
    const n = restoreNotices(s, { ctxState: "suspended", playbackReady: false, anyPlaying: true, anyLoaded: true });
    expect(n[0]).toMatchObject({ key: "audio", action: { kind: "unlock" }, actionLabel: "Start audio" });
  });
  it("a paused restored deck in a suspended context is not nagged (nothing is silent that should sound)", () => {
    expect(restoreNotices(s, { ctxState: "suspended", playbackReady: false, anyPlaying: false, anyLoaded: true })).toEqual([]);
  });
  it("iOS 'interrupted' always says so, playing or not", () => {
    const n = restoreNotices(s, { ctxState: "interrupted", playbackReady: true, anyPlaying: false, anyLoaded: true });
    expect(n[0]).toMatchObject({ key: "audio", title: "Audio was interrupted", actionLabel: "Resume audio" });
  });
  it("a running context with no playback node is the silent-deck case, and offers a retry", () => {
    const n = restoreNotices(s, { ctxState: "running", playbackReady: false, anyPlaying: true, anyLoaded: true });
    expect(n[0]).toMatchObject({ key: "engine", action: { kind: "unlock" } });
  });
  it("the audio notice comes first, ahead of deck notices", () => {
    const f = run(start("A"), { type: "failed", deck: "A", kind: "fetch" }, start("B"), { type: "landed", deck: "B" });
    const n = restoreNotices(f, { ctxState: "suspended", playbackReady: true, anyPlaying: true, anyLoaded: true });
    expect(n.map((x) => x.key)).toEqual(["audio", "load-A"]);
  });
});
