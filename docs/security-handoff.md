# Security Handoff — xxit / Handling The Loop

> **Re-verified 2026-12-07** against the code only (no production probes, no dashboard,
> no network). The block below records each open item's status and two NEW findings —
> both **fixed the same day** (commit `577bcb4`), along with the further findings listed
> under *Fixed 2026-12-07*.
> "Resolved" means the code that makes it so was read; "unverifiable" means the answer
> lives in production config or secrets this pass could not see. The 2026-09-01 and
> 2026-09-09 passes below stand as dated history.

## 2026-12-07 PASS

**Open items, re-checked:**

| item (where it was raised) | status | evidence |
|---|---|---|
| `INTERNAL_SECRET` owed (09-01, 09-09 §1) | **set in production 2026-12-09** (random 32 bytes, piped straight into `wrangler secret put`; the bridge was confirmed live: `/internal/presence` 200 after the switch). A stray secret whose NAME was a pasted key value was deleted from the dashboard the same day (the API cannot delete a name containing `+`). The code fallback to `TOKEN_ENC_KEY` remains for unset environments. Earlier status: | `worker/index.ts` `internalSecret()` and the `DjRoom` constructor still fall back to `TOKEN_ENC_KEY` when `INTERNAL_SECRET` is unset. Whether it is set is a secret, not visible from the repo. The guard still fails closed and compares in constant time. |
| Bridge origin pinned from the connect URL (09-01) | **resolved in config** | `wrangler.jsonc` now has a `vars` block with `PUBLIC_ORIGIN = https://handlingtheloop.com` (non-secret; also `SITE_HOST`), and the DO prefers it over the captured origin. The 09-01 line "`wrangler.jsonc` carries no `vars` block" is no longer true. |
| Drop `user_cookies` (06-22 "remaining", 09-01) | **resolved in code; applied-in-prod unverifiable** | Migration `0027_drop_user_cookies.sql` exists; no route or query references the table (only a comment in `server/db/admin.ts`). Whether `d1 migrations apply --remote` has run is not visible here. |
| Pasted-cookie path (Tier 3) | **resolved** | No `x-htl-yt-cookie` reader; `readAuth` reads only visitor data, PO token and the device-code access token. |
| Tier-1 re-walk over post-July code (09-01) | **done 2026-09-09, partly re-walked again here** | New since: `/api/library` (sound library), `device-set`, `guest-invite`, `jam=@handle`, `chat-followers`, the stay-down purge. Results below. |
| Relay Access + rotation posture in live config (09-01) | **unverifiable** | Code: `makeRelayFetch` sends `CF-Access-Client-Id/Secret` when both secrets are set and reports an Access rejection distinctly. Whether the Access app and token are live is dashboard state. |
| ORT self-hosted real-browser stem smoke (06-22 Tier 3) | **unverifiable** | No record of the smoke in the repo. CSP `script-src` is `'self' 'wasm-unsafe-eval' blob:` — no external script origin (`server/security.ts`). |
| `DEV_AUTH` fail-open (06-22 "remaining") | **still open, still unreachable in prod** (2026-12-09: `wrangler secret list` confirms no `DEV_LOGIN` in production) | `server/api.ts` is imported only by `vite.config.ts`; no file under `worker/` imports it. `/api/auth/dev` in `accounts.ts` is a separate shortcut that exists only when `DEV_LOGIN` is set; `wrangler.jsonc` does not set it. |
| No state-changing GETs (Tier 3) | **swept 2026-12-08; one finding, fixed** | Every route in the public and admin Workers was read. Every cookie-authenticated mutation is method-gated. The exception was anonymous `GET /api/features?isrc=&v=`, which wrote any recording's BPM/key (and `ref_*`) onto any video's row; it now stores only pairings the server made (`videosForIsrc`; `worker/routes/features.sqlite.test.ts`). Remaining GET writes are caches (`ensure*`, art, ISRC→video memo, OAuth token refresh) — and one design question: a cold `GET /api/audio` listed the video in the public community pool — decided 2026-12-09: listing now waits for a counted play (≥ 30 s, token-checked; `ensureCommunityListed` / `markCommunityListed` in `server/db/community.ts`, test `server/db/communityListed.sqlite.test.ts`). OAuth callbacks (Google, Spotify, TIDAL) all check `state`. |
| Admin isolation (09-09 §2) | **holds for routes; one claim corrected** | `server/admin.ts` is imported only by `worker/admin.ts`, and `handleAdmin` calls `verifyAccess` before any route. But "every moderation function has exactly ONE caller" is no longer true: `deleteCommunityTrack` is also called by the public Worker's identify route (stay-down, below). `server/db.ts` re-exports the admin DB modules, so their code is reachable from the public bundle's import graph; only `server/admin.ts` (the handlers) is excluded. |

**New since September, read and sound:** `/api/library` (session actor; every query
`AND user_id = ?`; validated, size-bounded input); `device-set` (both sockets must carry
the same Worker-stamped `acct`); `guest-invite` (host-only, code shape checked, arrivals
still knock); `jam=@handle` (mutual follow and no block either way, checked in the
Worker before the upgrade); `chat-followers` (uses the Worker-stamped `fol` flag);
public listen now refuses a blocked viewer (403).

**NEW FINDING A — device ids are trusted as identity inside the room (FIXED 2026-12-07,
`577bcb4`; read from code, not exercised).** `DjRoom.fetch` closes every existing socket that carries the
connecting `device` id (close 4004, terminal on the client) without checking that the
new connection is the same account, and `grants` / `approved` / `banned` are keyed by
that client-chosen id. Device ids are not secret by design, and the crowd receives
them: every relayed `intent` carries `from`, and every chat line carries `dev`. So:
(1) an anonymous public listener who learns the host's device id can connect with it
and knock the host's tab offline (the host's own anchor grace then runs); (2) anyone
holding the session's invite code who learns an approved guest's device id can enter
without knocking and with that guest's control grant. It cannot make anyone a host —
`host` comes from the Worker and `isHostDevice` reads the socket's own attachment.
**Fix as built:** the room records the first Worker-stamped `acct` seen under each device
id (`owners`, persisted, bounded at 512). Where there is something to take — an open
socket, an approval, a grant, the anchor or its handover grace — a connection from any
other account is refused before it can replace a socket (terminal close 4001, "device in
use"). An id with nothing held on it stays free, so signing out on the same browser
still gets back in. The anonymous residual is **CLOSED 2026-12-09**
(operator decision): each tab sends a random **seat key** (`sk`, `src/htl/room/client.ts`
`seatKey`) on connect. It is never relayed, and the room keeps only its SHA-256
(`sk:<hash>`, `Attachment.who`) in place of the account, so an anonymous guest's seat is
held as firmly as a signed-in one. The key rides in the upgrade URL (a browser
WebSocket cannot set headers), so it appears in Cloudflare's own request logs, which only
the operator can read; nothing in the app logs it. Bans of anonymous devices stay
best-effort: a banned guest can return under a fresh id and key. Tests: `server/room.test.ts` "DjRoom device
ids belong to accounts".

**NEW FINDING B — a client-supplied fingerprint can trigger the stay-down purge (FIXED
2026-12-07, `577bcb4`; read from code, not exercised).** `POST /api/identify` (`worker/routes/catalog.ts`) is
anonymous and accepts `fingerprint` + `duration` from the client. If AcoustID matches
that fingerprint to an ISRC under an active takedown, the route deletes the community
row and the R2 audio for the *submitted* `videoId`. Nothing ties the fingerprint to that
video's audio, so a client can attribute any not-yet-fingerprinted pool track to a
taken-down recording and purge it (and write a wrong ISRC into `track_identity`, which
the usage ledger reads). Bounded by the global `RL_ACOUSTID` budget and by "fingerprint
tried once per track". **Fix as built:** the route deletes only when
`corroboratedIsrc(verdict)` (`server/identify/engine.ts`) names the stored ISRC — a
catalogue or MusicBrainz, queried by the server with the stored upload title, agreed. A
fingerprint-only match is not deleted; `/api/audio` still refuses to serve it (451), and
`/api/ident/run` re-identifies from server data. The route also gained a per-IP cap
(`RL_WRITE`, key `ident:<ip>`) ahead of the global budget. The residual (a forged
fingerprint could still *label* a never-fingerprinted track) is **CLOSED 2026-12-09**
by operator decision: the server fingerprints its own R2 copy (`server/fingerprint/`,
symphonia MP4/AAC decode in wasm) and ignores any client fingerprint. See
[identify](./identify.md).

**Also noted (not security, a correctness defect; FIXED 2026-12-07):** `server/library.ts`
created a table named `user_library` that collided with the Collection blob table of the
same name (migration 0018). It is `user_sounds` now — see [accounts.md](./accounts.md).

**Fixed 2026-12-07 — further findings from the same day's doc pass:**

| finding | fix | test |
|---|---|---|
| A private account's sets and follower/following lists were public: `userByHandle` never selected `private` (nor `hide_presence`, `status`), so every handle-keyed gate read "not private" | the columns are selected | `server/db/identity.sqlite.test.ts` |
| A suspended / banned account could still open a room, `jam=`, sync playlists: the Worker's `sessionUser` skipped the status check `currentUser` keeps | `sessionUser` treats it as signed out | `worker/sessionUser.sqlite.test.ts` |
| A block left pending follow requests, and approving one re-made the follow the block removed | `blockUser` clears requests both ways; `approveFollowRequest` refuses across a block | `server/db/social.sqlite.test.ts` |
| Account deletion left `follow_requests` (both directions) and the user's sounds; bug reports kept the account id | cleared / unlinked in `purgeAccount` | `server/db/account.sqlite.test.ts` (every migration applied) |
| `GET /api/lyrics/lookup?force=1` with any names overwrote the kept answer for a video, anonymously | a forced re-ask under other names is answered but not stored; same names may refresh | `server/lyricsLookup.sqlite.test.ts` |
| `POST /api/lyrics` accepted `ver` up to 100, outranking every real client's row for good | capped at `MAX_LYRICS_VER` = the client's `LYRICS_VER` | `worker/routes/lyricsVer.test.ts` |
| `isTakenDown`'s fallback query ignored `lifted_at`, reviving a lifted takedown when the identity join errored | the fallback honours `lifted_at` (older DBs without it fall back once more) | — |
| (2026-12-08) No CSRF check beyond `SameSite=Lax`: a sibling subdomain (same-site) could POST with the session, and JSON routes parse `text/plain` bodies a form can send. The admin Worker likewise relied on the Access cookie's dashboard-set SameSite | `crossSiteWrite` (`server/security.ts`) refuses a non-GET whose `Origin` (or, without one, `Sec-Fetch-Site`) is another origin, in both Workers; `APP_HOST`, `SITE_HOST` and `WS_ALLOWED_ORIGINS` stay allowed on the public one. Requests with neither header (non-browser) pass | `server/csrf.test.ts`; checked live against local wrangler and the LAN proxy |
| (2026-12-08) `GET /api/features` stored caller-chosen ISRC facts on any video | stores only server-made pairings | `worker/routes/features.sqlite.test.ts` |

---

> **Re-verified 2026-09-01** (metron). The June/July passes below stand; this header
> records what the September pass actually checked, what it changed, and — the part that
> matters — what it did NOT check, so nobody reads a partial pass as a clean bill.

## 2026-09-01 PASS

**Checked, with evidence:**

- **Secrets, on a now-PUBLIC repo.** Full-history scan for key-shaped literals (Google API
  keys, GitHub tokens, PEM blocks, Slack tokens, `*_SECRET=` assignments): **nothing.** The
  one hit is `AIzaSy…`, YouTube's public InnerTube web key, and it is no longer in the tree
  at all. `wrangler.jsonc` carries no `vars` block, so no config literal ships either.
  `.dev.vars` is ignored and only `.dev.vars.example` is tracked.
- **`/api/me/settings` and `/api/me/library`** (the blobs the preset/chain banks now ride):
  actor from the session, never from the body; method-gated; size-capped (256 KB / 2 MB →
  413). No id is accepted from the client, so there is no IDOR to have.
- **The crowdsourced pool** (`/api/analysis`, `/api/stems`): anonymous by design, but
  rate-limited, numerically clamped, length-bounded, magic-byte-checked on upload, and served
  back under a fixed Content-Type. Sound.

**Changed this pass** (`server/room.ts`, `worker/index.ts`, `worker/shared.ts`, migration 0027):

- **The DO→Worker internal bridge was carrying the at-rest encryption key in a request
  header.** `/internal/notify` and `/internal/presence` authenticated with `TOKEN_ENC_KEY`
  — the key that encrypts OAuth tokens in D1 — so every @mention and every presence drop put
  it in a header, where anything that logs headers logs it. It now prefers a dedicated
  `INTERNAL_SECRET`, falling back to the old key so existing deployments keep working.
  **Owed: `wrangler secret put INTERNAL_SECRET`.**
- **The compare was `!==`** on a secret. It is constant-time now. Small window, four-line fix.
- **The bridge's target origin was captured from the connect URL and pinned in DO storage.**
  A request URL's host comes from the Host header; Cloudflare only routes hostnames it owns
  to this Worker, so a forged one does not arrive — but that is a claim about the edge's
  routing table, not about this code, and one write pins it forever. `PUBLIC_ORIGIN` removes
  the question where it is set; the connect URL stays the fallback. Both behaviours are
  asserted in `server/room.test.ts`.
- **`user_cookies` (migration 0006) is dropped** (migration 0027, **not yet applied** — a
  production schema change is the operator's call). The streaming-cookie path was removed in
  June; an empty table shaped like a credential store is an invitation, not a leftover.

**NOT checked, and still owed:** the Tier-1 authorization sweep has not been re-walked
against the ~2 months of social/moderation/notification code written since July, and the
relay's Access + rotation posture has not been re-verified in the live config. The
pasted-cookie path is confirmed dead end-to-end.

**Audience:** a security-focused agent picking up where the engine/audio agent left off.
**Date:** 2026-06-22. **History:** the FIRST pass was *grounded but shallow* (greps + spot-reads). A SECOND pass (also 2026-06-22) deep-read the whole credential + authz surface and **verified it clean** — see the "2026-06-22 DEEP AUDIT" block below, which supersedes the original Tier-1 worry.

This app is a serverless DJ web app on Cloudflare (Worker + R2 + D1 + Durable Objects), browser-heavy (Web Audio + local wasm DSP), with accounts (Google/Spotify/Tidal OAuth), a social/multi-user layer (profiles, follow graph, live broadcast, crowd chat, moderation), a public community audio cache, and a **new residential YouTube-fetch relay** running on a home FortiGate (see `docs/youtube-relay.md`).

## 2026-06-22 DEEP AUDIT — VERIFIED CLEAN (supersedes the Tier-1 worry below)

A full read of every credential + authorization surface. The shallow pass had the risk map **backwards**: the multi-user layer it flagged as the likely bug-home is the *strongest* part. All verified with evidence:

- **Room / Durable Object authz** (the headline worry) — **SOUND.** `host`/`pub` are stripped from the client URL and set server-side from the authed session (`worker/index.ts:949-957` `isHost = !!user && user.id === hostId && !asPublic`), so they're un-forgeable. Cross-site WS hijack is blocked by an Origin allowlist (`:914-919`) on top of SameSite. `PUB_ALLOWED` is enforced server-side (`room.ts:306`); a guest can't self-grant control (`control` rejects `!a.host`, `:336`); `canDrive` enforces per-deck permission on the hot intent path (`:878`); listeners/stage devices can't become the anchor (`nextAnchor`/`settle` exclude them). Every host action gates on `isHostDevice(self)` (reads the attachment, not a client claim).
- **OAuth token-at-rest** — **SOUND.** AES-GCM with a fresh random 12-byte IV per encryption (`server/crypto.ts:33` — no nonce reuse), SHA-256 key derivation from `TOKEN_ENC_KEY`. Refresh tokens never sit in D1 as plaintext. Token rows scoped `WHERE user_id=? AND provider=?` (`server/db/connections.ts`) — no IDOR.
- **Admin worker** — **SOUND.** Every route behind `verifyAccess` (fails closed). The JWT check verifies aud/exp/iss + email allowlist AND **hardcodes `RSASSA-PKCS1-v1_5`** rather than trusting the token `alg` header → immune to alg-confusion / `alg:none` (`server/access.ts:77-87`). Admin page uses a per-request nonce CSP, all DOM via `textContent`/`addEventListener`. (One `innerHTML` at `admin.ts:349` interpolates only server-computed numbers — not exploitable.)
- **accounts.ts / samples.ts** — **SOUND.** Every mutation: method gate + session-derived actor + ownership check (`viewer.id !== row.hostId → 403`; samples scoped `AND user_id=?`). OAuth `state` validated on all three providers; Tidal PKCE validated.
- **R2 key path** — **SOUND.** `isVideoId` is strict `/^[\w-]{11}$/`, so `a/${v}` can't traverse into `samples/` etc. No IDOR/traversal.
- **Invite codes** — **SOUND.** 96-bit CSPRNG (`crypto.getRandomValues(12)`); a code only lets you *knock* (host approves).
- **Dev fake-auth** — **NOT reachable in prod.** `server/api.ts` (DEV_AUTH + devStore) is imported ONLY by `vite.config.ts` (Vite middleware); the Worker entry `worker/index.ts` does not import it, and `handleApi(req,res)` uses Node `http` types the Worker can't invoke. Caveat documented: `DEV_AUTH` is fail-open if `process.env.NODE_ENV` is absent (as in a Worker), so keeping `api.ts` out of the Worker bundle is load-bearing.

**Fixes landed this pass** (commits `02ff036`, `261f62a`, build-green, since shipped): pinned sample-audio Content-Type (was replaying the uploader's — self-XSS ceiling); escaped `'` in OG meta (`ogEsc`); auth-gated `/api/audio/diag` (was anon — YouTube-budget burn + egress-IP disclosure); corrected the stale `vite.config.ts` prod-path comment.

**2026-06-22 — Tier 2 + Tier 3 DONE.** ① **Relay (Tier 2) — DONE + LIVE** (`77ddf61`; the hash first written here, `b9c8c085`, does not exist in this repo): Cloudflare Access service-token + token-bucket rate-limit + the existing host-allowlist/IPv4-pin/secret. ② **Cookie path (Tier 3) — REMOVED** (`7c873bb`): the pasted youtube.com streaming cookie is gone end-to-end (client store/parse, Worker `x-htl-yt-cookie` accept, server `authHeaders`/`cookieClient` browse, copy) — the relay covers the bot wall, so a full Google session never transits the Worker; signed-in features are OAuth-only. ③ **ORT supply-chain (Tier 3) — SELF-HOSTED** (`a3cef85`): onnxruntime-web vendored same-origin under `/ort/` via a hash-pinned Vite build plugin (`vite.config.ts ortVendor`), `cdn.jsdelivr.net` dropped from `script-src` → the CSP now allows NO external script origin. **OWED: a real-browser stem-separation smoke (Chromium WebGPU + Safari/FF wasm) before fully trusting the self-hosted path.**

**Still remaining (optional/low):** make `DEV_AUTH` fail-closed (requires an opt-in env var; would change the `pnpm dev` workflow — left as-is, documented in `vite.config.ts`). Drop the unused `user_cookies` D1 table (migration 0006) in a later migration.

## Scope & rules of engagement

- **Do the security audit + hardening only.** The core engine/audio is owned by another agent — don't refactor it.
- **Concurrent agents share this tree.** Commit small, single-file-set, build-green deltas; stage ONLY your files; never `git add -A`. Verify shared files (`worker/index.ts`, `src/App.tsx`, `server/accounts.ts`) contain only your hunks before committing.
- **Build gates:** `pnpm exec tsc -b 2>&1 | grep -v "stems/"` + `pnpm exec tsc -p tsconfig.node.json` + `pnpm exec vitest run` (96 tests) + `pnpm build`.
- **Do NOT deploy** (`./deploy.sh` / `wrangler deploy`) — user-gated; the auto-mode classifier blocks it anyway.

## Verified GOOD (don't re-litigate; evidence in parens)

- **Session cookie** = `HttpOnly; Secure; SameSite=Lax; Path=/` (`server/session.ts` `cookie()`). Correct trio; Lax blocks cross-site POST CSRF by construction.
- **CSP is load-bearing** (`server/security.ts` `CSP`/`SECURITY_HEADERS`): `script-src 'self' 'wasm-unsafe-eval' blob:` (jsdelivr dropped 2026-06-22, `a3cef85`; NO `'unsafe-inline'`), `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, `form-action 'self'`, `x-frame-options: DENY`. Strong anti-XSS + anti-clickjacking.
- **No `dangerouslySetInnerHTML`** anywhere in `src/` → React auto-escaping intact → UGC-as-text.
- **D1 parameterized** — `IN (${ph})` is a placeholder *count* (`?,?,?`), values via `.bind()` (`server/db/analysis.ts:37,66`). `ALTER TABLE … ${col}` (`server/db/sets.ts:19`) is a hardcoded migration list, not user input.
- **Rate limiting** on write paths: `RL_AUDIO` (cold resolves), `RL_WRITE` (also keyed per account for follow/block/invite/avatar), `RL_ACOUSTID`, and since then `RL_SEARCH` and `RL_LYRICS` (all five in `wrangler.jsonc`). *(The `worker/index.ts` line numbers once cited here are gone: routes moved to `worker/routes/*.ts` and `server/accounts.ts`.)*
- **Admin worker isolated** — separate worker, Cloudflare Access JWT verify, fail-closed, own nonce CSP (`server/admin.ts`).
- **Reference authz pattern (CORRECT)** — `server/accounts.ts`, the `/api/follow|unfollow|block|unblock` block (line 376 when written; ~486 as of 2026-12-07): `POST`-only (405 else), actor from `currentUser(env, req)` (session), 401 if anon, target resolved server-side from body `handle`, self-action guarded. **This is the pattern to verify holds EVERYWHERE.**

## FINDINGS & OPEN QUESTIONS (the actual audit)

### RE-WALK 2026-09-09 (Metron, obligation 7c81e80e) — Tier 1 re-checked against everything added since 2026-07

Scope: the 25 files under `server/` touched since 2026-07-01 — the social, moderation, directory and
recommendation code that landed after the deep audit closed Tier 1. Findings, strongest evidence first.

**1. The internal DO→Worker bridge is authenticated and FAILS CLOSED — verified against production, not
just read.** `POST /internal/notify` and `/internal/presence` return **403** unauthenticated, and 403
again with a wrong bearer. The guard (`worker/index.ts:287-299`) requires a non-empty secret, so an
unset secret denies rather than admits, and compares in constant time so a `!==` cannot leak the
prefix. RESIDUAL, and the reason `INTERNAL_SECRET` is still worth setting: with it unset the bridge
falls back to `TOKEN_ENC_KEY` — the key that encrypts OAuth tokens at rest — which then travels in a
request header on every mention and every presence drop, where anything that logs headers logs it.
Not an authentication hole; a key-exposure one. Operator has deliberately deferred it (2026-09-09).

**2. Admin/moderation code is not reachable from the public app.** Every moderation function
(`deleteUser`, `setAccountStatus`, `resolveReport`, `listReports`, `listUsers`, `deleteCommunityTrack`,
`logTakedown`) has exactly ONE caller, `server/admin.ts`; `server/admin.ts` has exactly one importer,
`worker/admin.ts`; and that is the entry point of a SEPARATE Worker (`wrangler.admin.jsonc`) bound to
`admin.handlingtheloop.com` behind CF Access. The main Worker never imports it. Verified live: the
admin host 302s to Access unauthenticated, on both the document and `/api/users`. This is isolation by
build graph rather than by a runtime check, which is the stronger kind — there is no code path to get
wrong, because the code is not in the bundle.

**3. Set lifecycle mutations — SOUND.** See the corrected entry below; one gate before all non-GET
methods, model-layer double-enforcement, drafts 404 rather than 403.

**4. The new directory pagination introduces no cursor surface.** No client-supplied cursor is accepted
anywhere yet — `liveRooms` deliberately reports `truncated` instead, because its sort key (`listeners`)
is rewritten on every heartbeat and keyset paging over a mutable key silently serves rows twice or skips
them. `discoverSets` now carries a TOTAL tiebreak `(published_at, id)`, closing a non-deterministic
LIMIT boundary. Nothing here is attacker-controlled, so there is nothing to validate yet — but when a
cursor IS added it becomes an API contract and needs validating as untrusted input.

**5. Mutating queries that take a bare id are correctly gated at the route layer.** The unscoped
`UPDATE`/`DELETE` statements in `server/db/*` fall into three groups, all legitimate: pooled metadata
keyed by `video_id` (`analysis`, `transcripts`, `community` — shared by design, not per-user), admin
functions (isolated per finding 2), and account-deletion cascades already scoped by `userId`.

**METHOD NOTE.** Findings 1 and 2 were verified against the RUNNING system, because "the code says it
checks" and "the deployed thing rejects" are different claims and only the second is the one that
matters. Finding 3 corrected a stale citation in this very document.

### Tier 1 — multi-user authorization — ✅ RESOLVED (see the 2026-06-22 DEEP AUDIT block above)
**The questions below were the shallow pass's open worries. The deep audit answered all of them: every path checks the method, derives the actor from the session, and authorizes against it; `host`/`pub` are un-forgeable; listeners can't drive/anchor; mod is host-gated. Kept here as the checklist that was walked, not as open work.**

The social/room layer is the most code, newest, built fast by a concurrent agent. The room state machine has the right *shape* (`server/roomState.ts:54` `roleOf`, `PUB_ALLOWED`, `canDriveIntent`) — and the deep audit confirmed the *completeness* too.

Audit every state-changing path and confirm it (a) checks `req.method`, (b) derives the actor from the **session** (not a client-supplied id), (c) authorizes the action against that actor:
- **Sets** — `server/accounts.ts:330-359` (the `/api/sets/:id` block: DELETE, publish/unpublish, rename, trim). Q: does each confirm the set's `hostId === session user.id`? **A (re-walk 2026-09-09): SOUND, and by construction rather than four times over.** One gate covers EVERY non-GET method before any action is dispatched — `if (!viewer || viewer.id !== row.hostId) return json(403)` — so a newly added action inherits the check instead of needing its own. The model layer double-enforces: `deleteSet`/`setSetStatus`/`setSetTitle`/`setSetTrim` all take `viewer.id` and scope on it. Drafts are owner-private on GET and answer **404, not 403**, so a probe cannot use the status code to learn that someone else's draft exists.
  ⚠ THE LINE NUMBERS ABOVE WERE STALE AND POINTED AT THE WRONG CODE. As written they cited 252/261/265/270, which are now inside the PROFILE endpoint — an auditor following them would have reviewed the wrong handler and concluded whatever that handler happens to say. In a security document a drifted citation is worse than no citation: it looks walked. Prefer naming the ROUTE BLOCK (`/api/sets/:id`) over a line number, since the block survives edits and the number does not.
- **Profile** — `server/accounts.ts:551/618/642` PUT handlers. Q: scoped to the session user only? Can you PUT another user's profile/handle?
- **Samples** — `server/samples.ts`. Q: `GET /api/samples/:id/audio` + DELETE owner-checked? (memory says yes — verify.)
- **Room intents (Durable Object)** — `server/room.ts` socket → intent apply; `server/roomState.ts` `roleOf`/`canDriveIntent`. Q: can a listener/watcher drive a deck, become anchor, or send intents they shouldn't? Is the actor's role derived server-side per-connection, not client-claimed? Tests: `server/room.test.ts`, `roomState.test.ts`, `roomCrowd.test.ts`.
- **Moderation** — kick/ban/mute/blocklist/report (`server/roomCrowd.ts` + accounts). Q: only host/moderator can mod? Can a banned/muted user still post? Can report be abused (spam → admin)?
- **Crowd chat** — Q: is chat write rate-limited specifically (spam), and length/content-bounded?

### Tier 2 — the residential relay (fresh surface; see docs/youtube-relay.md)
- Public tunnel hostname `relay-b.handlingtheloop.com` gated ONLY by a shared secret (`X-Relay-Secret`). Host-allowlist (`youtubei.googleapis.com`/`*.googlevideo.com`/`www.youtube.com`) caps blast radius to "YouTube via the home IP," but there's **no second gate**. ACTION: add **Cloudflare Access** (service token) on the hostname; requires a small code add so `makeRelayFetch` (`server/youtube.ts`) sends `CF-Access-Client-Id/Secret` + 2 Worker secrets.
- Relay has a concurrency cap (6) but **no per-time rate limit** — a leaked secret could pull continuously. Consider a token-bucket in the relay (`/tmp/relay/main.go` on the dev box; binary on fgb at `/usr/bin/htl-relay`).
- Secret lives in 3 places (Worker secret `YT_RELAY_SECRET`, fgb `/etc/htl-relay.env` 600, `/tmp/relay/secret.txt`). Write a rotation runbook.

### Tier 3 — simplification & defense-in-depth
- **Remove the paste-your-YouTube-cookie path** — the single riskiest credential in the app (a full Google session transiting the Worker). The new relay covers cold loads, so this feature can be deprecated/deleted = a whole risk class gone. Trace `YtAuth.cookie` (`server/youtube.ts`) + the client cookie UI (`src/htl/media/auth.ts` ephemeral cookie section).
- **No state-changing GETs** — SameSite=Lax sends the cookie on top-level GET; confirm every mutation is POST/PUT/DELETE. `/api/follow` etc. are POST-only ✓; sweep the rest.
- **SRI** on the `cdn.jsdelivr.net` onnxruntime script (supply-chain; `wasm-unsafe-eval` is allowed for it). *(Moot since 2026-06-22: ORT is self-hosted, hash-pinned at build.)*
- **R2 exposure** — confirm no route serves owner-scoped audio without the access check, and the `htl-audio` bucket isn't publicly listable (community pool is public *by design* via the D1 index; private samples must stay owner-gated).
- **OAuth state/PKCE** — Google/Spotify/Tidal flows: confirm `state` validated (seen at `accounts.ts:318` bad_state) and Tidal PKCE (`server/tidalAuth.ts`, env-gated, "v2 endpoints to-verify" per memory).

## Out of scope / non-goals
- Legal/DMCA (community pool redistributes copyrighted audio) — separate concern; admin worker has takedown tooling.
- The engine/audio/DSP code.
- The Tailscale tailnet config on the FortiGates (the relay rides cloudflared, not Tailscale).

## Useful entry points
`server/security.ts` (CSP/headers), `server/session.ts` (cookies), `server/accounts.ts` (auth + social routes), `server/room.ts` + `roomState.ts` + `roomCrowd.ts` (sessions/DO + crowd), `server/samples.ts`, `server/admin.ts` (admin worker), `server/access.ts`, `worker/index.ts` (room upgrade + internal bridges + dispatch), `worker/routes/*.ts` (audio, catalog/identify, community, auth, lyrics), `server/library.ts` (sound library). Memory index: `~/.claude/projects/.../memory/MEMORY.md`.
