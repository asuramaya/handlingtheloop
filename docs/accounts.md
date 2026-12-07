# Accounts, connections, and the library

`server/accounts.ts` (1.2k lines as of 2026-12-07) plus `src/htl/library/`. The settings/bank half
of account sync is in [sync.md](./sync.md); this is identity, connected services,
and the one store that is not a settings blob.

## The posture

**Signed out, the app is whole.** Everything works locally; nothing leaves the
browser. Signing in adds *continuity* (your setup follows you) and *society*
(sessions, profiles, the community pool) — it is not a gate on the product.

`accounts.ts` owns every `/api/auth/*` and `/api/me/*` route and returns `null` for
anything it does not own, so the main router continues. It needs D1, Google web
OAuth credentials, and `TOKEN_ENC_KEY`.

## Two different OAuth flows, on purpose

| | Used for | Why |
|---|---|---|
| **device-code** (`oauth.ts`) | YouTube playback identity | it is the *TV* client. You type a short code at google.com/device; no redirect, works from a deck with no keyboard |
| **web redirect** (`googleAuth`, `spotifyAuth`, `tidalAuth`) | signing in, connecting catalogues | ordinary browser flow; Tidal is PKCE |

*(Corrected 2026-12-07.)* Only the **device-code YouTube token** lives in the
user's browser and is forwarded per request (`x-htl-yt-token`, read by `readAuth` in
`worker/shared.ts`). The **web-redirect connections** (Google, Spotify, Tidal) are
stored server-side in the D1 `connections` table, AES-GCM-encrypted with
`TOKEN_ENC_KEY` (`server/db/connections.ts`, `server/crypto.ts`). Refresh is handled by
`connections.ts` (`getValidToken`/`getValidConnection`), which is the only place that
should decide a token is still good.

Spotify and Tidal are **catalogue-only** — DRM means we can never decode their
audio. They contribute metadata and playlists, which resolve to a YouTube id for
playback. That asymmetry is the whole reason the library needs an identity
function.

## The library, and why identity is hard

A track reaches the Collection from a bare id, a pasted URL, a search hit, or an
unresolved Spotify/Tidal row. Comparing raw `videoId` strings **double-adds** the
same recording — or worse, **collapses two distinct catalogue tracks** that both
carry an empty `videoId` until they resolve.

`identity.ts` gives one answer: `trackKey` = a real videoId if there is one, else
ISRC → `provider:id` → a normalized `artist|title`, as the prefixed strings `yt:…`,
`isrc:…`, `<provider>:…`, `q:…`. **One identity function across the whole library** —
every surface that dedupes must call it rather than reimplement it.

A second, looser layer sits above it (2026-11-10): `songIdentity.ts` answers "are these
two *uploads* the same song?" — `songKey` (version-blind) and `recordingKey` (keeps
remix/live/sped-up apart, merges clean/explicit/remaster) — and ranks versions
(explicit first, then Topic / official audio). Lists fold duplicate uploads into the
best version with a `+N` mark; it is display only, and `trackKey` is still the
library's identity.

`canonicalVideoId` preserves case. YouTube ids are case-sensitive base64url;
lowercasing corrupts them. That is a one-line rule that has cost real bugs
elsewhere.

### Re-syncing a fuzzy playlist

`resync.ts` follows each song by its **source** identity, not by whichever YouTube
video it happened to match. A re-match drifts to a different video across runs, and
keying on that video is what accreted duplicates forever.

Since 2026-11-26 every import goes through one path (`fileImport`), source maps hold
`trackKey`s (older bare-videoId maps are normalised on first re-sync), a removal the
re-sync would make is shown and asked, a song the user removed is marked `SKIP_MATCH`
so it is not re-added, and a once-a-day automatic refresh adds only. A playlist sent
*to* a service remembers it (`pushedTo`) and later sends add only what is new.

### The sync leg, and its scars

The Collection + playlists ride the same last-write-wins blob contract as settings,
on `/api/me/library` with a bigger cap. It has produced **two live data-loss bugs**,
both of the same shape: a re-sync pruned local rows against a **page-capped read**
of the remote, so anything past the cap looked deleted and was removed.

> The caps are safe *now* but not *solved*. Before touching `resync.ts`, read its
> header and the tests in `resync.test.ts`. The rule that keeps it safe: **never
> prune against a partial read.** If you cannot prove you saw everything, do not
> delete anything.

## The sound library (`/api/library`, 2026-12-01)

`server/library.ts`: an account's saved sounds for the kit pads, stored as
**references** (videoId + start/end ≤ 30 s + stems + printed FX + tempo + tags), never
audio — each device derives the audio from its own copy of the track, so a sound plays
in a room the way a kit pad does. GET/POST `/api/library`, PATCH/DELETE
`/api/library/:id`; session-derived actor, every query scoped `AND user_id = ?`,
2,000 sounds per account. It is routed from `worker/index.ts`, not `accounts.ts`.

> ⚠ **Known defect, found 2026-12-07 while documenting (not fixed here).** The sound
> library's `ensureLibrary` creates a table named **`user_library`** — the same name as
> the Collection blob table (migration `0018`, `server/db/userdata.ts`), with an
> incompatible schema (`id, user_id, name, source_json, …` vs
> `user_id PK, data, updated_at`). On a database where 0018 exists, its
> `CREATE TABLE IF NOT EXISTS` is a no-op and the following
> `CREATE INDEX … ON user_library(user_id, created_at)` fails (no such column), so
> `/api/library` cannot work there; on a fresh database where `/api/library` runs first,
> `/api/me/library` breaks instead. `server/library.sqlite.test.ts` uses a fresh database
> and does not cover the coexistence. Not verified against production.

## Privacy surface

The social features carry real obligations and they are implemented, not aspirational:
account deletion cascades (`/api/me/delete` → `purgeAccount` in `server/db/account.ts`,
plus the R2 keys it returns), blocks, private accounts with follow requests
(migration 0021), presence limited to friends and hideable, freed handles held 30 days
(`reserved_handles`, 0022), moderation and takedown routes (on the separate
Access-gated admin Worker), and a Workers-AI gate on avatar and profile writes that
fails open (`server/moderation.ts`). The deletion cascade does **not** clear
`follow_requests` rows (as of 2026-12-07). See
[security-handoff.md](./security-handoff.md), re-walked 2026-12-07.
