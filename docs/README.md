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

## The 2026-12-16 pass

After the sampler merge (PRs #18–#26) was merged and deployed, every doc that described the
sampler was brought up to date: GLBL is gone, any kit pad holds a track slice or an owned clip
(DECK / MIC / MASTER / IMPORT), each pad has a route (a deck, the master, or into a deck's chain),
the kit follows the account (`/api/kit`, migration 0042), and the pad's menu is the sample editor.
Touched: README, ROADMAP (plus the load stutter under known bugs), DEPLOY (the migration log is
behind the live schema), docs/fx-rack, audio-io, daw-layer §0, accounts, map, input-reference,
ddj-flx4, and this index. New: [ui-calm](./ui-calm.md).

## The inventory

Sizes are non-test files · lines.

| Area | Size | Doc | Status |
|---|---|---|---|
| `src/htl/audio` — engine, decks, FX devices, worklets | 64 · 20.1k | [fx-rack](./fx-rack.md) · [audio-io](./audio-io.md) | current; the **DSP of each device** is documented only in its own file header |
| `src/components` — the whole UI | 161 · 36.9k | [app-architecture](./app-architecture.md) (App.tsx decomposition) | **thin** — no doc covers the deck UI, the waveform, or the library panel as a whole |
| `src/styles` | 17 · 21.7k | [ui-calm](./ui-calm.md) (design reading + clutter checklist, 2026-12-15) | **thin**. Conventions live in the CSS comments |
| `server/` + `worker/` — resolver, accounts, room, social, identify, usage, admin | 76 · 16.7k (server) | [rooms-server](./rooms-server.md) · [accounts](./accounts.md) · [youtube-relay](./youtube-relay.md) · [security-handoff](./security-handoff.md) · [identify](./identify.md) · [usage-ledger](./usage-ledger.md) | current; see *Code problems found* below |
| `src/htl/automix` — auto-DJ, queue | 14 · 5.9k | [automix](./automix.md) · [automix-redesign](./automix-redesign.md) · [smart-fader](./smart-fader.md) | current |
| `src/htl/room` — session protocol + client | 30 · 5.1k | [shared-session](./shared-session.md) · [sync](./sync.md) | current (25 intent kinds + the `board` action registry) |
| `src/htl/studio` — the kit, bake, take looper, the song document | 23 · 4.6k | [daw-layer](./daw-layer.md) | the kit, bake and takes are current; the song engine is **PARKED** behind `DAW_LAYER` (`daw.ts`), not in the build |
| `src/App` — spine, 7 concern hooks, pure rule modules | 27 · 4.5k | [app-architecture](./app-architecture.md) · [deck-write-origin](./deck-write-origin.md) | current |
| `src/htl/analysis` — LOD pyramid, beatgrid, sections, key, palette | 12 · 3.4k | [analysis](./analysis.md) · [analysis-reversioning](./analysis-reversioning.md) | current (`ANALYSIS_VERSION` 10) |
| `src/htl/stems` — cache, separator worker, model registry, GPU queue | 12 · 3.1k | [stems](./stems.md) · [engine-stem-paging](./engine-stem-paging.md) (streaming pack + budget built; the pager is not, deferred 2026-12-16) | current |
| `src/htl/lyrics` — LRCLIB lookup, alignment to the vocal stem | 10 · 2.8k | [lyrics](./lyrics.md) | current (2026-12-07). Whisper is gone; LRCLIB + `lrcAlign.ts` replaced it |
| `src/htl/state` — settings, account sync, session snapshot, kit bank | 18 · 2.4k | [sync](./sync.md) | current |
| `src/components/social` | 23 · 2.3k | [people](./people.md) · [social-layer](./social-layer.md) (plan + ★ CURRENT STATE) | current (2026-12-07) |
| `src/htl/midi` — layer + device profiles | 10 · 1.9k | [control-surfaces](./control-surfaces.md) · [ddj-flx4](./ddj-flx4.md) | current; each FLX4 mapping marked hardware- or code-verified |
| `src/htl/debug` | 7 · 1.3k | — | small; Settings ▸ Debug |
| `src/htl/library` — Collection, playlists, playlist sync | 8 · 1.1k | [playlist-sync](./playlist-sync.md) · [sync](./sync.md) · [accounts](./accounts.md) | current — ⚠ two live data-loss bugs in its history; read [playlist-sync](./playlist-sync.md) before touching `resync.ts` |
| `src/htl/account` — people, discover, activity | 6 · 1.1k | [people](./people.md) | current |
| `src/htl/media` — YouTube source + OAuth headers | 11 · 1.1k | README "How it works" | adequate |
| `src/htl/clock` — scheduler, deck clock, note repeat | 6 · 0.7k | [daw-layer](./daw-layer.md) | current |
| `src/htl/gamepad` | 3 · 0.4k | [input-reference](./input-reference.md) · [control-surfaces](./control-surfaces.md) | current; full button map + every keyboard action |
| `src/htl/usage` — the listening-time meter | 2 · 0.3k | [usage-ledger](./usage-ledger.md) | current (server side too: tokens, reports, migrations 0030–0036) |
| `src/htl/persistence`, `fingerprint`, `replay`, `board`, `testing` | small | — | `fingerprint` is covered by [identify](./identify.md) |
| `migrations/` — 41 D1 migrations (latest `0042`, no `0038`; the remote log is behind the schema, see DEPLOY) | — | [DEPLOY](../DEPLOY.md) (how to apply; not all are additive) | schema itself undocumented |
| `scripts/` — 13 lab/harness folders + one-off scripts | 68 · 16.6k | [DEV](../DEV.md) (table of harnesses) | listed; several `clocklab` arranger harnesses not re-run since the prune |
| `engine/` — Rust DSP spike | 8 · 0.6k | — | **PARKED**; nothing uses it |

## Gaps — closed 2026-12-07

The gaps this pass found now have docs: [usage-ledger](./usage-ledger.md) (the
listening-time meter, play tokens, rights reports), [identify](./identify.md) (track
identity from fingerprint + catalogues), [playlist-sync](./playlist-sync.md) (Spotify /
TIDAL / YouTube playlists, and the two data-loss bugs), [lyrics](./lyrics.md) (LRCLIB +
alignment to the vocal stem), [people](./people.md) (accounts, follows, private
accounts, presence, invites, notifications, Discover) and
[input-reference](./input-reference.md) (every keyboard action, the gamepad map).

Still deliberately undocumented: `src/styles`, each FX device's DSP (its file header is
the doc), individual components.

## Code problems found during the pass

Read from the code, not exercised. **Fixed 2026-12-07**, each with a test (details in
[security-handoff](./security-handoff.md) ▸ *Fixed 2026-12-07*):

- Room device ids trusted as identity — another account can no longer replace a
  socket or take a seat under a leaked device id (`server/room.ts`).
- `/api/identify` trusted a client fingerprint — the server now fingerprints its own
  R2 copy (2026-12-09, [identify](./identify.md)).
- `/api/identify` could purge a track on a client fingerprint — deletion now needs a
  server-corroborated identity; plus a per-IP cap.
- The sound library's table collided with the Collection blob's (`user_sounds` now).
- Account deletion missed `follow_requests` (and sounds, bug-report links).
- Private accounts' sets and follower lists were public (`userByHandle`).
- Suspended / banned accounts could still use rooms (`sessionUser`).
- A block left follow requests that, approved, re-made the follow.
- Anonymous lyrics writes could overwrite kept answers (`force=1`) or out-version
  every real client (`ver` ≤ 100).
- Session-received lyrics were stamped as current on the guest.
- `isTakenDown`'s fallback ignored a lifted takedown.
- Gamepad buttons sent presses only, so an L3 CUE preview never ended (2026-12-08).
- An admin's record label was stored as the engine's, so a later automatic pass could
  replace it (2026-12-08).
- Discover's "Newest" was re-sorted by relationship; it keeps the server's order now
  (2026-12-08).
- One-click playlist import (and re-sync) filed "none"-confidence matches the Sync tab
  leaves unticked; they count as missing now and offer review (2026-12-08).
- A second tab signing in/out left this tab's play tokens stale until the next day; a
  token rejection now drops them (2026-12-08).
- Security sweep (2026-12-08): anonymous `GET /api/features` could write another
  recording's BPM/key onto any video; and no API route refused cross-site writes beyond
  `SameSite=Lax`. Both fixed ([security-handoff](./security-handoff.md)).
- The public community pool listed any video anyone fetched (an anonymous script
  included). Since 2026-12-09 (operator's call) a video is listed only after a
  token-checked play of ≥ 30 s; it is still cached on fetch.
- Stale comments named in the docs (App.tsx, CaptionBar, lyrics convergence, playlist
  import, TIDAL, accounts, usage report) corrected (2026-12-08).

**Still open — need a decision, not just a fix:** none. The seven open questions (pool
listing, fingerprints, compaction, ledger scope, anonymous seats, reporting, knock
notifications) were decided by the operator on 2026-12-09; each decision is
recorded where it applies (identify, security-handoff, usage-ledger, people).

### A note on method

An inventory is only useful if it names **absence**, and absence matches no grep.
The way this list was built: enumerate the system from the *code* side —
directories, `/api/*` routes, D1 tables, storage keys — then ask, per item, which
document has ever heard of it. Reading the existing docs would never have
surfaced the lyrics subsystem or the usage ledger.

And rank by **consequence**, not size. The beatgrid was never the biggest gap; it
was the worst one, because SYNC, quantize, loops, auto-mix and phrase anchors all
inherit its errors.
