# Docs ↔ code — what is covered, what is not

An inventory, retaken **2026-12-07** by walking the tree rather than by memory (the
first was 2026-09-01). The point of this file is to be honest about the gap:
~128,000 lines of TypeScript across 545 non-test files (plus 329 test files),
against ~7,000 lines of docs. Most of the code is not documented anywhere but
itself — which is deliberate in places (the comments in this codebase carry the
*why*, and a doc that restates them rots faster than they do) and simply a gap in
others.

Start with **[map.md](./map.md)** — the whole system in one read. Everything below
is the detail behind it.

## The 2026-12-07 pass

Every doc in this folder, plus the top-level README, DEV, DEPLOY, ROADMAP and
`public/llms.txt`, was re-read against the code on 2026-12-07; most had not been
touched since September. Each now says "as of 2026-12-07" where it states current
status. Dated history inside a doc was left as history. Where a claim could only
be checked by running something (hardware, production config, harnesses), the doc
says it was not re-run.

## The inventory

Sizes are non-test files · lines.

| Area | Size | Doc | Status |
|---|---|---|---|
| `src/htl/audio` — engine, decks, FX devices, worklets | 64 · 20.1k | [fx-rack](./fx-rack.md) · [audio-io](./audio-io.md) | current; the **DSP of each device** is documented only in its own file header |
| `src/components` — the whole UI | 161 · 36.9k | [app-architecture](./app-architecture.md) (App.tsx decomposition) | **thin** — no doc covers the deck UI, the waveform, or the library panel as a whole |
| `src/styles` | 17 · 21.7k | — | **none**. Conventions live in the CSS comments |
| `server/` + `worker/` — resolver, accounts, room, social, identify, usage, admin | 76 · 16.7k (server) | [rooms-server](./rooms-server.md) · [accounts](./accounts.md) · [youtube-relay](./youtube-relay.md) · [security-handoff](./security-handoff.md) | current; ⚠ see *Code problems found* below |
| `src/htl/automix` — auto-DJ, queue | 14 · 5.9k | [automix](./automix.md) · [automix-redesign](./automix-redesign.md) · [smart-fader](./smart-fader.md) | current |
| `src/htl/room` — session protocol + client | 30 · 5.1k | [shared-session](./shared-session.md) · [sync](./sync.md) | current (25 intent kinds + the `board` action registry) |
| `src/htl/studio` — the kit, bake, take looper, the song document | 23 · 4.6k | [daw-layer](./daw-layer.md) | current; the arranger UI is retired, its engine pruned |
| `src/App` — spine, 7 concern hooks, pure rule modules | 27 · 4.5k | [app-architecture](./app-architecture.md) · [deck-write-origin](./deck-write-origin.md) | current |
| `src/htl/analysis` — LOD pyramid, beatgrid, sections, key, palette | 12 · 3.4k | [analysis](./analysis.md) · [analysis-reversioning](./analysis-reversioning.md) | current (`ANALYSIS_VERSION` 10) |
| `src/htl/stems` — cache, separator worker, model registry, GPU queue | 12 · 3.1k | [stems](./stems.md) · [engine-stem-paging](./engine-stem-paging.md) (partly built) | current |
| `src/htl/lyrics` — LRCLIB lookup, alignment to the vocal stem | 10 · 2.8k | — | **gap**. Whisper transcription is gone; LRCLIB + `lrcAlign.ts` replaced it |
| `src/htl/state` — settings, account sync, session snapshot, kit bank | 18 · 2.4k | [sync](./sync.md) | current |
| `src/components/social` | 23 · 2.3k | [social-layer](./social-layer.md) (★ CURRENT STATE block) | current state summarised; newer pieces have no page of their own |
| `src/htl/midi` — layer + device profiles | 10 · 1.9k | [control-surfaces](./control-surfaces.md) · [ddj-flx4](./ddj-flx4.md) | current; each FLX4 mapping marked hardware- or code-verified |
| `src/htl/debug` | 7 · 1.3k | — | small; Settings ▸ Debug |
| `src/htl/library` — Collection, playlists, playlist sync | 8 · 1.1k | [accounts](./accounts.md) · [sync](./sync.md) | current — ⚠ two live data-loss bugs in its history; read before touching `resync.ts` |
| `src/htl/account` — people, discover, activity | 6 · 1.1k | [social-layer](./social-layer.md) | summarised |
| `src/htl/media` — YouTube source + OAuth headers | 11 · 1.1k | README "How it works" | adequate |
| `src/htl/clock` — scheduler, deck clock, note repeat | 6 · 0.7k | [daw-layer](./daw-layer.md) | current |
| `src/htl/gamepad` | 3 · 0.4k | [control-surfaces](./control-surfaces.md) | button map only in a code comment |
| `src/htl/persistence`, `fingerprint`, `usage`, `replay`, `board`, `testing` | small | — | `usage` is a **gap** (see below) |
| `migrations/` — 41 D1 migrations (latest `0041`) | — | [DEPLOY](../DEPLOY.md) (how to apply; not all are additive) | schema itself undocumented |
| `scripts/` — 13 lab/harness folders + one-off scripts | 68 · 16.6k | [DEV](../DEV.md) (table of harnesses) | listed; several `clocklab` arranger harnesses not re-run since the prune |
| `engine/` — Rust DSP spike | 8 · 0.6k | — | **PARKED**; nothing uses it |

## Gaps — what no doc covers yet

Found by the 2026-12-07 pass, ranked by consequence:

- **The usage ledger** — `src/htl/usage`, `server/usageToken.ts`,
  `server/db/usage*.ts`, `server/usageReport.ts`, migrations 0030–0038. Every
  device reports seconds actually heard per track; the README's privacy section
  now says so, but the design (tokens, GPC handling, rights reporting) has no doc.
- **Track identification** — `server/identify/` (AcoustID fingerprint plus
  catalogue searches corroborated against MusicBrainz). Only a mention in
  accounts / analysis.
- **Playlist sync with outside services** — `src/htl/library/resync.ts`,
  `server/spotifyData.ts`, `server/tidalData.ts`. The rules are in
  [sync](./sync.md); the integrations are not.
- **Lyrics** — LRCLIB lookup (Worker, cached in D1) and alignment to the vocal
  stem.
- **The newer social pieces** — private accounts, follow requests, friend jams,
  push invites, the notification feed, presence. Summarised only.
- **Keyboard and gamepad references** — the full action list is `KEY_ACTIONS` in
  `keybinds.ts`; the gamepad button map is a code comment.
- Deliberately undocumented, as before: `src/styles`, each FX device's DSP (its
  file header is the doc), individual components.

## Code problems found during the pass

Written up in the docs named, **not fixed** — read from the code, not exercised:

1. **Room device ids are trusted as identity** (`server/room.ts`): a socket
   arriving with an existing device id replaces the old one (close 4004) without
   checking the account. → [security-handoff](./security-handoff.md)
2. **`POST /api/identify` can purge a community track**: anonymous, and the
   stay-down check acts on a client-supplied fingerprint not tied to the video.
   → [security-handoff](./security-handoff.md)
3. **Table-name collision**: `server/library.ts` (sound library, `/api/library`)
   and migration 0018 (Collection blob) both create `user_library` with different
   schemas. The sound library has had no client since the arranger was pruned.
   → [accounts](./accounts.md)
4. **Account deletion misses `follow_requests`** (`purgeAccount`).
   → [accounts](./accounts.md)

### A note on method

An inventory is only useful if it names **absence**, and absence matches no grep.
The way this list was built: enumerate the system from the *code* side —
directories, `/api/*` routes, D1 tables, storage keys — then ask, per item, which
document has ever heard of it. Reading the existing docs would never have
surfaced the lyrics subsystem or the usage ledger.

And rank by **consequence**, not size. The beatgrid was never the biggest gap; it
was the worst one, because SYNC, quantize, loops, auto-mix and phrase anchors all
inherit its errors.
