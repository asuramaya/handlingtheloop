# htl — Handling The Loop

A browser-based, **serverless** DJ application that mixes public YouTube tracks,
rekordbox / DDJ-FLX style.

Two decks with a real Web Audio mixer — hot cues, beat loops, beat-sync,
key-lock, audible scrubbing and a vinyl-mode jog. On top of that: **stem
separation** in the browser, a per-deck **FX rack** (nine device types) with stem
chains and curatable preset banks, **named song sections** (Intro / Verse / Build /
Chorus / …), a **queue with auto-mix**, a **sampler** with a sample editor on the
pads, **mic and headphone-cue I/O**, USB-MIDI controllers and a gamepad, accounts
that sync your setup across machines, and **shared sessions** you can play in
together or broadcast live.

All of it runs from **one Cloudflare Worker** plus the browser. No app to install,
no backend to manage — every heavy thing (decode, waveform, BPM, key, stems, every
effect) happens on your own machine.

**Live:** https://handlingtheloop.com

> Intended for non-copyrighted / cleared material. YouTube audio extraction is
> subject to YouTube's Terms of Service — see [Privacy & caveats](#privacy--caveats).

---

## Quick start

```bash
pnpm install
pnpm dev        # Vite dev server at http://localhost:5173 (no binaries needed)
pnpm worker     # build + run the real Cloudflare Worker locally (workerd)
pnpm check      # src + server/worker typecheck + the test suite — the pre-commit gate
pnpm draglab    # drive the real UI in headless Chromium (needs `pnpm dev` running)
./deploy.sh     # build + gate + wrangler deploy  (NOT `pnpm deploy` — see DEPLOY.md)
```

Search a track in the bottom bar, hit **A** or **B** to load it to a deck (or
drag an audio file onto a lane). Everything else — decode, waveform, BPM, all
DSP — happens in the browser.

## How it works

Real DJ manipulation needs sample-level PCM through the Web Audio API, but a web
page can't fetch YouTube audio (CORS), and YouTube hides stream URLs behind
PoToken/cipher for most clients. The whole backend is **one Cloudflare Worker**;
the browser does the heavy compute.

```
                Cloudflare Worker (pure JS, no binaries)
browser ──────▶ /api/audio?v=  ──▶ R2 cache hit? serve it
  │ decode/DSP        │            miss ─▶ VISIONOS player API ─▶ direct url
  ◀── audio/mp4 ──────┘                 └─▶ capped range chunks ─▶ stream + cache
```

- **Extraction** (`server/youtube.ts`): the **VISIONOS** Innertube client
  (clientName 101, one of yt-dlp's `REQUIRE_JS_PLAYER:false` clients) returns
  **direct stream URLs** — no PoToken, no signature cipher, nothing to decipher.
  It only needs a cached `visitorData` token. Pure `fetch`, so it runs in a
  Worker. It replaced ANDROID_VR on 2026-08-24: YouTube began requiring a GVS PO
  token for android_vr range requests past ~1 MB, which 403s every track. That is
  the arms race in one line — see the comment block above `VISIONOS_VERSION` for
  the probe that established it.
- **Throttle**: a naive GET of a googlevideo URL is capped to ~32 KB/s. We never
  solve the `n` param — we download in **1 MB range chunks**, which serve at full
  speed (~15 MB/s) and stay under the Worker subrequest limit.
- **R2 cache**: each track is fetched from YouTube once, stored in R2 by videoId,
  then served from the edge (no YouTube call, no egress cost) — keeps it on the
  free tier.
- **Search / playlists**: `youtubei.js` (its `cf-worker` build) for the stable
  browse endpoints; metadata comes from the player client's `videoDetails`.

Per deck the audio graph is:

```
                        ┌─ stem chain (drums)  → [devices] ─┐
source → [stretch] ─────┼─ stem chain (vocals) → [devices] ─┼→ trim → level → crossfader → master
  (or 4 stem sources)   └─ master chain        → [devices] ─┘                                  ↑
                                                                              mic / line ─────┘
```

Tempo is `playbackRate` (vinyl mode); **key-lock** routes through a time-stretch
worklet (WSOLA by default, phase-vocoder opt-in) so the key holds when you pitch.
With stems separated, the deck runs **four synced sources** instead of one, and a
**chain** claims a subset of them — stems are a partition, so nothing is heard
twice and the chains sum back to the track.

## Features

**Decks** — load from YouTube search or local file; play/cue; **audible
scrubbing** (drag the waveform, hear it like a jog wheel, forward + reverse).

**Waveform viewport** — one continuously-zoomable view per deck (whole track ↔
per-sample) via an LOD peak pyramid. Drawn on a **real-time x-axis** and with
**shared zoom**, so the two stacked grids line up for beatmatching. Colored by
frequency (low/mid/high), adaptive beat→bar→phrase grid with bar numbers, and
contextual markers (cue, hot cues, loop in/out). Beside it, a whole-track
**overview rail** per deck carries the markers and the track's section names.

**Performance** — 16 hot cues per deck (two banks of 8: `CUE` and `CUE2`), beat
loops from 1/16 to 8 beats on the `LOOP` pads plus a momentary `ROLL` bank,
FLX4-style manual loop (`IN`/`OUT`/`EXIT`/`RELOOP`), **loop move** (grid-locked)
via SHIFT on the jog, **beat sync** (tempo + phase, with a master deck), **key
match** and **key-lock**, **quantize/snap** with an optional grid lock that holds
CUE and hot cues to the grid, **beat jump / skip**, **tap-to-seek** (needle drop).
A **SHIFT** modifier (on-screen button + the keyboard Shift key) remaps the jog,
pads, and transport. The beatgrid can be fixed by hand (half-beat shift, 5 ms
nudges, move the bar's 1, reset to the analysed grid).

**Mixer** — per-channel TRIM + 3-band EQ + **HP/LP filter** + LEVEL fader, with
center-detent knobs and dB/% readouts; a **master limiter** and anti-click
envelopes keep it clean; equal-power crossfader.

**Effects** — a per-deck rack built from nine device types (EQ, COMP, DELAY,
VERB, SAT, MOD, CRUSH, GATE, NOISE). The master chain boots with EQ + COMP; you
add the rest. **Stem CHAINS** claim some of the separated stems and process only
those, so the four stems are a partition and nothing is heard twice; the mic has
its own chain too. The `FX` pads are the devices of the focused chain (pad *i* =
device *i*, hold = throw, SHIFT = latch); `FX2` is a bank of deck moves (FREEZE,
SPIN, BRAKE, CUT) plus four stem toggles.

**Preset banks** — every device ships a bank you can actually curate: name your
own **sections**, drag presets between them, edit or delete a factory preset and
**revert** it later. Deleting a shipped preset writes a tombstone rather than a
hole, so a preset added in a later release still reaches a bank you organised a
year ago. The shipped arrangement is 145 presets in 55 sections across the ten
banks (chains included, on the same engine; counted 2026-12-07). Restore is in
Settings ▸ Audio, deliberately far from the deck.

**Stays put** — full session (tracks, mixer, cues, loops, play state, the FX rack
and your stem chains) **restores on refresh** via an IndexedDB audio cache.
Signed in, your preset banks, MIDI maps, colour themes and keymaps follow you to
another machine; signed out, everything stays local.

**Stems** — separate a track into drums / bass / vocals / instruments with
HT-Demucs, in the browser. Separation is opt-in (Settings ▸ Stems), runs once on a
desktop with WebGPU, and is cached to R2, so **phones download rather than
compute**; in a shared session only the host separates. Every device renders its
own stems. On a phone the stems are packed to int16 as they stream in, and a 600 MB
budget across both decks keeps them in memory; a second long set over it plays as the
plain mix instead. Per-stem volume/mute/solo, and stems drawn layered in
the waveform. *(On-device GPU separation is disabled on iOS — see
[ROADMAP](./ROADMAP.md).)*

**Sampler** — the `SMP` pads play a 128-pad **kit** (eight banks A–H of 16; deck
A plays pads 1–8 of the bank, deck B pads 9–16). Any pad can hold a slice of a
track or a sound of your own: its source is **DECK** (grab the active loop, else
four beats from the playhead, stems included), **MIC** or **MASTER** (record a
take), or **IMPORT** (a file, or drop one on the pad). Right-click a pad to open
its **sample editor**: drag start/end (outwards too) or move the whole slice,
pitch, fine, gain, fades, reverse, tempo sync, the stems it plays, play mode
(one-shot / gate / loop / bounce), and where it sounds — deck A, deck B, master,
or into one of a deck's FX chains. Kit edits travel to everyone in a session, and
the kit follows your account to every device you sign in on. The SMP button's
menu holds note repeat (1/4 … 1/32, triplets) and a per-deck loop recorder
(REC / overdub / undo). *(The separate `GLBL` bank is gone since 2026-12-11; its
sounds moved to kit bank H.)*

**Auto-mix** — the **queue** panel shows what AUTO is doing: Now/Next deck cards,
a mix timeline with the transition window and bass-swap point, and suggestions that
follow the set ten deep. AUTO beat-matches, key-matches and crossfades on whole
phrases, uses section names to pick where to leave a track (the end of its last
Chorus), bridges large tempo gaps through a loop, levels each incoming track to the
one playing when AUTO was pressed, and upgrades to a stem swap when stems are
ready. It runs on the session host only. **Smart fader** does a transition as a
gesture: one crossfader move morphs tempo and swaps the bass. Both reuse the same
DSP the manual controls do.

**Controllers** — USB-MIDI on Chromium desktop (DDJ-FLX4 and Donner Starrypad
mapped out of the box, plus **MIDI-Learn** for anything else), an **Xbox gamepad**
as a DJ surface, and a full **keyboard map** — Tab switches deck focus and every
binding is remappable. Maps, colour themes and keymaps save as shareable profiles
and sync to your account.

**Jog / scratch** — a rekordbox-style jog with vinyl-speed motor, spinback and
Global SLIP.

**Key + analysis** — native key detection (chromagram → Camelot), ±12 semitone
pitch and key controls, SYNC with half/double-time, a dynamic beatgrid (spectral
flux → tempo autocorrelation → DP beat tracking), and acoustic fingerprinting
(Chromaprint → AcoustID → ISRC, corroborated against other catalogues) to
identify what you loaded. **Sections**: each track is segmented on bar lines and
each section is named Intro / Verse / Build / Chorus / Break / Bridge / Outro; the
CUE button's menu (right-click / long-press) puts the section starts on the empty
hot-cue pads. Analysis results are pooled in D1, stamped with the
`ANALYSIS_VERSION` that produced them (10 as of 2026-12-07).

**I/O** — a **headphone cue** bus (second output via `setSinkId`, per-deck
pre-fader PFL), **mic / line input** with talkover ducking and a sidechain tap,
and **set recording**.

**Lyrics** — a lyric ribbon per deck, snapped to the playhead. The words come
from LRCLIB (looked up once per track by the Worker and cached in D1); the word
timings come from aligning them to the separated vocal stem when one exists.
YouTube captions are no longer a source (removed 2026-11-19).

**Accounts + sync** — sign in with Google (or connect Spotify / Tidal for
catalogue). Your Collection, playlists, preset banks, MIDI maps, colour themes and
keymaps follow you to any machine. Signed out, everything stays local and nothing
leaves the browser.

**Play together** — a **shared session** syncs one account's devices, or invites
someone else in: control intents travel, the anchor holds authority, and a guest
adopts the host's tempo, pitch and EQ. **Go live** (the Public switch in the
session panel) turns it into a broadcast any listener can tune into; a sharded
crowd tier for large rooms exists but is off unless `RELAY_SHARDS` is set. Plus a
People dock (profiles, following, presence, notifications, discovery), invite
links, and recorded sets you can replay.

**Library** — Collection + Playlists, synced across devices and deduplicated by
song identity; native YouTube search / Explorer, a sortable resizable
rekordbox-style track table with an advanced filter (tempo, length, key, cached,
stemmed), and a **community pool** of tracks other people have already played (a track is
listed once someone has heard at least 30 s of it, not merely fetched it).
**Playlist sync** imports from YouTube, Spotify and TIDAL, re-syncs (additions
automatically once a day, removals only when you confirm), and sends a library
playlist back out to a service. The DDJ-FLX4's browse encoder drives the library
and resumes where you left it.

## Controls

| Control | Action | + SHIFT |
|---|---|---|
| Tap waveform | Needle-drop seek | — |
| Drag waveform | Scrub (audible) | — |
| Wheel / pinch | Zoom (shared by both decks) | — |
| Knob / fader | Drag to set · **double-tap / right-click to reset** | — |
| `CUE` | Paused: set the cue · playing: back to the cue and pause · on the cue: hold to play | Jump to **start** |
| `▶` (drag = trim) | Play / pause | **Reset** channel (EQ, filter, trim, tempo, pitch, level, stems) |
| `SYNC` | Match the other deck's BPM + phase | keyboard `Shift+S`: reset tempo |
| `KEY` | Key match — shift harmonically to the other deck | keyboard `Shift+A`: reset pitch |
| Hot-cue pad | Set / jump (plays from the mark on every press) | **Clear** |
| `IN`/`OUT`/`EXIT` | Manual loop in/out, exit/reloop | Move that edge to the playhead · **clear** the loop |
| `◀◀ ◀ ▶ ▶▶` | Beat jump / skip | **Move the loop** (grid-locked) |
| `⌗` | Quantize — snap to grid | Step the **skip size** (1/16 beat … 8 bars) |
| `TEMPO` cell | Drag = tempo; tap = cycle the tempo range | — |
| FILTER knob | Center = off · left = LP · right = HP | — |

Key-lock (tempo and pitch decoupled) is `Z` on the keyboard.

The eight pads have four modes, each with a SHIFT peer — `U` `I` `O` `P` switch
between them, `1`–`8` fire them:

| Mode | Pads do | + SHIFT |
|---|---|---|
| `CUE` | hot cues 1–8 | `CUE2` — hot cues 9–16 |
| `FX` | the focused chain's devices: hold = throw, SHIFT+pad = latch | `FX2` — FREEZE · SPIN · BRAKE · CUT + four stem toggles |
| `LOOP` | beat loops 1/16 … 8 | `ROLL` — momentary loop roll |
| `SMP` | this deck's 8 pads of the kit bank | the same pads (SHIFT + pad clears one) |

`Tab` moves deck focus; every binding above is remappable in Settings ▸ Controls,
and the same actions are learnable to MIDI or a gamepad.

## Docs

**[docs/map.md](./docs/map.md)** is the whole system in one read — the layers, one
track's journey end to end, the engine, where state lives, the two sync planes,
and where to start reading. **[docs/README.md](./docs/README.md)** is the honest
inventory of what is documented and what is not.

Per-subsystem design notes live in [`docs/`](./docs) — written as the systems were
built, so they carry the *why* and the dead ends, not just the shape:

| | |
|---|---|
| [**map**](./docs/map.md) | ★ the whole system in one read — start here |
| [**docs/README**](./docs/README.md) | docs ↔ code inventory: what is covered, what is not |
| [app-architecture](./docs/app-architecture.md) | how App.tsx is decomposed; where a new feature plugs in |
| [analysis](./docs/analysis.md) | the beatgrid — and everything downstream that inherits its errors |
| [analysis-reversioning](./docs/analysis-reversioning.md) | what bumping `ANALYSIS_VERSION` costs the shared pool |
| [automix](./docs/automix.md) | the auto-DJ, built to be interrupted |
| [automix-redesign](./docs/automix-redesign.md) | the 2026-09 audit and rework of AUTO |
| [daw-layer](./docs/daw-layer.md) | clock, note repeat, take looper, the kit and sample editor; the retired song arranger |
| [deck-write-origin](./docs/deck-write-origin.md) | an origin on the deck write path, and what shipped of it |
| [control-surfaces](./docs/control-surfaces.md) | MIDI, gamepad and keyboard converging on one path |
| [accounts](./docs/accounts.md) | identity, connected services, and the library's identity problem |
| [rooms-server](./docs/rooms-server.md) | the two Durable Objects behind every live session |
| [sync](./docs/sync.md) | the two sync planes: your setup across machines vs playing together |
| [stems](./docs/stems.md) | the shipped separation pipeline, and why phones never separate |
| [fx-rack](./docs/fx-rack.md) | the device rack, stem chains, and the preset/chain bank engine |
| [shared-session](./docs/shared-session.md) | rooms, anchors, intents, the attachment model |
| [social-layer](./docs/social-layer.md) | profiles, follows, presence, notifications, the three surfaces |
| [engine-stem-paging](./docs/engine-stem-paging.md) | design, **not built**: an OPFS pager + SAB ring that would bound stem memory by a window, not track length |
| [audio-io](./docs/audio-io.md) | headphone cue, mic/line capture, recording |
| [smart-fader](./docs/smart-fader.md) | the one-gesture transition |
| [ddj-flx4](./docs/ddj-flx4.md) | the authoritative controller map (and the hardware's traps) |
| [youtube-relay](./docs/youtube-relay.md) | the residential relay, and what was rejected on the way |
| [security-handoff](./docs/security-handoff.md) | the security review and what is still open |
| [qa-session-smoke](./docs/qa-session-smoke.md) | the manual pass before a session ships |

[DEV.md](./DEV.md) covers running it locally, the harnesses, and testing sessions
across two tabs or a phone on your LAN. [DEPLOY.md](./DEPLOY.md) is the runbook.
[ROADMAP.md](./ROADMAP.md) is what works, what is half-built, and what is next.

## Project structure

```
src/htl/          the @htl internal library (path alias "@htl"):
  audio/          AudioEngine, Deck, Eq3, the 9 FX device types + their worklets,
                  fxPresets (the preset/chain BANK engine), stretch, decode,
                  trackCache, Recorder, MicInput, Sampler, JogEngine, LoopEngine
  analysis/       LOD peak pyramid, beatgrid, key, sections + section names, palette
  automix/        mixability, mix points, selector, queue, the auto-DJ driver, smart fader
  clock/          deck clock, note repeat, scheduler, song clock
  studio/         the kit's song document, bake store, sample sources, take looper
                  (what is left of the retired song arranger — see docs/daw-layer.md)
  fingerprint/    Chromaprint → AcoustID → ISRC
  gamepad/ midi/  control surfaces (both feed one onMidiEvent path)
  media/          youtube source/api + OAuth headers
  library/        Collection + Playlists (account-synced), song identity, re-sync
  lyrics/         LRCLIB lookup + alignment to the vocal stem
  persistence/    Store (versioned localStorage) + IndexedDB audio cache
  room/           shared-session protocol + client
  state/          settings, settingsSync (account LWW), session snapshot, keybinds
  stems/          stem cache, separator worker, model registry, Opus stem packs
  usage/          the audible-seconds meter behind the usage ledger
  account/ replay/ debug/ board/   people views, set replay, crash/perf capture, board actions
src/App.tsx       the app shell; src/App/ holds the hooks and pure helpers carved out of it
src/components/   the UI — DeckLane, DeckControls, FxStrip, WaveformViewport,
                  SongOverview (the overview rail), SampleEditor, MixQueuePanel,
                  Explorer, TrackTable, LibraryPanel, SettingsPanel, RoomBar,
                  PeopleScreen, SocialScreen, ProfileScreen, DiscoverScreen, …
server/           pure-JS, shared by dev and prod: youtube.ts (resolver),
                  innertube.ts (search), oauth.ts, accounts.ts, api.ts (dev
                  middleware), room.ts + relayRoom.ts (the Durable Objects),
                  db/ (D1 access), identify/, hosts.ts, admin*.ts
worker/index.ts   Cloudflare Worker: the SPA + every /api/* route (worker/routes/),
                  re-exports the DjRoom (ROOM) and RelayRoom (RELAY) Durable Objects
worker/admin.ts   the Access-gated admin worker
migrations/       D1 schema (wrangler tracks what's applied)
relay/            the residential YouTube relay (Go)
fingerprint/      Rust crate → the Chromaprint wasm (browser), and with --features decode
                  the MP4/AAC decoder + fingerprint the Worker runs (server/fingerprint/)
engine/           Rust engine-core spike (wasm/native); not wired into the app
scripts/          harnesses: draglab (UI), fxlab (DSP), clocklab, joglab, synclab,
                  stemlab, structurelab, phonelab, … — see DEV.md
docs/             per-subsystem design docs
```

`server/*` is pure JS and runs identically in the Vite dev middleware and the
Worker, so dev and prod share one resolver.

## Testing

```bash
pnpm check      # src + server/worker tsc projects + the vitest suite — the pre-commit gate
pnpm typecheck  # all three tsc projects (adds scripts/) — what ./deploy.sh gates on
pnpm draglab    # the UI, driven for real in headless Chromium (needs `pnpm dev`)
```

The unit suite is node-only and covers pure functions. **draglab** exists because
the parts that break most are the parts jsdom cannot model — `elementFromPoint`
over floating windows, stacking, clipping, hover-dismissal — so it drives the real
app and asserts on what is *rendered*. It also carries a fake account
(`page.route`) so cross-device settings sync is testable on one machine. See
[DEV.md](./DEV.md).

## Deployment

```bash
./deploy.sh          # public worker — NOT `pnpm deploy`
pnpm deploy:admin    # the Access-gated moderation console
```

`deploy.sh` runs a pre-deploy gate (`pnpm typecheck` — every tsc project — plus
the full test suite), then builds, then drops `dist/models` — the stem weights are ~950 MB and load
cross-origin from HuggingFace at runtime, and individual files exceed
Cloudflare's 25 MiB asset cap. Two Workers share one D1 (`htl-db`) and one R2
(`htl-audio`). Full runbook, D1 migrations and Cloudflare Access setup:
**[DEPLOY.md](./DEPLOY.md)**.

## Privacy & caveats

- **YouTube ToS** — this extracts YouTube audio. Intended for non-copyrighted /
  cleared material; keep the in-app consent/access flow honest in front of any
  public deployment.
- **Extraction is an arms race.** The player client is the only moving part. It
  moved on 2026-08-24, when YouTube began requiring a GVS PO token for
  `android_vr` range requests past ~1 MB — every track 403'd. VISIONOS
  (clientName 101) replaced it. If it tightens again, the fix is a different
  `REQUIRE_JS_PLAYER:false` client and a `clientVersion` bump in
  `server/youtube.ts`; track yt-dlp's client table.
- **Cloud-IP bot wall** — YouTube blocks Cloudflare's IPs with a "confirm you're
  not a bot" wall for fresh (un-cached) tracks. The R2 cache means popular tracks
  rarely hit YouTube at all; for the rest there is an optional **residential
  relay** (a small Go service on a home connection, reached over a Cloudflare
  tunnel with an Access service token) as the cold-load fallback.
- **The cookie-paste path is gone.** An earlier version let you paste a
  youtube.com cookie so the Worker could use your session. It was **removed
  end-to-end** in 2026-06 — client store, Worker header, and server use — so a
  full Google session never transits the Worker. Signed-in features are
  OAuth-only, and those tokens live in your browser and are forwarded per
  request, never stored server-side.
- **What leaves your browser.** Audio decode, waveform, BPM, key, stems and every
  effect run locally. Signed out, nothing syncs. Signed in, the things listed
  under *Accounts + sync* go to D1 as a last-write-wins blob, and separated stems
  go to R2 so other devices (and other people) can skip the compute.
- **Usage ledger.** Since 2026-11 every device reports how many seconds of each
  track were actually *audible* (not cued, not faded out), for rights reporting:
  video id, seconds, role (solo / host / audience / replay), whether stems were
  on, and the edge's country code. The listener is your account id when signed
  in, else an opaque per-device id (never an IP); with Global Privacy Control on,
  that id is new on every page load and never saved. Reports go through a per-day
  HMAC play token.
- **No secrets in this repo** — the player-client credentials are the well-known
  public YouTube-on-TV values (the same ones in yt-dlp and youtubei.js) and are
  overridable via `wrangler secret put`; there are no API keys or tokens here.

## License

No license yet — all rights reserved by the author until one is added. The repo is
public to be read, not yet to be reused; open an issue if you want that to change.
