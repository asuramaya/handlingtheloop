# Playlist sync with outside services

Importing, re-syncing and sending playlists between the library and YouTube, Spotify and
TIDAL. As of 2026-12-07.

The **rules** (budgets, `truncated`, removals asked, the daily refresh) are in
[sync.md §1b](./sync.md#1b-reading-a-provider-playlist--the-third-pipe). Identity (`trackKey`,
`songIdentity`) and where OAuth tokens live are in [accounts.md](./accounts.md). This file is
the integration: which code runs, which token it uses, how a Spotify/TIDAL song becomes a
YouTube video, and the two bugs that deleted people's playlists.

**Before touching `resync.ts`**, read *The two data-loss bugs* below, the header of
`src/htl/library/resync.ts`, and `resync.test.ts`.

## Why it is shaped like this

Spotify and TIDAL are catalogue-only (DRM), so every song from them has to become a
**YouTube video** before it can play. That match is a fuzzy search. Run it again and it can
return a different video for the same song. Everything in `resync.ts` follows from that one
fact: a playlist has to remember each song by its **source** identity, never by the video it
happened to match.

## What runs where

| | |
|---|---|
| `src/components/lib/useLibraryImport.ts` | the engine: `fileImport` (the one way into the library), `importServicePlaylist`, `resyncPlaylist`, `resyncAll`, `ingestPlaylist` (YouTube). Does the network calls and applies the results |
| `src/htl/library/resync.ts` | the decisions, as pure functions: `sourceTrackKey`, `resyncNeedsMatch`, `reconcileResync`, `reconcileYouTubeResync`, `normalizeSourceMatch`, `SKIP_MATCH` / `withoutSkipped` / `keepSkips` / `markSkipped`, `holdRemovals` |
| `src/htl/library/types.ts` | `Playlist.sourceListId / sourceService / sourceMatch / lastSynced / missing / pushedTo` |
| `src/htl/library/useLibrary.ts` | `removeFromPlaylist(…, { byUser })` writes the `SKIP_MATCH` marker; `markSynced`, `setSourceMatch`, `linkSource` / `unlinkSource` |
| `src/htl/library/playlistKeys.ts` | the legacy migration from videoId membership to `trackKey` membership (it detects the old shape, so it runs at every ingest point, local load and remote adopt alike) |
| `src/components/LibraryPanel.tsx` | the sidebar: ⇄ per playlist, Sync all, the daily refresh, the remove-confirmation dialog |
| `src/components/SyncPanel.tsx` | the Sync tab: reviewed import (confidence badges, per-row re-search), sending a playlist *to* a service |
| `src/htl/account/index.ts` | client calls for `/api/sync/*` (`postJson`, with the 2-minute ceiling), `friendlySyncError` |
| `server/sync.ts` | `readSource`, `matchTracks`, `searchDest`, `createDestPlaylist`, `addToDestPlaylist` |
| `server/match.ts` | scoring a candidate against a source track; confidence tiers |
| `server/spotifyData.ts` · `server/tidalData.ts` · `server/ytdata.ts` · `server/innertube.ts` | the provider readers and writers |
| `server/connections.ts` | `getValidToken` / `getValidConnection`: decrypts a connection from D1, refreshes it a minute before it expires |

## Which token each path uses

There are two YouTube identities (see accounts.md), and playlist sync uses both:

| Request | Handler | Token |
|---|---|---|
| `GET /api/me/spotify/playlists`, `/api/me/tidal/playlists` | `server/accounts.ts` | D1 connection (`spotify` / `tidal`) |
| `GET /api/me/playlists` (my YouTube lists) | `server/accounts.ts`, else `worker/routes/catalog.ts` | D1 `google` connection if signed in, else the device-code token header |
| `GET /api/playlist?list=` (YouTube import **and YouTube re-sync**) | `server/accounts.ts` → `fetchPlaylistData` (Data API); falls through to `catalog.ts` → innertube `fetchPlaylist` | D1 `google` connection; without one, the device-code token or nothing (public lists) |
| `POST /api/sync/source` · `match` · `search` · `create` · `add` | `worker/routes/sync.ts` → `server/sync.ts` | D1 connection for the provider (YouTube = `google`); htl session required |

`worker/index.ts` tries `handleAccountRoute` first, which is why `/api/playlist` appears
twice. Writing to YouTube needs the full `youtube` scope. Sign-in grants only `youtube.readonly`,
so `create`/`add` throw `YouTubeWriteRequired`. The top-level catch in `worker/index.ts` turns that
into a 403, and the Sync tab offers `/api/auth/google/start?write=1`.

## Import

Three entry points, one exit. **`fileImport`** (2026-11-26) is the only way a playlist lands
in the library. It reuses a playlist with the same `sourceListId`, or an *unlinked* playlist of
the same service with the same cleaned name, and never one linked to a different source.
Generic names such as "Playlist" used to merge unrelated lists. It writes the source map and
stamps `lastSynced` / `missing`.

- **One-click** (sidebar row, `importServicePlaylist`): `syncReadSource` → `matchTracksToYouTube`
  in slices of 15 → `fileImport`. Unmatched songs are counted and a review is offered.
- **Reviewed** (Sync tab): the same read and match. The user ticks/re-searches rows, and the
  result goes through `fileImport`. Reviewing a playlist that is already imported starts from
  what is in it: no new search for songs that are already matched, and removed songs start unticked.
- **YouTube** (`ingestPlaylist`): `fetchPlaylist` → each video is its own source track
  (`youTubeSource`) → `fileImport`.

## Matching a song to a YouTube video

`server/sync.ts matchTracks`, per source track:

1. `cleanQuery`: `artist title` with brackets and noise words ("official", "lyrics", "feat.",
   "remaster", …) stripped.
2. Five candidates from the **free innertube search** (`searchYouTube`, injected by the
   worker). The Data API's `search.list` costs 100 quota units and is avoided on purpose.
   Toward Spotify/TIDAL the user's token searches those catalogues instead.
3. `match.ts rank`: Jaccard token overlap, title 0.65 / artist 0.35; × (0.7 + 0.3·duration
   agreement, zero at ≥20 s apart); × 0.6 for each variant marker the candidate has and the
   source lacks (live, remix, cover, sped up, …). Tiers: high ≥ 0.7, medium ≥ 0.45, low ≥ 0.25.

ISRC is carried as an identity anchor (`sourceTrackKey` prefers it) but **cannot be searched
on YouTube**, so the match is always fuzzy. Limits: the client sends 15 tracks per request,
the server refuses more than 100 (`MAX_MATCH_TRACKS`, each track is a subrequest), and it runs
6 searches at once.

## The source map

`Playlist.sourceMatch`: **source key → `trackKey`** of the video it brought in.

- Keys come from `sourceTrackKey` → `trackKey`: ISRC → `spotify:id` → normalised
  `artist|title`. TIDAL's id is not kept; ISRC carries TIDAL songs. YouTube keys are `yt:ID`.
- Values must be in the **same id space as membership** (`trackKey`, `yt:ID`). Imports before
  2026-11-26 wrote bare videoIds, so the first re-sync carried nothing, re-matched the whole list
  and added duplicates. `normalizeSourceMatch` fixes stored maps when they are read.
- `SKIP_MATCH` (`"skip:"`) as a value means the user removed that song. `removeFromPlaylist(…, {byUser:
  true})` writes it (from the playlist row's remove, or unticking in review). Re-sync filters those songs
  out (`withoutSkipped`) and carries the markers forward (`keepSkips`). Without it, a bad match
  came back on every re-sync (operator, 2026-11-26).

## Re-sync

`resyncPlaylist(pl, { auto })`:

1. Read the source. YouTube: `fetchPlaylist`. Spotify/TIDAL: `syncReadSource`. **An empty read
   returns early and changes nothing** ("kept your local copy"). See bug 1.
2. Spotify/TIDAL only: `resyncNeedsMatch` re-matches only songs with no live video in the map.
   A carried song keeps its exact video.
3. `reconcileResync` / `reconcileYouTubeResync` → `{ newMap, addIds, removeIds }`. Guarantees
   (each one is tested): no duplicate when a song re-matches; never prune a track added by hand
   (it is not in the map); a match miss in this run is not a removal; a song that re-matched to a new video
   drops the old one; **`truncated` → `removeIds: []`, and the unseen keys are kept**.
4. `settleRemovals`: a manual run **asks** (`confirmRemoval` lists up to 8 names. Declining keeps
   them as the user's own, and closing the library counts as declining). An automatic run never removes:
   `holdRemovals` keeps the dropped songs in the map so the next manual ⇄ asks about them.
5. Add, remove, store `keepSkips(map)`, `markSynced`, and report `+N · removed · held · kept ·
   N had no YouTube match`.

**Daily refresh** (`LibraryPanel.tsx`, verified): once per page load, the first time the library
opens while signed in, linked playlists whose service is connected and that have not synced in
24 h, oldest first, **at most 6**, one at a time, `auto: true`. It stops at the first failure,
because a throttled or signed-out provider would fail every playlist the same way.

**2-minute timeout** (verified, with one caveat): `SYNC_TIMEOUT_MS = 120_000` in
`src/htl/account/index.ts` is an `AbortSignal.timeout` on **`postJson`**, so it covers only the
`/api/sync/*` calls. YouTube re-sync reads through `fetchPlaylist` (`src/htl/media/api.ts`), which has
no timeout, and neither do the Spotify/TIDAL playlist-list fetches. Inside the Worker every
Spotify/TIDAL request has 8 s. TIDAL retries 429/503 up to 4 times (Retry-After, capped at 4 s).

## Sending a playlist out

The Sync tab with Library as the source. `pushedTo[service]` remembers the target playlist and the
`trackKey`s already sent, and it is saved chunk by chunk. Sending again adds only what is new to the
same playlist, and a run cut off by YouTube's quota resumes where it stopped. The Data API gives
the whole app 10,000 units a day at 50 per insert, so the tab warns above 150 inserts
(`YT_DAILY_SAFE`). Destination playlists are created private ("Synced via handlingtheloop.com").
The Collection is not a playlist and is always sent as a one-off copy.

## The two data-loss bugs

Both shipped and both deleted real tracks. They had the same cause: **the re-sync took a
read that came back incomplete as the full source and pruned against it.** (accounts.md files
them under the account-sync leg. They were in the provider re-sync, not in the `/api/me/library` blob.)

1. **Empty read wiped the playlist**, fixed in `55286eb` (2026-07-11). YouTube re-sync pruned every
   local track missing from the new read, with no guard. A private, deleted or region-blocked
   list comes back as a 200 with `tracks: []`, so a curated playlist was emptied.
   Fix: an empty read changes nothing (`keptLocal()`). The same commit added `sourceMatch`,
   because Spotify/TIDAL re-sync was keyed on the matched videoId and gained duplicates forever.
2. **Page-capped read truncated playlists to ~200 tracks**, fixed in `749454e` (2026-07-11). The
   signed-in path (`fetchPlaylistData`) stopped at `MAX_ITEM_PAGES = 4` and the public path
   read one page. A re-sync then deleted everything past the cap, on every ⇄, silently.
   The TIDAL path had the same flaw behind its 60-page guard and was caught in review the same day
   (`1913cd7`). Fix: every reader reports `truncated`, and a truncated read adds but prunes nothing.
   The budgets were raised later (`f4f9c28`; now 12 pages / 9 s and 12 continuations / 8 s), and
   `36801eb` added tests for the flags in both directions. They are mutation-checked.

**What not to do:**

- **Never prune against a read you cannot prove is complete.** Empty and short reads are
  failures, not answers. If you add a reader, it must report `truncated`, and that flag must fail
  closed: a false "truncated" skips one prune, a false "complete" deletes data.
- **Don't take a declared item count as evidence of truncation either** (`63579ac`). YouTube counts
  unavailable videos, so a 13-item list returns 10 with no continuation. Treating that as short
  marks the playlist truncated forever, so a removal never propagates (`playlistTruncated()` in
  `innertube.ts` enforces this).
- **Don't key anything on the matched videoId**, and don't compare across id spaces (bare
  videoId against `yt:ID`). The reconciler compares strings and cannot notice a mismatch.
- **Don't remove without asking, and never in an automatic run.**
- Keep decisions in `resync.ts`, pure and tested. Writing tests for the extraction found a real
  bug on day one (`1913cd7`: a song that re-matched left its old video behind).

## Known limits and loose ends (as of 2026-12-07)

- **One-click import accepts any best match**, even confidence `none`
  (`matchTracksToYouTube` checks only `r.best && kind === "video"`). The Sync tab leaves `none`
  unticked by default. Only songs with no candidate at all count as "missing".
- **Spotify reads have no page cap and no `truncated`** (`getSpotifyPlaylistTracks` follows `next`
  to the end). That is complete or it throws, which fails closed. A very long list would run out of
  Worker subrequests or the 2-minute client ceiling and fail outright. This was not exercised.
- `readSource` drops `truncated` for a **YouTube** source (`server/sync.ts`). Harmless today because
  YouTube re-sync reads through `/api/playlist`, but it is a trap if that path changes.
- Stale comments in `useLibraryImport.ts`: the block above `settleRemovals` says matched
  (Spotify/TIDAL) playlists are never pruned, and the YouTube branch describes the old 4-page /
  single-page caps. Both are out of date. The code does prune (after asking), and the caps are those
  in sync.md.
- `server/tidalData.ts` still says its endpoints are unverified against live TIDAL ("env-gated
  off until then"). It works in production (the 2026-11-26 commits came from production TIDAL
  screenshots), but the header was never updated. TIDAL is pinned to `countryCode=US`.
- sync.md's pointer `htl-library-sync-dedupe` matched nothing in the repo or git history (fixed
  2026-12-07: it points here now).
