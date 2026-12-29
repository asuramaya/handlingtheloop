import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AudioEngine, DeckId, SampleMode, StemName } from "@htl";
import { STEM_NAMES } from "@htl";
import type { Intent } from "@htl/room";
import { presserGone, presserOf } from "@htl/room/pressers";
import {
  decodeAudio,
  SAMPLER_GLOBAL_COUNT,
  SAMPLER_REGION_COUNT,
  samplerRouteOf,
  PRESSER_ME,
} from "@htl/audio";
import {
  MAX_SAMPLE_BYTES,
  MAX_SAMPLE_MS,
  deleteSample,
  listSamples,
  clipAudioUrl,
  sampleAudioUrl,
  uploadClip,
  adoptClip,
  fetchClip,
  type SampleDto,
} from "@htl/media";
import type { Me } from "@htl/account";
import type { Division } from "@htl/clock/noteRepeat";
import { chopPlan, deckGrab, fitTempo, type ShelfItem, shelfItem, stemsPhrase } from "../htl/studio/shelf";
import { detectOnsets } from "../htl/studio/warp";
import { DAW_LAYER } from "@htl/studio/daw";
import { putAudio } from "@htl/persistence";
import { clipIdOf, clipVid, isClip, isLocalClip, normalizeSource, type SourceRef } from "@htl/studio/source";
import { planGlobalMove } from "@htl/studio/globalMove";
import type { SampleState } from "./SampleEditor";
import { type BoardPad, KIT_NOTE0, type KitPad, kitRouteShown, padLayers, padKeeps } from "@htl/studio/arrangement";
import { deckKitPad, useKitBank } from "@htl/state/kitBank";
import type { GlobalPadSnapshot, PadsSnapshot, RegionPadSnapshot } from "@htl/state/session";

// The sampler's state engine. The 24 pads split into one GLOBAL bank + two per-deck
// REGION banks, addressed by a flat index:
//   0-7   → GLOBAL (master route): uploaded/captured clips, account-stored (the strip).
//   8-15  → deck A region (A channel): "play X→Y" of deck A's track (a deck pad-mode).
//   16-23 → deck B region (B channel): deck B's track.
// Region pads are positions only (per-track, local); global pads are files (R2/D1).

// The layout itself lives in @htl/audio (Sampler.ts) — see the note there. These aliases keep
// every existing caller (and this file's own arithmetic) reading the way it always did.
export const GLOBAL_COUNT = SAMPLER_GLOBAL_COUNT;
export const DECK_REGION_COUNT = SAMPLER_REGION_COUNT;
// A deck's 8 pads are all GRAB slots: capture a region/loop of the loaded track and trigger it
// through the deck channel (the LOCAL sampler). The GLOBAL sampler (8 uploaded one-shots) is a
// separate bank, shown as SMP's shift peer. (Stems are a MIX, not triggers — they live in the
// stem mixer, never here.)
export const PAD_COUNT = GLOBAL_COUNT + DECK_REGION_COUNT * 2; // 24
export const GLOBAL_PADS = Array.from({ length: GLOBAL_COUNT }, (_, i) => `g${i}`);
const REGION_KEY = "htl:samplerRegions"; // { [videoId]: (RegionDesc|null)[8] }
const GLOBAL_META_KEY = "htl:samplerGlobalMeta"; // { g0:{mode,gain}, ... } (server holds the file+name)

export const routeOf = samplerRouteOf;
const regionDeck = (i: number): DeckId => (i < GLOBAL_COUNT + DECK_REGION_COUNT ? "A" : "B");
const regionSlot = (i: number): number =>
  i < GLOBAL_COUNT + DECK_REGION_COUNT ? i - GLOBAL_COUNT : i - GLOBAL_COUNT - DECK_REGION_COUNT; // 0..7
const globalSlot = (i: number): number => i; // 0..GLOBAL_COUNT-1
/** First pad index of a deck's 8-pad region bank (so the deck's SAMPLER pad-mode slices it). */
export const deckPadBase = (deckId: DeckId): number =>
  deckId === "A" ? GLOBAL_COUNT : GLOBAL_COUNT + DECK_REGION_COUNT; // 8 | 16
/** The deck pad a KIT pad plays on, whatever bank is on show: its deck (pads 1–8 A, 9–16 B) and slot. */
export const deckPadOfKit = (k: number): number => deckPadBase(k % 16 < 8 ? "A" : "B") + (k % 8);

interface RegionDesc {
  start: number;
  end: number;
  name: string;
  mode: SampleMode;
  gain: number;
  pitch?: number; // semitones (varispeed repitch on trigger); undefined/0 = original pitch
  stems?: StemName[]; // chop just this SUBSET of stems (derived from what's audible at grab); undefined/all = full mix
  stem?: StemName; // legacy single-stem field — read for back-compat, never written (see regionStems)
}

// Normalise a region's stem selection: prefer the subset, fall back to the legacy single field.
// undefined = full mix (also when the "subset" is actually all four — the mix is cheaper).
const regionStems = (r: { stems?: StemName[]; stem?: StemName } | null | undefined): StemName[] | undefined => {
  const s = r?.stems ?? (r?.stem ? [r.stem] : undefined);
  return s && s.length && s.length < STEM_NAMES.length ? s : undefined;
};
type RegionStore = Record<string, (RegionDesc | null)[]>;
interface GlobalPad {
  sampleId?: string; // server id (absent until uploaded)
  name: string;
  mode: SampleMode;
  gain: number;
  pitch: number; // semitones (varispeed repitch)
  uploading?: boolean;
  ready: boolean; // decoded buffer present (triggerable)
}
type GlobalMeta = Record<string, { mode: SampleMode; gain: number; pitch?: number }>;
// Varispeed playback-rate factor for a semitone pitch offset (one source → any note).
const NOOP = (): void => {};
const pitchRate = (semitones: number | undefined) => 2 ** ((semitones ?? 0) / 12);

export interface SamplerPad {
  index: number;
  route: "A" | "master" | "B";
  kind: "empty" | "region" | "file";
  name: string;
  mode: SampleMode;
  gain: number;
  pitch: number; // semitones (varispeed repitch)
  start?: number;
  end?: number;
  playing: boolean;
  uploading?: boolean;
  ready: boolean; // can be triggered right now
  hasTrack?: boolean; // region pads: a track is loaded on that deck (so capture is possible)
  stems?: StemName[]; // region pads: the stem subset chopped (undefined = full mix)
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function saveJson(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* ignore */
  }
}

const emptyRegionArr = (): (RegionDesc | null)[] => Array(DECK_REGION_COUNT).fill(null);
const emptyGlobals = (meta: GlobalMeta): GlobalPad[] =>
  GLOBAL_PADS.map((g) => ({ name: "", mode: meta[g]?.mode ?? "oneshot", gain: meta[g]?.gain ?? 1, pitch: meta[g]?.pitch ?? 0, ready: false }));

/** Your own pads while you are on someone else's board (App owns where they are set aside). */
export interface OwnPads {
  kit: () => Record<number, BoardPad>;
  write: (i: number, pad: BoardPad | null) => void;
}

type SampleIntent = Extract<Intent, { kind: "sample" }>;

/** The pad board as the session snapshot carries it: the region pads of the tracks on the decks (by
 *  videoId) and the global pads that have a stored clip. Pure, so the round trip is testable. */
export function padsSnapshotOf(
  rs: Record<string, (RegionDesc | null)[]>,
  gs: readonly { sampleId?: string; name: string; mode: SampleMode; gain: number; pitch?: number }[],
  ld: { A: string | null; B: string | null },
): PadsSnapshot {
  const deckPads = (vid: string | null) => {
    if (!vid) return undefined;
    const arr = rs[vid];
    if (!arr || arr.every((r) => r == null)) return undefined;
    return {
      vid,
      pads: arr.map((r) => {
        if (!r) return null;
        const stems = regionStems(r);
        return { start: r.start, end: r.end, name: r.name, mode: r.mode, gain: r.gain, ...(r.pitch ? { pitch: r.pitch } : {}), ...(stems ? { stems } : {}) };
      }),
    };
  };
  const A = deckPads(ld.A);
  const B = deckPads(ld.B);
  return {
    regions: { ...(A ? { A } : {}), ...(B ? { B } : {}) },
    globals: gs.map((g) => (g.sampleId ? { sampleId: g.sampleId, name: g.name, mode: g.mode, gain: g.gain, pitch: g.pitch ?? 0 } : null)),
  };
}

/** A snapshot's region pads back into the per-track store's shape (always DECK_REGION_COUNT slots). */
export function regionArrFromSnapshot(pads: readonly (RegionPadSnapshot | null | undefined)[]): (RegionDesc | null)[] {
  return emptyRegionArr().map((_, s) => {
    const x = pads[s];
    return x ? { start: x.start, end: x.end, name: x.name, mode: x.mode, gain: x.gain, ...(x.pitch ? { pitch: x.pitch } : {}), ...(x.stems ? { stems: [...x.stems] } : {}) } : null;
  });
}

export function useSampler(
  engine: AudioEngine,
  loaded: { A: string | null; B: string | null },
  me: Me | null,
  emit?: (intent: SampleIntent) => void, // session: broadcast a local pad fire to the room (no-op solo)
  ownRef?: { readonly current: OwnPads | null },
) {
  const [regions, setRegions] = useState<RegionStore>(() => loadJson<RegionStore>(REGION_KEY, {}));
  const globalMeta = useRef<GlobalMeta>(loadJson<GlobalMeta>(GLOBAL_META_KEY, {}));
  const [globals, setGlobals] = useState<GlobalPad[]>(() => emptyGlobals(globalMeta.current));
  const fileBuffers = useRef<(AudioBuffer | null)[]>(Array(GLOBAL_COUNT).fill(null)); // decoded global clips
  const remoteGlobalBuf = useRef<Map<string, AudioBuffer>>(new Map()); // guest-side cache of host global clips (by sampleId)
  // Region slices pulled back out of the worklet when a deck's raw buffers are freed (mobile + stems).
  // Keyed by vid:start:end:stem so it survives re-slices; shared by local trigger + remote play.
  const regionBufCache = useRef<Map<string, AudioBuffer>>(new Map());
  const [error, setError] = useState<string | null>(null);
  // ★ THE DECKS' SMP PADS ARE THE KIT (operator ruling 929a81ea: kits REPLACE the 24 pads). Deck A's 8
  // pads are pads 1–8 of the bank on show, deck B's 9–16 (kitBank.ts). The kit is song data, so a
  // grab, a clear, a pitch is an edit the room gets; a press carries only which kit pad.
  const bank = useKitBank();
  const [kitVer, bumpKit] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    engine.studioListeners.add(bumpKit);
    // ★ READ ONCE ON SUBSCRIBE (operator, 2026-12-11: "samples looked empty until i tried to add one then
    // they all appeared"). App restores the saved song in an effect that runs BEFORE this one (it is
    // declared earlier), so the restore's change went out while nobody here was listening, and the pads
    // showed the empty kit of the first render until the next edit.
    bumpKit();
    return () => void engine.studioListeners.delete(bumpKit);
  }, [engine]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const kit = useMemo(() => engine.studio.kit, [engine, kitVer]);
  /** The kit pad deck pad `i` (8–23) plays now. */
  const kitIdx = useCallback((i: number) => deckKitPad(regionDeck(i), regionSlot(i), bank), [bank]);
  /** Sound kit pad `k` for presser `who`, on its deck pad's voice, through its deck's channel, at its
   *  deck's tempo. By KIT pad, never by slot: each board shows the bank it likes. */
  const playKit = useCallback(
    (k: number, when?: number, who = PRESSER_ME) => {
      const i = deckPadOfKit(k);
      const id = regionDeck(i);
      const d = engine.deck(id);
      const bpm = d.beatgrid?.bpm ? d.beatgrid.bpm * d.rate : undefined;
      // WHERE it sounds is the pad's (engine kitRoute: its chosen chain, else the master for a PRINTED
      // sound and this deck's channel for a raw one). This deck is the "own deck" it falls back to.
      return engine.playKitPad(k, when ?? 0, { voice: i, route: id, bpm, who });
    },
    [engine],
  );
  /** Write deck pad `i`'s kit pad (null empties it). */
  const writeKit = useCallback((i: number, f: (p: BoardPad) => BoardPad | null) => {
    const k = kitIdx(i);
    const cur = engine.studio.kit[k];
    if (cur) engine.studio.loadPad(k, f(cur));
  }, [engine, kitIdx]);
  // In a session: the ANCHOR's global pads, mirrored over our own (see applyPadsSnapshot). null = ours.
  const [mirror, setMirror] = useState<(GlobalPadSnapshot | null)[] | null>(null);
  const [playTick, bumpPlaying] = useReducer((n: number) => n + 1, 0); // re-render when voices start/stop
  // When applyRemote re-runs a mutator to apply an inbound config change, suppress its emit so
  // it can't echo back into the session (the local board fired directly; the wire carried it once).
  const muteEmit = useRef(false);
  const applyRemoteRef = useRef<(intent: SampleIntent) => void>(() => {}); // set once applyRemote exists
  const doEmit = (intent: SampleIntent) => {
    if (!muteEmit.current) emit?.(intent);
  };

  // Light a pad while its voice sounds.
  useEffect(() => {
    engine.sampler.onChange = () => bumpPlaying();
    return () => {
      engine.sampler.onChange = null;
    };
  }, [engine]);

  // A deck loading a new track invalidates its region pads (they're slices of the OLD track, keyed
  // by the old videoId). Stop that deck's region voices so a held loop/gate doesn't keep looping the
  // previous track's slice over the new one. Global pads (master-routed, account-stored) are untouched.
  useEffect(() => {
    for (let i = deckPadBase("A"); i < deckPadBase("A") + DECK_REGION_COUNT; i++) engine.sampler.stopPad(i);
  }, [engine, loaded.A]);
  useEffect(() => {
    for (let i = deckPadBase("B"); i < deckPadBase("B") + DECK_REGION_COUNT; i++) engine.sampler.stopPad(i);
  }, [engine, loaded.B]);
  // A pad emptied while it sounds stops, on every board (the clear crosses as a song edit).
  useEffect(() => {
    for (const k of engine.sampler.soundingKit()) if (!kit[k]) engine.sampler.stopKit(k);
  }, [engine, kit]);
  // Extracted region slices are keyed by videoId, but a new track on either deck retires the old
  // ones — drop the whole cache (a handful of short buffers; re-extracted lazily on next play).
  useEffect(() => {
    regionBufCache.current.clear();
  }, [loaded.A, loaded.B]);

  // THE OLD PER-TRACK PADS MOVE INTO THE KIT, once: a track's grabbed pads (from before the kit) land
  // on bank A — deck A's on pads 1–8, deck B's on 9–16 — wherever those kit pads are still empty, the
  // first time that track is on a deck (its tempo is needed). Then the old store forgets that track.
  useEffect(() => {
    let changed = false;
    const next: RegionStore = { ...regions };
    for (const id of ["A", "B"] as const) {
      const vid = id === "A" ? loaded.A : loaded.B;
      const arr = vid ? regions[vid] : null;
      const bpm = engine.deck(id).beatgrid?.bpm;
      if (!vid || !arr || !bpm) continue;
      engine.studio.batch(() =>
        arr.forEach((r, slot) => {
          const k = deckKitPad(id, slot, 0);
          if (r && !engine.studio.kit[k]) engine.studio.loadPad(k, { source: normalizeSource({ videoId: vid, start: r.start, end: r.end, stems: regionStems(r) }), srcBpm: bpm, name: r.name, gain: r.gain, pitch: r.pitch, mode: r.mode === "oneshot" ? undefined : r.mode });
        }),
      );
      delete next[vid];
      changed = true;
    }
    if (changed) {
      setRegions(next);
      saveJson(REGION_KEY, next);
    }
  }, [engine, regions, loaded.A, loaded.B, kitVer]);
  const persistGlobalMeta = useCallback(() => saveJson(GLOBAL_META_KEY, globalMeta.current), []);

  // Restore the account's global samples on sign-in: list → fetch bytes → decode → assign.
  useEffect(() => {
    if (!me?.user) {
      // signed out: drop the global clips (keep local mode/gain prefs)
      fileBuffers.current = Array(GLOBAL_COUNT).fill(null);
      setGlobals(emptyGlobals(globalMeta.current));
      engine.sampler.stopAll();
      return;
    }
    let cancelled = false;
    void (async () => {
      let dtos: SampleDto[] = [];
      try {
        dtos = await listSamples();
      } catch {
        return;
      }
      for (const s of dtos) {
        const gi = GLOBAL_PADS.indexOf(s.pad);
        if (gi < 0) continue;
        try {
          const res = await fetch(sampleAudioUrl(s.id), { credentials: "same-origin" });
          if (!res.ok) continue;
          const buf = await decodeAudio(engine.ctx, await res.arrayBuffer());
          if (cancelled) return;
          fileBuffers.current[gi] = buf;
          setGlobals((prev) => {
            const next = [...prev];
            next[gi] = { ...next[gi], sampleId: s.id, name: s.name, ready: true, uploading: false };
            return next;
          });
        } catch {
          /* skip a clip that won't decode */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.user?.id, engine]);

  // The 28 pads, derived from regions (per loaded track) + globals + live playing state.
  const pads = useMemo<SamplerPad[]>(() => {
    const out: SamplerPad[] = [];
    for (let i = 0; i < PAD_COUNT; i++) {
      const route = routeOf(i);
      const playing = engine.sampler.isPlaying(i);
      if (route === "master" && mirror) {
        const m = mirror[globalSlot(i)] ?? null;
        out.push({ index: i, route, kind: m ? "file" : "empty", name: m?.name ?? "", mode: m?.mode ?? "oneshot", gain: m?.gain ?? 1, pitch: m?.pitch ?? 0, playing, ready: !!m?.sampleId });
      } else if (route === "master") {
        const g = globals[globalSlot(i)];
        const has = !!(g.sampleId || g.uploading || g.ready);
        out.push({
          index: i,
          route,
          kind: has ? "file" : "empty",
          name: g.name,
          mode: g.mode,
          gain: g.gain,
          pitch: g.pitch ?? 0,
          playing,
          uploading: g.uploading,
          ready: g.ready,
        });
      } else {
        // The KIT pad this deck pad plays (any track's sound, not only this deck's).
        const vid = regionDeck(i) === "A" ? loaded.A : loaded.B;
        const k = deckKitPad(regionDeck(i), regionSlot(i), bank);
        const p = kit[k];
        out.push({
          index: i,
          route,
          kind: p ? "region" : "empty",
          name: p?.name ?? "",
          mode: p?.mode ?? "oneshot",
          gain: p?.gain ?? 1,
          pitch: p?.pitch ?? 0,
          start: p?.source.start,
          end: p?.source.end,
          playing: engine.sampler.kitPlaying(k), // whoever pressed it, and only this pad of this bank
          ready: !!p && engine.kitPadReady(k),
          hasTrack: !!vid,
          stems: p?.source.stems as StemName[] | undefined,
        });
      }
    }
    return out;
    // playTick forces this to recompute when a voice starts/stops (isPlaying is read fresh).
  }, [kit, bank, globals, mirror, loaded.A, loaded.B, engine, playTick]);

  // ---- actions ----

  // Play a deck-region slice. Fast path: slice the deck's LIVE AudioBuffer (or a resident stem) in
  // place — zero-copy. On mobile the raw buffers are freed once stems pack into the worklet, so
  // instead pull the slice back out of the worklet (cached per region), which is what makes local
  // sampling work with stems on. `id` is the region's deck (also its route). Bails only when there's
  // no local PCM at all (a pure remote-display deck mirroring a host).
  const playRegion = useCallback(
    (pad: number, id: DeckId, r: { start: number; end: number; mode: SampleMode; gain: number; stems?: StemName[]; stem?: StemName }, rate: number, when?: number): (() => void) => {
      const d = engine.deck(id);
      const vid = id === "A" ? loaded.A : loaded.B;
      // `when` = ctx time to start at (a note-repeat hit); absent = now, exactly as before.
      const opts = { route: id, mode: r.mode, gain: r.gain, rate, ...(when !== undefined ? { when } : {}) };
      const stems = regionStems(r); // the chopped subset, or undefined = full mix
      if (!vid) return NOOP;
      // ★ ASK THE DECK FOR THE PCM; DO NOT REACH THROUGH ITS MEMORY POLICY. This used to read
      // `d.buffer` and fall back to `d.extractRegion` behind an `ownStems` guard — but ownStems
      // answers "was this track separated", not "can I get PCM", and it only LOOKED right because
      // releaseMixBuffer() has one call site. Free the mix buffer for any other reason and every
      // pad would go silent, with nothing to catch it. regionPcm answers the actual question and
      // owns the resident-vs-worklet choice, which is the deck's business, not the sampler's.
      const key = `${vid}:${r.start.toFixed(3)}:${r.end.toFixed(3)}:${stems?.join("+") ?? "mix"}`;
      const cached = regionBufCache.current.get(key);
      if (cached) return engine.sampler.play(pad, { buffer: cached, offset: 0, duration: cached.duration, ...opts });
      // Async path: the PCM arrives later. A canceller must still work before it does (a released
      // repeat withdraws hits it queued), so it marks the request dead and stops the voice if started.
      let dead = false;
      let stopVoice: (() => void) | null = null;
      void d.regionPcm(r.start, r.end, stems).then((got) => {
        if (!got || dead) return;
        // Cache only a PRIVATE copy. A shared slice of a live deck buffer is already free to take,
        // and holding one would pin a buffer the memory pager is trying to release.
        if (!got.shared) regionBufCache.current.set(key, got.buffer);
        // Past `when` already? Sampler.play plays a past `when` NOW — late, never dropped.
        stopVoice = engine.sampler.play(pad, { buffer: got.buffer, offset: got.offset, duration: got.duration, ...opts });
      });
      return () => {
        dead = true;
        stopVoice?.();
      };
    },
    [engine, loaded.A, loaded.B],
  );

  const trigger = useCallback(
    (i: number) => {
      engine.resume();
      const route = routeOf(i);
      if (route === "master" && mirror) {
        // A mirrored anchor pad: play its clip by id (as a remote trigger does) and send the same
        // self-contained trigger, so every board plays the anchor's clip.
        const m = mirror[globalSlot(i)];
        if (!m?.sampleId) return;
        const intent: SampleIntent = { kind: "sample", pad: i, route, action: "trigger", sampleId: m.sampleId, name: m.name, mode: m.mode, gain: m.gain, pitch: m.pitch };
        applyRemoteRef.current(intent);
        emit?.(intent);
      } else if (route === "master") {
        const buf = fileBuffers.current[globalSlot(i)];
        const g = globals[globalSlot(i)];
        if (!buf) return;
        engine.sampler.play(i, { buffer: buf, route: "master", mode: g.mode, gain: g.gain, rate: pitchRate(g.pitch) });
        // Guests fetch the clip by id (same-account today; cross-account once session-scoped audio lands).
        emit?.({ kind: "sample", pad: i, route, action: "trigger", sampleId: g.sampleId, name: g.name, mode: g.mode, gain: g.gain, pitch: g.pitch });
      } else {
        const id = regionDeck(i);
        const k = kitIdx(i);
        if (!engine.studio.kit[k]) return;
        held.current.set(i, k); // what the release lets go of, even if the bank changes under the finger
        playKit(k); // the kit pad: its layers, on this pad's voice, through this deck, at its tempo
        engine.takes[id].strike(KIT_NOTE0 + k); // a recording take on this deck keeps the hit (quantized; it already sounded)
        // Carry WHICH kit pad — every board has the kit (song data) and sounds its own copy of it.
        emit?.({ kind: "sample", pad: i, route, action: "trigger", kit: k });
      }
    },
    [engine, globals, mirror, emit, kitIdx, playKit],
  );

  /** Kit pads this board is pressing, by deck pad. */
  const held = useRef(new Map<number, number>());
  const release = useCallback(
    (i: number) => {
      const pad = pads[i];
      if (routeOf(i) !== "master") {
        const k = held.current.get(i);
        held.current.delete(i);
        if (k === undefined || engine.studio.kit[k]?.mode !== "gate") return;
        engine.sampler.stopKit(k, PRESSER_ME);
        emit?.({ kind: "sample", pad: i, route: routeOf(i), action: "release", kit: k });
        return;
      }
      if (pad?.mode === "gate") {
        engine.sampler.release(i);
        emit?.({ kind: "sample", pad: i, route: routeOf(i), action: "release" });
      }
    },
    [engine, pads, emit],
  );

  const repeating = useRef(new Map<number, number>());
  // ── NOTE REPEAT (held pads, on their OWN deck's grid — ruling 3efa87e3) ──────────────────────────
  // The engine owns the timing (engine.pads, fed by its sync tick); this hook owns what a pad SOUNDS
  // like, so it binds the voice. Only deck-REGION pads repeat: a region belongs to a deck and that
  // deck's grid is its clock. A global pad has no deck, hence no grid — it is not offered repeat.
  // ★ LOCAL ONLY for now: repeat hits are not emitted to the room. The right wire form is hold/release
  // as control intents, with each board running its own performer off its own copy of the deck clock
  // (§6 — the document is control data), not one trigger per hit arriving a network-trip late.
  useEffect(() => {
    // A pad number here is KIT_NOTE0 + the kit pad (a take, a repeat). 8–23 is a deck pad from before that
    // (an old take or an old recorded set): the bank on show, as it always was.
    const voice = (i: number, when: number, who: number): (() => void) | void => {
      if (i < KIT_NOTE0 && routeOf(i) === "master") return;
      const k = i >= KIT_NOTE0 ? i - KIT_NOTE0 : kitIdx(i);
      if (kit[k]) return playKit(k, when > 0 ? when : undefined, who);
    };
    engine.padVoice = voice;
    return () => {
      if (engine.padVoice === voice) engine.padVoice = null;
    };
  }, [engine, kit, kitIdx, playKit]);

  /** Start note repeat on a held region pad: the pad number to send the room (KIT_NOTE0 + kit pad), or
   *  null if the pad cannot repeat (global, or empty). */
  const holdRepeat = useCallback(
    (i: number, division: Division, swing = 50): number | null => {
      if (routeOf(i) === "master") return null;
      const id = regionDeck(i);
      const k = kitIdx(i);
      if (!kit[k]) return null;
      engine.resume();
      engine.pushPadClocks(); // the deck's clock as of THIS press, not up to one sync tick old
      engine.pads.hold(KIT_NOTE0 + k, id, division, swing);
      repeating.current.set(i, KIT_NOTE0 + k);
      return KIT_NOTE0 + k;
    },
    [engine, kit, kitIdx],
  );
  /**
   * THE SAMPLE EDITOR on deck pad `i` (SampleEditor.tsx): what it shows, and an edit of it. The pad's
   * sound is a kit pad, so an edit is a song op the room gets; `gesture` makes a drag one undo.
   */
  const sampleOf = useCallback(
    (i: number): SampleState | null => {
      const p = kit[kitIdx(i)];
      if (!p) return null;
      return { name: p.name ?? "sound", source: p.source, gain: p.gain ?? 1, pitch: p.pitch ?? 0, free: !!p.free, mode: p.mode ?? "oneshot", route: kitRouteShown(p) };
    },
    [kit, kitIdx],
  );
  const editSample = useCallback(
    (i: number, v: Partial<SampleState>, gesture?: string) => {
      const k = kitIdx(i);
      const p = engine.studio.kit[k];
      if (!p) return;
      const { mode, free, name, route, ...rest } = v;
      const next: BoardPad = { ...p, ...rest };
      // A rename (operator, 2026-12-11: "i cannot rename the sample"): it was dropped here.
      if (name !== undefined) next.name = name.trim() || undefined;
      if (free !== undefined) next.free = free || undefined;
      if (mode !== undefined) next.mode = mode === "oneshot" ? undefined : mode;
      // A choice is kept as made, "own" included: a printed sound's default is the master, so "own" must stick.
      if (route !== undefined) next.route = route;
      engine.studio.loadPad(k, next, gesture);
    },
    [engine, kitIdx],
  );
  const peaksOf = useCallback((src: SourceRef) => engine.samplePeaks(src), [engine]);

  /**
   * ★ OWNED AUDIO ON ANY PAD (operator, 2026-12-11: "record mic samples and import into any given pad").
   * A recording or an imported file becomes a CLIP (studio/source.ts) on deck pad `i`'s kit pad: it plays
   * at once from memory under a `clip:local-…` id, and, signed in, is uploaded to the account's clip
   * library and the pad re-pointed at the stored id, so the room (who fetch it by id, as members) and
   * the next session have it. Signed out it stays on this device for this session, as captures did.
   * Free-running: a clip has no tempo of its own to follow. Returns false (and says why) when refused.
   */
  const assignClip = useCallback(
    async (i: number, clip: { buffer: AudioBuffer; bytes: ArrayBuffer; type: string; name: string }): Promise<boolean> => {
      const k = kitIdx(i);
      const durMs = clip.buffer.duration * 1000;
      if (!(clip.buffer.duration > 0)) return (setError("Nothing recorded."), false);
      if (durMs > MAX_SAMPLE_MS + 50) return (setError(`“${clip.name}” is ${clip.buffer.duration.toFixed(1)}s: a sample can be ${MAX_SAMPLE_MS / 1000}s at most.`), false);
      setError(null);
      const name = clip.name.slice(0, 40) || "Sample";
      const local = clipVid(`local-${crypto.randomUUID()}`);
      engine.clipBuffers.set(local, clip.buffer);
      engine.studio.loadPad(k, { ...padKeeps(engine.studio.kit[k]), source: { videoId: local, start: 0, end: clip.buffer.duration }, name });
      if (!me?.user) {
        setError("Sign in to keep it: this sample plays here for now, but isn't saved.");
        return true;
      }
      if (clip.bytes.byteLength > MAX_SAMPLE_BYTES) {
        setError(`“${name}” is ${(clip.bytes.byteLength / 1024 / 1024).toFixed(1)} MB, too big to save (it plays here for this session).`);
        return true;
      }
      try {
        const dto = await uploadClip(name, durMs, clip.bytes, clip.type || "audio/wav");
        const stored = clipVid(dto.id);
        engine.clipBuffers.set(stored, clip.buffer);
        // Re-point the pad, keeping whatever was edited meanwhile, unless something else was loaded on it.
        const now = engine.studio.kit[k];
        if (now && now.source.videoId === local) engine.studio.loadPad(k, { ...now, source: { ...now.source, videoId: stored } });
        engine.clipBuffers.delete(local);
      } catch (e) {
        setError(`Couldn't save “${name}”: ${(e as Error).message}. It plays here for this session.`);
      }
      return true;
    },
    [engine, kitIdx, me?.user],
  );

  /**
   * ★ GLBL MOVES INTO THE KIT, once per account (globalMove.ts): each GLBL clip lands on a bank H pad with
   * its name, mode, gain and pitch, then its server row becomes a library clip so it is not moved again.
   * Call AFTER the account's kit is in (App), so a pad the account already holds is never written over.
   */
  const migrateGlobals = useCallback(async (): Promise<number> => {
    if (!me?.user) return 0;
    const rows = (await listSamples().catch(() => [])).filter((r) => /^g\d+$/.test(r.pad));
    let moved = 0;
    for (const { row, kit: k } of planGlobalMove(rows, engine.studio.kit)) {
      if (k != null) {
        let dur = (row.durationMs ?? 0) / 1000;
        if (!(dur > 0)) {
          const bytes = await fetchClip(row.id);
          const buf = bytes ? await decodeAudio(engine.ctx, bytes).catch(() => null) : null;
          if (!buf) continue; // unreadable: leave it as it is
          dur = buf.duration;
        }
        const meta = globalMeta.current[row.pad];
        engine.studio.loadPad(k, {
          name: row.name || "Sample",
          source: { videoId: clipVid(row.id), start: 0, end: dur },
          ...(meta?.gain !== undefined && meta.gain !== 1 ? { gain: meta.gain } : {}),
          ...(meta?.pitch ? { pitch: meta.pitch } : {}),
          ...(meta?.mode && meta.mode !== "oneshot" ? { mode: meta.mode } : {}),
        });
        moved++;
      }
      await adoptClip(row.id);
    }
    if (moved) engine.warmStudio();
    return moved;
  }, [engine, me?.user]);

  /** A clip's whole length in seconds, once this device has it decoded (else undefined). */
  const clipLength = useCallback((vid: string) => engine.clipBuffers.get(vid)?.duration, [engine]);

  /** Import an audio FILE onto deck pad `i` (assignClip). */
  const importClip = useCallback(
    async (i: number, file: File): Promise<boolean> => {
      if (file.size > MAX_SAMPLE_BYTES) return (setError(`“${file.name}” is too big (max ${Math.round(MAX_SAMPLE_BYTES / 1024 / 1024)} MB).`), false);
      const bytes = await file.arrayBuffer();
      let buffer: AudioBuffer;
      try {
        buffer = await decodeAudio(engine.ctx, bytes.slice(0)); // decode a COPY (decodeAudioData detaches it)
      } catch {
        return (setError(`Couldn't read “${file.name}” as audio.`), false);
      }
      return assignClip(i, { buffer, bytes, type: file.type, name: file.name.replace(/\.[^.]+$/, "") });
    },
    [engine, assignClip],
  );

  /** Stop repeating pad i. The number it was repeating as (so the caller tells the room), else null. */
  const releaseRepeat = useCallback(
    (i: number): number | null => {
      const n = repeating.current.get(i);
      if (n === undefined) return null;
      repeating.current.delete(i);
      engine.pads.release(n);
      return n;
    },
    [engine],
  );

  // A take's ticks belong to the track it was played over: a deck loading another track drops its
  // take. Every board sees the same load, so this needs no message (and must not send one).
  // What each pad sounds like NOW — a recorded pad clip captures it, so the clip owns its sounds
  // (its slice of the track, the track's tempo, the pad's pitch and level).
  useEffect(() => {
    engine.padSource = (i) => {
      if (i < KIT_NOTE0 && routeOf(i) === "master") return null; // global pads are uploaded clips, not track slices (not yet recordable)
      const p = kit[i >= KIT_NOTE0 ? i - KIT_NOTE0 : kitIdx(i)];
      return p ? padLayers(p)[0] : null; // a recorded clip owns the kit pad's sound as it is NOW
    };
  }, [engine, kit, kitIdx]);
  // The SOUNDS SHELF (studio/shelf.ts): the song panel's material, read when it is dragged or clicked
  // (a deck's "bars from here" follows its playhead). Decks first, then the cut pads of each deck.
  useEffect(() => {
    if (!DAW_LAYER) return; // parked with the song panel it fed (studio/daw.ts)
    engine.shelf = () => {
      const out: ShelfItem[] = [];
      for (const id of ["A", "B"] as const) {
        const vid = id === "A" ? loaded.A : loaded.B;
        const d = engine.deck(id);
        const g = d.beatgrid;
        if (!vid || !g || !d.hasLocalPcm) continue;
        const loop = d.loop ? { start: d.loop.start, end: d.loop.end } : null;
        const title = engine.deckTitle?.(id) || `Deck ${id}`;
        const stems = regionStems({ stems: d.activeStems() as StemName[] });
        const fx = d.fxPrint(); // the deck's effects as heard now — the grab keeps them (printed at bake)
        // What the grab will hold, said on the card: "· drums only", "· no vocals" (stems are what you hear).
        const phrase = stemsPhrase(stems);
        const what = phrase ? ` · ${phrase}` : "";
        if (loop) {
          const span = deckGrab(g, d.position(), loop, d.duration, 1);
          if (span) out.push(shelfItem(`${id}:loop`, id, title, (() => {
            const beats = ((span.end - span.start) * g.bpm) / 60;
            return beats < 0.9 ? `hit${what}` : `loop · ${Math.round(beats)} beat${Math.round(beats) > 1 ? "s" : ""}${what}`;
          })(), vid, span, g.bpm, stems, fx));
        } else
          for (const bars of [1, 4]) {
            const span = deckGrab(g, d.position(), null, d.duration, bars);
            if (span) out.push(shelfItem(`${id}:bars:${bars}`, id, title, `${bars} bar${bars > 1 ? "s" : ""}${what}`, vid, span, g.bpm, stems, fx));
          }
      }
      return out;
    };
    // THE CHOP: the same grab as the deck's card, its audio (the stems that are on), cut at its hits.
    engine.chop = async (id) => {
      const vid = id === "A" ? loaded.A : loaded.B;
      const d = engine.deck(id);
      const g = d.beatgrid;
      if (!vid || !g || !d.hasLocalPcm) return null;
      const span = deckGrab(g, d.position(), d.loop ? { start: d.loop.start, end: d.loop.end } : null, d.duration, 1);
      if (!span) return null;
      const stems = regionStems({ stems: d.activeStems() as StemName[] });
      const pcm = await d.regionPcm(span.start, span.end, stems).catch(() => null);
      if (!pcm) return null;
      const sr = pcm.buffer.sampleRate;
      const from = Math.round(pcm.offset * sr);
      const x = pcm.buffer.getChannelData(0).subarray(from, from + Math.round(pcm.duration * sr));
      const dur = span.end - span.start;
      const srcBpm = fitTempo(dur, g.bpm);
      const plan = chopPlan(detectOnsets(x, sr), dur, srcBpm);
      const fx = d.fxPrint(); // each hit sounds as the deck sounds now (printed at bake)
      const kit: Record<number, KitPad> = {};
      // Each hit a pad of the CLIP's own kit, in order (8…23: its sounds, whatever the deck's pads hold).
      plan.hits.forEach((h, i) => {
        kit[8 + i] = { source: normalizeSource({ videoId: vid, start: span.start + h.start, end: span.start + h.end, stems, fx }), srcBpm, pitch: 0, gain: 1 };
      });
      const pads = Object.keys(kit).map(Number);
      const notes = plan.ticks.map((tick, i) => ({ pad: pads[i], tick, velocity: 100 }));
      const title = engine.deckTitle?.(id) || `Deck ${id}`;
      return notes.length ? { lengthTicks: plan.loopTicks, loopTicks: plan.loopTicks, notes, kit, name: `${title} chop`, srcBpm, title } : null;
    };
  }, [engine, regions, loaded.A, loaded.B]);
  useEffect(() => {
    engine.takes.A.setTrack(loaded.A);
    engine.takes.B.setTrack(loaded.B);
    // The song's bakes extract from whichever deck holds a source's track; a load may make one possible.
    engine.deckForVideo = (vid) => (loaded.A === vid ? "A" : loaded.B === vid ? "B" : null);
    engine.warmStudio();
  }, [engine, loaded.A, loaded.B]);

  // The take loopers live on the engine; the board re-renders when one changes phase (REC → OVERDUB
  // on the wrap happens on the audio clock, not on a click).
  useEffect(() => {
    const bump = () => bumpPlaying();
    engine.onTakeChange = bump;
    return () => {
      if (engine.onTakeChange === bump) engine.onTakeChange = null;
    };
  }, [engine]);

  // Region voices "ride the deck tempo" (the trigger rate = d.rate · pitchRate). But that rate was
  // captured ONCE at trigger, so a held loop/gate region drifted out of sync when the deck tempo
  // moved (fader or SYNC follow). Re-rate every live region voice on this deck when its tempo
  // changes — Deck.setTempo fires onRateChange. Re-bound when regions/loaded change so the closure
  // reads the current slice pitch. (Global/master pads aren't deck-synced — untouched.)
  useEffect(() => {
    const follow = (id: DeckId) => {
      const d = engine.deck(id);
      if (d.beatgrid?.bpm) engine.sampler.followDeck(id, d.beatgrid.bpm * d.rate); // every bank, every presser
    };
    const a = () => follow("A");
    const b = () => follow("B");
    engine.deck("A").onRateChange = a;
    engine.deck("B").onRateChange = b;
    return () => {
      if (engine.deck("A").onRateChange === a) engine.deck("A").onRateChange = undefined;
      if (engine.deck("B").onRateChange === b) engine.deck("B").onRateChange = undefined;
    };
  }, [engine]);

  // Capture a region from the deck: its active loop if set, else one bar from the playhead.
  const assignRegion = useCallback(
    (i: number) => {
      const id = regionDeck(i);
      const d = engine.deck(id);
      const vid = id === "A" ? loaded.A : loaded.B;
      // ★ ASK THE DECK, don't test its cache fields — the same fix playRegion just got, and this is
      // the WORSE of the two sites: it's the GRAB guard, so a deck whose mix buffer was freed for any
      // reason other than a stems pack wouldn't even record the region. SHIFT-grab would do nothing
      // at all, and you could not tell "this deck has no audio" from "the sampler is broken".
      if (!vid || !d.hasLocalPcm) return;
      let start: number, end: number;
      if (d.loop) {
        start = d.loop.start;
        end = d.loop.end;
      } else {
        start = d.position();
        const beat = d.beatgrid?.interval ?? 0.5;
        end = Math.min(d.duration, start + beat * 4);
      }
      if (end - start < 0.05) return;
      // Contextually derive the stem SUBSET from what's audible RIGHT NOW: solo drums → a drums pad,
      // drums+bass on → both, all four (or none) → the full mix. Fresh each grab — sample what you hear.
      const active = d.activeStems();
      const stems = active.length >= 1 && active.length < STEM_NAMES.length ? active : undefined;
      // Into the KIT pad: a reference to this slice of this track, at the track's tempo, named by
      // what it is ("drums hit", "1 beat") — song data, so the room has it the moment it is grabbed.
      const g = d.beatgrid;
      const beats = g ? ((end - start) * g.bpm) / 60 : 4;
      const kind = beats < 0.9 ? "hit" : `${Math.round(beats)} beat${Math.round(beats) > 1 ? "s" : ""}`;
      const name = stems?.length === 1 ? `${stems[0]} ${kind}` : kind;
      // …with the deck's EFFECTS as they are now, printed into it (studio/source.ts FxPrint): the pad
      // keeps the sound you grabbed, whatever the deck's knobs do next.
      engine.studio.loadPad(kitIdx(i), { ...padKeeps(engine.studio.kit[kitIdx(i)]), source: normalizeSource({ videoId: vid, start, end, stems, fx: d.fxPrint() }), srcBpm: g?.bpm, name });
      // Warm the slice now → the first tap is instant. This used to decide FOR the deck whether an
      // extract was even needed (`!stems ? d.buffer : d.stemBuffer(...)`, gated on ownStems) — which
      // is regionPcm's resident-vs-worklet choice, re-implemented in the caller, and therefore free
      // to drift away from it. Just ask, and cache only what's ours to keep: `shared` means the deck
      // handed back a slice of a LIVE buffer, and pinning that would hold open the very buffer the
      // memory pager is trying to release (and there's nothing to warm — it's already resident).
      const key = `${vid}:${start.toFixed(3)}:${end.toFixed(3)}:${stems?.join("+") ?? "mix"}`;
      void d.regionPcm(start, end, stems).then((got) => {
        if (got && !got.shared) regionBufCache.current.set(key, got.buffer);
      });
    },
    [engine, loaded.A, loaded.B, kitIdx],
  );

  const clearPad = useCallback(
    (i: number) => {
      if (routeOf(i) === "master") {
        engine.sampler.stop(i);
        const gi = globalSlot(i);
        const g = globals[gi];
        fileBuffers.current[gi] = null;
        // ★ Only our own hand deletes our audio. This also runs for a peer's or a RECORDED SET's clear
        // (applyRemote, emit muted): replaying an old set could erase the viewer's own upload.
        if (g.sampleId && !muteEmit.current) void deleteSample(g.sampleId);
        setGlobals((prev) => {
          const next = [...prev];
          next[gi] = { name: "", mode: globalMeta.current[GLOBAL_PADS[gi]]?.mode ?? "oneshot", gain: globalMeta.current[GLOBAL_PADS[gi]]?.gain ?? 1, pitch: globalMeta.current[GLOBAL_PADS[gi]]?.pitch ?? 0, ready: false };
          return next;
        });
        doEmit({ kind: "sample", pad: i, route: routeOf(i), action: "clear" });
      } else engine.studio.loadPad(kitIdx(i), null); // the kit pad: an edit the room gets
    },
    [engine, globals, kitIdx],
  );

  const setMode = useCallback(
    (i: number, mode: SampleMode) => {
      if (routeOf(i) === "master") {
        const gi = globalSlot(i);
        globalMeta.current[GLOBAL_PADS[gi]] = { mode, gain: globals[gi].gain, pitch: globals[gi].pitch };
        persistGlobalMeta();
        setGlobals((prev) => {
          const next = [...prev];
          next[gi] = { ...next[gi], mode };
          return next;
        });
        doEmit({ kind: "sample", pad: i, route: routeOf(i), action: "mode", mode });
      } else writeKit(i, (p) => ({ ...p, mode: mode === "oneshot" ? undefined : mode }));
    },
    [globals, writeKit, persistGlobalMeta],
  );

  const setGain = useCallback(
    (i: number, gain: number) => {
      engine.sampler.setGain(i, gain); // live-adjust if sounding
      if (routeOf(i) === "master") {
        const gi = globalSlot(i);
        globalMeta.current[GLOBAL_PADS[gi]] = { mode: globals[gi].mode, gain, pitch: globals[gi].pitch };
        persistGlobalMeta();
        setGlobals((prev) => {
          const next = [...prev];
          next[gi] = { ...next[gi], gain };
          return next;
        });
        doEmit({ kind: "sample", pad: i, route: routeOf(i), action: "gain", gain });
      } else writeKit(i, (p) => ({ ...p, gain }));
    },
    [engine, globals, writeKit, persistGlobalMeta],
  );

  // Per-pad PITCH (semitones, varispeed). Persisted like gain/mode; applies on the next trigger
  // (a sounding voice isn't re-pitched mid-flight). Works on both banks (region + global).
  const setPitch = useCallback(
    (i: number, pitch: number) => {
      if (routeOf(i) === "master") {
        const gi = globalSlot(i);
        globalMeta.current[GLOBAL_PADS[gi]] = { mode: globals[gi].mode, gain: globals[gi].gain, pitch };
        persistGlobalMeta();
        setGlobals((prev) => {
          const next = [...prev];
          next[gi] = { ...next[gi], pitch };
          return next;
        });
        doEmit({ kind: "sample", pad: i, route: routeOf(i), action: "pitch", pitch });
      } else writeKit(i, (p) => ({ ...p, pitch }));
    },
    [globals, writeKit, persistGlobalMeta],
  );

  // Pick which stem a REGION pad chops (undefined = full mix). Master pads have no stems → no-op.
  const setStems = useCallback(
    (i: number, stems: StemName[] | undefined) => {
      if (routeOf(i) === "master") return;
      const clean = stems && stems.length ? stems : undefined; // empty → full mix
      writeKit(i, (p) => ({ ...p, source: normalizeSource({ ...p.source, stems: clean }) }));
    },
    [writeKit],
  );

  const stop = useCallback(
    (i: number) => {
      if (routeOf(i) === "master") {
        engine.sampler.stop(i);
        emit?.({ kind: "sample", pad: i, route: routeOf(i), action: "stop" });
        return;
      }
      // ★ A LOOP IS ONE SWITCH, whoever turned it on: a tap on a lit loop pad stops it for the room. (Held
      // per person it could not be: a guest who left with a loop running would leave it on for good.)
      const k = kitIdx(i);
      engine.sampler.stopKit(k);
      emit?.({ kind: "sample", pad: i, route: routeOf(i), action: "stop", kit: k });
    },
    [engine, emit, kitIdx],
  ); // stop a voice (loop toggle)

  // Apply a remote pad fire (a co-DJ's `sample` intent). Reconstructs locally — NEVER
  // re-emits (that path is `trigger`). Region pads play off the guest's own deck buffer;
  // global pads fetch the host's clip by id (cached after the first fetch).
  // ── The pads as part of the shared board (operator, 2026-11-11: session sync audit) ─────────────
  // A pad assignment only ever crossed as a one-shot `sample` intent (and `assign` re-derives the
  // region from the WATCHER's own playhead), so a device that joined after the host grabbed its pads
  // never had them. The anchor's snapshot now carries them; a follower adopts them here.
  // Region pads are written into the per-track store (they only ever play on the track they slice).
  // Global pads are account clips: a follower MIRRORS the anchor's set for display and trigger
  // (fetched by sampleId, like a remote trigger) without touching its own stored pads, and the mirror
  // is dropped on leave (applyPadsSnapshot(null)).
  const boardRef = useRef({ regions, globals, loaded, mirror });
  boardRef.current = { regions, globals, loaded, mirror };
  const snapshotPads = useCallback((): PadsSnapshot => {
    const { regions: rs, globals: gs, loaded: ld } = boardRef.current;
    return padsSnapshotOf(rs, gs, ld);
  }, []);
  const applyPadsSnapshot = useCallback(
    (p: PadsSnapshot | null) => {
      if (!p) {
        setMirror((m) => (m == null ? m : null));
        return;
      }
      const regionsIn = p.regions ?? {};
      setRegions((prev) => {
        let next: RegionStore | null = null;
        for (const dk of ["A", "B"] as const) {
          const r = regionsIn[dk];
          if (!r?.vid || !Array.isArray(r.pads)) continue;
          const arr = regionArrFromSnapshot(r.pads);
          // Idempotent: an unchanged set writes nothing (no re-render, no localStorage write).
          if (JSON.stringify(arr) === JSON.stringify((next ?? prev)[r.vid] ?? emptyRegionArr())) continue;
          next = { ...(next ?? prev), [r.vid]: arr };
        }
        if (!next) return prev;
        saveJson(REGION_KEY, next);
        return next;
      });
      if (Array.isArray(p.globals)) {
        const g = p.globals.map((x) => (x ? { ...x } : null));
        setMirror((m) => (JSON.stringify(m) === JSON.stringify(g) ? m : g));
        // Warm the clips so the first tap on a mirrored pad is not a fetch.
        for (const x of g) {
          const id = x?.sampleId;
          if (!id || remoteGlobalBuf.current.has(id)) continue;
          void (async () => {
            try {
              const res = await fetch(sampleAudioUrl(id), { credentials: "same-origin" });
              if (!res.ok) return;
              remoteGlobalBuf.current.set(id, await decodeAudio(engine.ctx, await res.arrayBuffer()));
            } catch {
              /* unfetchable — the pad still shows; a trigger retries */
            }
          })();
        }
      }
    },
    [engine],
  );

  const applyRemote = useCallback(
    (intent: SampleIntent, from?: string) => {
      const { pad, route, action } = intent;
      if (intent.kit !== undefined) {
        const who = presserOf(from); // their own voices: they never cut ours off, nor we theirs
        if (action === "stop") return engine.sampler.stopKit(intent.kit);
        if (action === "release") return engine.sampler.stopKit(intent.kit, who);
        if (action !== "trigger") return;
        return void (route === "master" ? engine.playKitPad(intent.kit, 0, { who }) : playKit(intent.kit, undefined, who));
      }
      // A deck pad's grab/clear/mode/gain/pitch/stems is a KIT edit now: it crosses as song ops. (An
      // older peer still sends these; re-running them here would write the kit twice.)
      if (route !== "master" && action !== "trigger") return;
      if (action === "release") return engine.sampler.release(pad);
      if (action === "stop") return engine.sampler.stop(pad);
      // Pad CONFIG changes — re-run the local mutator with its emit muted (the wire already
      // carried it). assign re-derives the region off the watcher's own (synced) deck.
      if (action === "assign" || action === "clear" || action === "mode" || action === "gain" || action === "stem" || action === "pitch") {
        muteEmit.current = true;
        try {
          if (action === "assign") assignRegion(pad);
          else if (action === "clear") clearPad(pad);
          else if (action === "mode") setMode(pad, intent.mode ?? "oneshot");
          else if (action === "gain") setGain(pad, intent.gain ?? 1);
          else if (action === "pitch") setPitch(pad, intent.pitch ?? 0);
          else setStems(pad, intent.stems ?? (intent.stem ? [intent.stem] : undefined));
        } finally {
          muteEmit.current = false;
        }
        return;
      }
      // trigger
      if (route === "master") {
        const id = intent.sampleId;
        if (!id) return;
        const play = (buffer: AudioBuffer) =>
          engine.sampler.play(pad, { buffer, route: "master", mode: intent.mode ?? "oneshot", gain: intent.gain ?? 1, rate: pitchRate(intent.pitch) });
        const cached = remoteGlobalBuf.current.get(id);
        if (cached) return play(cached);
        void (async () => {
          try {
            const res = await fetch(clipAudioUrl(id), { credentials: "same-origin" }); // scoped: a set's viewer or a room member may read it
            if (!res.ok) return;
            const buf = await decodeAudio(engine.ctx, await res.arrayBuffer());
            remoteGlobalBuf.current.set(id, buf);
            play(buf);
          } catch {
            /* unfetchable / undecodable — silently skip */
          }
        })();
      } else {
        const rg = intent.region;
        if (!rg) return;
        // Same as local trigger: slice the guest's live buffer, or pull it from the worklet on
        // mobile+stems. Skips cleanly if the guest hasn't decoded this deck's track yet.
        playRegion(pad, route, rg, rg.rate ?? 1);
      }
    },
    [engine, assignRegion, clearPad, setMode, setGain, setStems, setPitch, playRegion, playKit],
  );
  applyRemoteRef.current = applyRemote;

  /** The room is now `ids`: a pad someone was holding when they left is let go (no release will come). */
  const peersHere = useCallback((ids: ReadonlySet<string>) => engine.pads.releaseWho((who) => presserGone(who, ids)), [engine]);
  /** The board changed hands (a visit began or ended): nothing of the last one keeps sounding. */
  const silence = useCallback(() => {
    held.current.clear();
    repeating.current.clear();
    engine.pads.releaseWho(() => true);
    engine.sampler.stopAll();
  }, [engine]);

  /**
   * ★ MOVE A PAD (operator, 2026-12-21): kit pad `from` goes to `to`, and what was there comes back the
   * other way. One undo, one edit the room gets. Both are stopped first, everywhere: a pad still sounding
   * would light the slot it no longer sits in.
   */
  const movePad = useCallback(
    (from: number, to: number) => {
      const p = engine.studio.kit[from];
      if (!p || from === to) return;
      const other = engine.studio.kit[to] ?? null;
      for (const k of [from, to]) {
        if (!engine.sampler.kitPlaying(k)) continue;
        engine.sampler.stopKit(k);
        const i = deckPadOfKit(k);
        emit?.({ kind: "sample", pad: i, route: routeOf(i), action: "stop", kit: k });
      }
      engine.studio.batch(() => {
        engine.studio.loadPad(to, p);
        engine.studio.loadPad(from, other);
      });
    },
    [engine, emit],
  );

  /** Your own pads, while this board is someone else's; null at home. */
  const ownPads = useCallback(() => ownRef?.current ?? null, [ownRef]);
  /**
   * ★ KEEP A PAD (operator, 2026-12-21): the sound of kit pad `k` onto pad `to` of your own pads. At once,
   * then, if it is someone's recorded or imported CLIP, a copy goes into your clip library and the pad is
   * pointed at it: theirs can only be fetched while you are in their room or watching their set.
   */
  const keepPad = useCallback(
    async (k: number, to: number): Promise<void> => {
      const own = ownRef?.current;
      const p = engine.studio.kit[k];
      if (!own || !p) return;
      const clips = [...new Set(padLayers(p).map((l) => l.source.videoId).filter(isClip))];
      if (clips.some(isLocalClip)) return setError("That sample isn't saved anywhere yet, so it can't be kept.");
      own.write(to, p);
      if (!clips.length) return;
      const repoint = new Map<string, string>();
      const mine = me?.user ? new Set((await listSamples().catch(() => [])).map((s) => s.id)) : new Set<string>();
      for (const vid of clips) {
        const id = clipIdOf(vid);
        if (mine.has(id)) continue;
        const bytes = await fetchClip(id);
        if (!bytes) return setError("Couldn't copy that sample: it will stop playing once you leave.");
        void putAudio(vid, bytes.slice(0)); // on this device either way
        if (!me?.user) continue; // signed out there is no library: this device's copy is the copy
        const ms = Math.min(MAX_SAMPLE_MS, (engine.clipBuffers.get(vid)?.duration ?? Math.max(...padLayers(p).filter((l) => l.source.videoId === vid).map((l) => l.source.end))) * 1000);
        try {
          repoint.set(vid, clipVid((await uploadClip(p.name ?? "Sample", ms, bytes, "audio/wav")).id));
        } catch (e) {
          return setError(`Couldn't save a copy of that sample: ${(e as Error).message}.`);
        }
      }
      if (!repoint.size) return;
      const fix = <T extends KitPad>(l: T): T => ({ ...l, source: { ...l.source, videoId: repoint.get(l.source.videoId) ?? l.source.videoId } });
      const moved = (q: BoardPad): BoardPad => ({ ...fix(q), ...(q.layers ? { layers: q.layers.map(fix) } : {}) });
      // Wherever that pad is by now: still set aside, or back on the board if the visit ended meanwhile.
      const still = (q: BoardPad | undefined): q is BoardPad => !!q && padLayers(q).some((l) => repoint.has(l.source.videoId));
      const now = ownRef?.current;
      if (now) {
        const q = now.kit()[to];
        if (still(q)) now.write(to, moved(q));
      } else {
        const q = engine.studio.kit[to];
        if (still(q)) engine.studio.loadPad(to, moved(q));
      }
    },
    [engine, me?.user, ownRef],
  );

  /** Each deck's chains by name, the master chain left out (the editor's route row). */
  const chainsOf = useCallback(
    () => ({
      A: engine.deck("A").rack.chainList.filter((c) => !c.master).map((c) => ({ name: c.name, stems: c.stems })),
      B: engine.deck("B").rack.chainList.filter((c) => !c.master).map((c) => ({ name: c.name, stems: c.stems })),
    }),
    [engine],
  );
  return { ownPads, keepPad, chainsOf, kitIdx, movePad, peersHere, silence, pads, error, setError, clearError: () => setError(null), trigger, release, stop, holdRepeat, releaseRepeat, sampleOf, editSample, peaksOf, takes: engine.takes, applyRemote, snapshotPads, applyPadsSnapshot, assignRegion, assignClip, importClip, clipLength, migrateGlobals, clearPad, setMode, setGain, setStems, setPitch };
}

export type SamplerApi = ReturnType<typeof useSampler>;
