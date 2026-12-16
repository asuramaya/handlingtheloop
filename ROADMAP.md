# htl — Status, Known Issues & Roadmap

A living inventory of what works, what's half-built, what's broken, and where this
is going. Companion to the [README](./README.md).

> **Last trued against the code: 2026-12-07** (branch `daw-beat-fixes` @ `392bd59`).
> Anything below that reads as a plan and is not marked ✅ has been checked against
> the tree, not remembered. Dated notes keep the date they were written.

> **Ethos / hard constraints** (don't break these):
> - The whole backend is **one Cloudflare Worker** + the browser. No sidecar, no
>   container, no extra server. The Worker stays **dependency-light and pure-JS**.
> - Heavy compute (decode, waveform, BPM, DSP, stems) runs **in the browser**.
> - Intended for **non-copyrighted / cleared** material. YouTube extraction is
>   ToS-sensitive — keep the consent/access flow honest (see Privacy in-app).

---

## ✅ What works today

- **Two-deck engine** (Web Audio): play/cue, vinyl-mode tempo (`playbackRate`),
  key-lock (pitch-shift worklet), 3-band EQ, TRIM, channel level, HP/LP **filter**
  per channel, equal-power crossfader, **master limiter**, **anti-click**
  envelopes on every play/cue/seek/loop, gliding tempo.
- **Performance**: 16 hot cues (CUE + CUE2 banks), beat loops 1/16 … 8 on the
  LOOP pads + momentary ROLL, FLX4-style manual loop (IN/OUT/EXIT/RELOOP), **loop
  move** (grid-locked) via SHIFT, beat-sync (tempo + phase, master/follower),
  key match, beat-jump / skip, quantize/magnet with an optional grid lock for
  CUE and hot cues, **audible scrubbing** + **tap-to-seek (needle drop)**, and a
  hand **grid fix** (half-beat shift, 5 ms nudge, move the bar's 1, reset).
- **SHIFT modifier** (on-screen button + physical Shift key): remaps jog →
  loop-move, ⌗ → skip size, pads → clear, CUE → start, PLAY → channel reset, and
  each pad mode to its peer (CUE2 / FX2 / ROLL; SMP has no peer since GLBL was
  folded into the kit, 2026-12-11).
- **Sections** (2026-12-07, `ANALYSIS_VERSION` 10): bar-level segmentation with
  names (Intro / Verse / Build / Chorus / Break / Bridge / Outro), shown on the
  overview rail and on hot-cue pads; the CUE menu puts section starts on the
  empty pads; AUTO leaves a track at the end of its last Chorus.
- **Waveform**: continuously-zoomable LOD viewport, real-time x-axis (synced
  decks' grids line up), shared zoom, adaptive beat/bar/phrase grid, cue/loop
  markers, center-detent EQ knobs with dB/% readouts.
- **Library**: YouTube search / Explorer, Collection + Playlists (account-synced,
  deduplicated by song identity), rekordbox-style track table with an advanced
  filter, and **playlist sync** with YouTube / Spotify / TIDAL (import, daily
  additions-only refresh, confirmed removals, send a playlist back out).
  Board-only navigation from the FLX4 resumes where you left it.
- **Audio extraction**: VISIONOS Innertube client (direct URLs, no PoToken/
  cipher) + capped range chunking, **R2 cache** by videoId. Replaced ANDROID_VR on
  2026-08-24 when YouTube began PO-token-gating it past ~1 MB; a **residential
  relay** over a home tunnel is the cold-load fallback when the Worker's own
  egress trips the bot wall.
- **FX rack**: nine device types (EQ, COMP, DELAY, VERB, SAT, MOD, CRUSH, GATE,
  NOISE); a chain owns its devices (the master boots with EQ + COMP), with
  **stem chains** — a chain claims some of the four stems and processes only
  those, so the stems stay a partition — and a mic chain. FX pads are the focused
  chain's devices; **FX2** is the moves bank (FREEZE · SPIN · BRAKE · CUT + four
  stem toggles).
- **Preset banks**: user-arrangeable for every device *and* for chains — named
  sections, drag ordering, references to the shipped presets with tombstones and
  revert. 145 presets in 55 sections (counted 2026-12-07). Synced to the account
  with the MIDI maps, colour themes and keymaps; restore lives in Settings ▸ Audio.
- **Stems**: HT-Demucs (opt-in; default is the plain mix), separated on a
  WebGPU desktop — the session host only — and shared through R2 so phones
  download rather than compute. Per-device stem rendering; on mobile, stems pack
  to int16 as they stream and a 600 MB two-deck budget falls back to the plain mix
  when exceeded (an OPFS pager is designed, not built: docs/engine-stem-paging.md);
  a set that lands under a playing deck swaps in seamlessly.
- **Sampler**: the SMP pads play a 128-pad kit (8 banks × 16; deck A pads 1–8,
  deck B 9–16) with a **sample editor** per pad (start/end, transpose, detune,
  gain, fades, reverse, sync/free, mode, stems, route), note repeat and a
  per-deck loop recorder. Any pad takes a track slice, a mic/master take or an
  imported file, and plays through either deck, the master, or into a deck's FX
  chain. Kit edits are room-synced and the kit follows the account (`/api/kit`).
  GLBL was folded into kit bank H (2026-12-11).
- **Lyrics**: words from LRCLIB (Worker lookup, D1-cached), timed against the
  vocal stem when there is one. YouTube captions removed 2026-11-19.
- **Control surfaces**: USB-MIDI (DDJ-FLX4 + Donner Starrypad mapped, plus
  MIDI-Learn), an Xbox gamepad as a DJ surface, and a full keyboard map — all
  three saveable as shareable profiles.
- **Accounts + social**: Google sign-in, Spotify / TIDAL connections,
  cross-device settings + library sync (D1), shared live sessions (a Durable
  Object per room), the People dock (profiles, following, presence,
  notifications, discovery), recorded-set replay, and an admin console on a
  separate Access-gated Worker (health, bugs, community, takedowns, reports,
  accounts, rooms & sets, identification, usage, audit log).
- **Auto-mix** with a **queue** panel (Now/Next cards, mix timeline, suggestions),
  whole-phrase transitions, tempo bridge, gain staging and stem swaps; host-only
  in a session. **Smart fader**, **acoustic fingerprint ID** (corroborated
  across catalogues), **headphone cue** (2nd output via `setSinkId`), **mic /
  line capture with talkover ducking**, and **set recording**.
- **Usage ledger** (2026-11): per-track audible seconds reported per device with
  HMAC play tokens and caps, DDEX-shaped monthly reports in the admin console.
- **User YouTube auth**: **Sign in with Google** (OAuth 2.0 device-code flow —
  type a short code at google.com/device) to pass the "confirm you're not a bot"
  wall from the Worker's IP. Tokens live in the browser, auto-refresh, and are
  revocable from the user's Google account; never stored server-side. The cookie
  paste path was removed in 2026-06. Uses the public YouTube-on-TV client creds
  (no deployment secret); overridable via `wrangler secret`.
- **Persistence**: full session restores on refresh (loaded tracks via IndexedDB
  audio cache, mixer, zoom, per-deck controls, cues, loops, **play state**).
- **Theme + UX**: inky neon theme, settings (accent colors, glow), panels that
  dock left / right / bottom or float centre on desktop, a fit-to-iPhone mobile
  layout **and** a separate phone-landscape board; double-tap / right-click to
  reset any knob/fader; long-press for menus on touch.
- **Deployed live** at https://handlingtheloop.com (Worker `htl` + R2 `htl-audio`).

---

## 🟡 In progress

**Stems on iOS, on-device.** Everything else about stems shipped; only the
on-device *GPU* path on iOS is disabled. Real iPhone 17 Pro Max / Safari
crash-and-reloads on the ORT 1.27 asyncify build for both models (WebKit
#304810 — Asyncify + JSC OMG-JIT). Only the **JSPI** build removes the trigger by
construction, and that needs iOS 27. Revisit then, not before. iOS still plays
stems separated elsewhere and shared via R2, which is the design. *(2026-12-07:
`mobileGpuEligible()` still returns `false`; the JSPI re-test has not been done.)*

**Lyrics.** *(2026-12-07)* Whisper is gone. Words come from LRCLIB through a
Worker lookup cached in D1 (`/api/lyrics/lookup`, migration 0041), timings from
the vocal stem; YouTube captions were removed as a source on 2026-11-19. Tracks
with no vocal stem get line timing only.

**The 47 factory presets added on 2026-09-01** are authored from each device's
control ranges and its own header. They have since been **measured** (see the
near-term item below) but **not ear-tested**.

**The DAW layer after the arranger.** *(2026-12-07)* The Song panel / arranger was
retired on 2026-12-05 and most of its engine pruned on 2026-12-07 (record,
overdub, capture, scenes, clip editing, metronome). What stays: the song
*document* (the kit pads are song data the room carries), the kit, the sample
editor on the SMP pads, note repeat and the per-deck take looper. Shrinking the
document would change the wire and is undecided. See docs/daw-layer.md.

---

## 🐛 Known bugs / things to verify on-device

- **iOS bottom-clip / Safari canvas quirks** — the waveform canvas is now pinned
  `position:absolute; inset:0`; verify no clipping on real iOS (Blink/headless
  can't reproduce WebKit here).
- **Resume-on-refresh audio** — state restores; sound resumes on the first tap
  (autoplay policy). Background playback on iOS is best-effort: MediaSession sets
  metadata and play/pause handlers, and the context is resumed on visibility /
  statechange, but Web Audio can still suspend when backgrounded/locked.
- **Cloud-IP `LOGIN_REQUIRED`** — fresh (un-cached) tracks can fail to resolve
  from the Worker's IP; the residential relay is the fallback, cached tracks
  always serve. This is the core ToS/arms-race risk of the serverless-only design,
  and there is only one streaming client (VISIONOS) — see the tripwire in DEPLOY.md.
- **Beatgrid** is spectral-flux onsets → autocorrelation tempo (60–180 BPM, with a
  prior) → DP beat tracking. Still prone to octave errors (a 174 BPM track can fold
  to half speed) and an offbeat flip on some material; SYNC inherits any error.
  The hand grid fix exists for this. See docs/analysis-reversioning.md for what a
  detector change costs the shared pool.
- **Keylock** runs through the WSOLA stretch worklet (phase vocoder opt-in) — soft
  at extreme pitch.
- **Mobile density** — the full controller on a phone is tight by nature; banks
  can clip at the screen edge on the narrowest devices.
- **Loading a track stutters the playing deck** *(measured 2026-12-16)* — the
  load stalls the shared audio thread 14–31 ms (an 11 ms baseline): the old track
  is re-sent to the worklet at load start, the new one is often sent twice, and the
  old PCM is freed on the audio thread. Handed to the engine lane (thread
  00a61245); probes in `.claude/probes/stutter-2026-12-16/`.

---

## 🧭 Roadmap

Everything the old version of this section listed under "near term" has shipped —
stems, FX, key detection, WSOLA time-stretch, recording. What is actually left:

**Near term**
- **Ear-test the 2026-09-01 preset banks.** 47 new presets went in unheard. They
  have now been MEASURED (the EQ bank's level spread is in docs/fx-rack.md and no
  preset is broken), but a measurement cannot say whether one sounds good.
- **MediaSession** — metadata and play/pause handlers exist (they drive only the
  decks this device may drive in a session). Left: next/previous, seek, and
  background audio that survives a locked iPhone.
- ✅ ~~Touch coverage in draglab~~ — done 2026-09-01. CDP `Input.dispatchTouchEvent`
  drives real touch-typed pointer events, and the 180 ms arm vs 460 ms long-press
  race is asserted in both directions. What is still mouse-only: the flyout and
  peek hover paths, which have no touch equivalent by construction.

**Engine / sound**
- **Beatgrid**: the tiered plan (docs/analysis.md) — stem-cleaned onsets, then a
  Beat This! port, then a particle filter. None of the three is built as of
  2026-12-07 (a percussive-emphasis onset front-end shipped in 2026-07). SYNC,
  sections and AUTO all inherit any grid error, so this is upstream of a lot.
- **Phase-vocoder** stretch is ear-tested and good but still opt-in behind WSOLA.
- **Cap-aware settings sync**: the account blob has a 256 KB server cap. A refused
  push now *reports* itself, and Settings ▸ Audio shows the size of the last blob
  pushed, but nothing checks the size before pushing and there is no per-bank
  breakdown to tell you what to prune. (Measured 2026-09-01:
  the banks are 5.4 KB as references, 29.4 KB if every preset were edited — the
  growth vector is saved profiles carrying MIDI maps, not the banks.)

**Product**
- Cue-point / set export.
- WebGL waveform for very long mixes.
- Per-deck independent tempo range.

---

## 🏗️ Architecture (quick map)

```
worker/index.ts      CF Worker: serves the SPA + /api/*  (audio, search, stems,
                     analysis, lyrics, accounts, social, community, usage);
                     routes split into worker/routes/
worker/admin.ts      the Access-gated admin Worker
server/*             pure-JS, shared dev/prod: youtube.ts (VISIONOS + range chunks),
                     room.ts / relayRoom.ts (the Durable Objects), db/, identify/
src/htl/             the @htl internal library (path alias):
  audio/             AudioEngine, Deck, Eq3, the FX devices + worklets, fxPresets
                     (the preset/chain BANK engine), decode, trackCache, Sampler
  analysis/          LOD pyramid, beatgrid, key, sections + names, palette
  automix/           mixability, mix points, selector, queue, the auto-DJ driver
  clock/ studio/     deck clock + note repeat; the kit's song document, bake store,
                     take looper (what is left of the retired arranger)
  lyrics/ usage/     LRCLIB lookup + vocal alignment; the audible-seconds meter
  fingerprint/       Chromaprint → AcoustID → ISRC
  gamepad/ midi/     control surfaces (both feed one onMidiEvent path)
  media/             youtube source/api + OAuth headers
  library/           Collection + Playlists store (account-synced)
  persistence/       Store (versioned localStorage) + IndexedDB audio cache
  room/              shared-session protocol + client
  state/             settings, settingsSync (account LWW), session snapshot
  stems/             stem cache, separator worker, model registry
src/App.tsx, src/App/ the app shell and the hooks carved out of it
src/components/      React UI (DeckLane, DeckControls, FxStrip, WaveformViewport,
                     SongOverview, SampleEditor, MixQueuePanel, Explorer,
                     TrackTable, LibraryPanel, SettingsPanel, PeopleScreen, …)
scripts/draglab/     headless-Chromium UI harness (menus, drag, sync) — see DEV.md
scripts/fxlab/       DSP measurement harness (real worklets, headless)
scripts/*lab/        clocklab, joglab, synclab, stemlab, structurelab, phonelab, … (DEV.md)
```

- `pnpm dev` (Vite middleware) and the Worker share the exact `server/*` resolver.
- `pnpm check` covers `src` **and** `server`/`worker` (`tsconfig.node.json`) plus
  the test suite. `./deploy.sh` gates on `pnpm typecheck` (those two **and**
  `tsconfig.scripts.json`) + `pnpm test` before touching the edge.
- **No secrets** in the repo: the player-client credentials are the well-known
  public YouTube-on-TV values (the same ones in yt-dlp / youtubei.js) and are
  overridable via Worker secrets. User OAuth tokens live in the user's browser and
  are forwarded per request, never persisted server-side.

## License

No license yet — all rights reserved by the author until one is added. (Add a
license before relying on this being open-source-usable.)
