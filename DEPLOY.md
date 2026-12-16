# Deploy runbook

Two Cloudflare Workers off one repo, sharing one D1 (`htl-db`) and one R2 (`htl-audio`):

| Worker | Config | Domain | What it is |
|---|---|---|---|
| `htl` (public) | `wrangler.jsonc` | handlingtheloop.com | the SPA + audio proxy + community/analysis API |
| `htl-admin` | `wrangler.admin.jsonc` | admin.handlingtheloop.com | Cloudflare Access–gated moderation/DMCA console |

## Public worker

**Always deploy with `./deploy.sh`, never `pnpm deploy`.** Vite copies the stem model weights (~950 MB) into `dist/models/`, and individual weight files exceed Cloudflare's 25 MiB asset cap. `deploy.sh` runs the pre-deploy gate (`pnpm typecheck` — all three tsc projects — + `pnpm test`; `SKIP_TESTS=1` exists and should stay unused), builds, `rm -rf dist/models` (weights load cross-origin from HuggingFace at runtime), then deploys.

Before the gate it echoes the age of the streaming-client tripwire receipt (`scripts/ytclient-watch.last.json`). `server/youtube.ts` has exactly one streaming client (VISIONOS) and no eligible second one; `node scripts/ytclient-watch.mjs --record` compares it against yt-dlp's client table and writes the receipt. The echo never fails the deploy.

```bash
./deploy.sh
```

## Admin worker

```bash
pnpm deploy:admin          # = wrangler deploy -c wrangler.admin.jsonc
```

No `vite build` (it serves inline HTML, `server/adminPage.ts`). `workers_dev:false` — reachable only via the Access-gated custom domain. Tabs (as of 2026-12-07): Health, Bugs, Community, Takedowns, Reports, Accounts, Rooms & sets, Identify, Usage, Audit. Every privileged action is written to the audit log (`admin_actions`).

Optional admin secrets: `HF_TOKEN` (write-scoped HuggingFace token; without it **Export → HF** fails), `HF_DATASET` (defaults to `asuramaya/htl-analysis`), `TIDAL_CLIENT_ID` / `TIDAL_CLIENT_SECRET` (lets the Identify engine ask TIDAL too). Set them with `-c wrangler.admin.jsonc`.

### One-time Access setup
1. Cloudflare dashboard → **Zero Trust → Access → Applications** → add a **Self-hosted** app for `admin.handlingtheloop.com` with a **policy** that Includes your email. (One-Time PIN login is fine.) Note its **Audience (AUD) tag**.
2. Set the three secrets **with `-c` or they land on the wrong worker**:
   ```bash
   wrangler secret put CF_ACCESS_TEAM_DOMAIN -c wrangler.admin.jsonc   # <team>.cloudflareaccess.com (bare host, no https://)
   wrangler secret put CF_ACCESS_AUD         -c wrangler.admin.jsonc   # the AUD tag from step 1
   wrangler secret put ADMIN_EMAILS          -c wrangler.admin.jsonc   # comma-separated allowlist
   wrangler secret list -c wrangler.admin.jsonc                        # confirm all three
   ```
   Until set, the worker fails closed (403). The 403 body names the exact reason (only visible post-Access) — `not configured`, `iss mismatch`, `aud mismatch`, `email not in ADMIN_EMAILS`, etc.
   - **Team domain** = the host in the Access login URL (`https://<team>.cloudflareaccess.com/...`), or Zero Trust → Settings → Team domain.

## Secrets and vars

Secrets go through `wrangler secret put` and are write-only — no CLI reads a value back, so keep
your own copy. Non-secret config lives in `wrangler.jsonc`'s `vars` block; that file is public.

| Name | Kind | What breaks without it |
|---|---|---|
| `TOKEN_ENC_KEY` | secret | OAuth tokens can't be encrypted at rest — connected services fail |
| `INTERNAL_SECRET` | secret | nothing: the DO→Worker bridge falls back to `TOKEN_ENC_KEY`. **Set it anyway** — the fallback puts the at-rest encryption key in a request header on every @mention |
| `PUBLIC_ORIGIN` | var | nothing visible: the room DO captures its bridge origin from the first connect URL and pins it forever. Set it to whichever origin serves `/api` |
| `APP_HOST` | var | nothing: unset means one origin serves everything (see below) |
| `SITE_HOST` | var | nothing visible, but apex and www both answer and each claims itself canonical in its own share card. **Set** in `wrangler.jsonc` to `handlingtheloop.com` (as of 2026-12-07): www 301s to the apex |
| `GOOGLE_OAUTH_CLIENT_ID` / `_SECRET` | secret | Sign in with Google (account login refuses to start without them). The YouTube device-code flow falls back to the public TV client values |
| `SPOTIFY_CLIENT_ID` / `_SECRET`, `TIDAL_CLIENT_ID` / `_SECRET` | secret | connecting Spotify / TIDAL and their playlist sync |
| `ACOUSTID_API_KEY` | secret | nothing visible: identification skips the fingerprint path |
| `USAGE_SECRET` | secret | nothing: usage play tokens fall back to a key derived from `TOKEN_ENC_KEY`. Without either, play tokens are not required |
| `YT_RELAY_URL`, `YT_RELAY_SECRET`, `CF_ACCESS_CLIENT_ID` / `_SECRET` | secret | the residential relay fallback for cold YouTube loads (see docs/youtube-relay.md) |
| `RELAY_SHARDS` | var | nothing: the RelayRoom crowd-shard tier stays off unless it is > 0 |
| `WS_ALLOWED_ORIGINS` | var | nothing: the room socket accepts only the request's own origin |
| `DEV_LOGIN` | `.dev.vars` only | **never set in production** — enables `/api/auth/dev` |

Bindings in `wrangler.jsonc` besides D1/R2/DOs: Workers AI (`AI`, moderation of avatar/profile writes; fails open if absent) and five rate limiters (`RL_WRITE`, `RL_AUDIO`, `RL_ACOUSTID`, `RL_SEARCH`, `RL_LYRICS`).

### Root or www?

Two arrangements work, and they are the same code with different values. Choose by what the
landing is FOR.

**What runs today (2026-12-07):** `APP_HOST` unset, `SITE_HOST=handlingtheloop.com` — one origin, the app on the apex, www redirected to it. No landing split.

**A — app on the apex, landing on www** (`APP_HOST=handlingtheloop.com`,
`SITE_HOST=www.handlingtheloop.com`). The app never moves, so **every migration cost is zero**: no
re-sign-in, no stranded localStorage/OPFS, no new OAuth redirect URIs, no 301s on existing deep
links, share links stay exactly where they are and stay short. The catch is that nobody types
`www.` any more, so the landing gets only the traffic you deliberately point at it — ads, a footer
link, a social bio. That is fine if the landing exists for campaigns and press. It is not fine if
the landing was meant to be what a first-time visitor sees.

**B — landing on the apex, app on a subdomain** (`APP_HOST=app.handlingtheloop.com`,
`SITE_HOST=handlingtheloop.com`). A typed domain lands on the explainer. Pay the cutover below.

**The recommendation is A**, for a specific reason: this app *is* its own pitch. It opens in a tab
with nothing to install, and `handlingtheloop.com/@nina` is the front door people actually arrive
through. The best landing page for a tool like this is the app's own signed-out state, and a
separate marketing site is the secondary surface — which is exactly what www is good for.

Either way the technical driver holds: the landing host gets no `COOP`/`COEP`, so it can carry
YouTube embeds, widgets and analytics that the app's isolation headers make impossible.

## Splitting the landing site off the app (optional)

Unset `APP_HOST` and one origin serves everything — the shape this has always run in, and still runs in. Set it and
the bare domain becomes a landing site while the app moves to its own hostname.

**Why bother:** the app stamps `COOP: same-origin` + `COEP: credentialless` on every document so
`crossOriginIsolated` is true, which is what unlocks SharedArrayBuffer and threaded wasm for stem
separation. Those same headers break what a marketing page is made of — YouTube embeds,
third-party widgets, analytics. Two hostnames let each have the headers it needs.

**What the split does** (all of it in `server/hosts.ts`, tested in `server/hosts.test.ts`):

- `APP_HOST` serves the SPA, the API, the WebSocket, and the isolation headers — unchanged.
- The bare domain serves `public/landing.html` at `/`, with no isolation headers.
- `/@handle` and `/set/:id` stay on the bare domain and keep their OG card there — the card belongs
  at the URL that was actually shared — then hand the human across with a `<meta refresh>`.
- Every other app path 301s to `APP_HOST`, query string intact.
- `/api/*`, `/api/room`, `/internal/*`, `robots.txt`, `sitemap.xml`, `favicon.ico` and
  `/.well-known/*` keep answering on **both**, so a cutover doesn't break open tabs, live sockets,
  or the OAuth redirect URIs already registered against the old hostname.

**Cutover checklist.** Arrangement A needs only steps 3–4, and none of the warnings after them —
that is the whole argument for it. Arrangement B needs all of it.

1. Add the DNS record and a Worker route for `app.handlingtheloop.com` (custom domain). *(B only)*
2. *(B only)* Register the new redirect URIs — `https://app.handlingtheloop.com/api/auth/{google,spotify,tidal}/callback`
   — with all three providers. No code change (they derive from the request origin), but TIDAL
   matches exactly: scheme, host and path.
3. Set `APP_HOST` and `SITE_HOST` to the pair you chose, and point `PUBLIC_ORIGIN` at whichever
   origin serves `/api` — for A that is the apex it already is.
4. Deploy, then check: the apex serves the landing, `/@somehandle` still previews correctly when
   pasted into a chat, and a deep link like `/settings` bounces to the app.
5. *(B only)* Announce the sign-in. **The session cookie is host-only** (`HttpOnly; Secure; SameSite=Lax`, no
   `Domain`), so everyone signs in once more on the new origin.

**Do not** widen the cookie with `Domain=.handlingtheloop.com` to avoid that. It would also send
the session to `admin.handlingtheloop.com` — a separate, Access-gated worker — and to every
subdomain added afterwards.

**Known one-time cost of B (A has none of this):** `localStorage` and OPFS are origin-scoped, so anything held only in the
browser stays behind on the old origin — MIDI maps, keymaps, colour profiles, sampler regions, pad
modes, preset banks, and the cached stem PCM. Signed-in users re-sync from D1 and barely notice;
anonymous users start fresh. There is no clean cross-origin handoff under COOP.

## D1 migrations

Schema lives in `migrations/`. Order matters; `wrangler` tracks what's applied.
```bash
wrangler d1 migrations apply htl-db --local    # dev / wrangler dev
wrangler d1 migrations apply htl-db --remote    # production
```
`wrangler` records what it has applied, so run `apply` rather than executing a file by hand: most migrations are `CREATE TABLE IF NOT EXISTS`, but 12 are `ALTER TABLE … ADD COLUMN` (fails on a second run) and `0027` drops `user_cookies`. Most tables also have a runtime `ensure*` helper in `server/db/` that mirrors its migration (guarded once per isolate by `server/db/once.ts`), so a deploy that lands before its migration mostly self-heals; still migrate before or with the deploy. As of 2026-12-16 the latest migration is `0042_user_kit.sql`.

> **The remote migration log is behind the schema (found 2026-12-16).** `wrangler d1 migrations
> list htl-db --remote` reports 0030–0037 and 0039–0042 as unapplied, yet production has most of
> them: the runtime `ensure*` helpers created the tables and columns. So `migrations apply --remote`
> would **fail** on the first `ADD COLUMN` that already exists (0039's `bug_reports.kind`, for
> one). For the 2026-12-16 deploy only 0042 was run, by hand and idempotently (`wrangler d1 execute
> htl-db --remote --file migrations/0042_user_kit.sql`). Still missing then: 0040's
> `track_analysis.ref_*` columns, which `server/db/analysis.ts` adds at runtime on first use.
> Before relying on `apply` again, reconcile the log: check each listed migration against the
> live schema and record the ones already present in `d1_migrations`.

## First-run

After deploying + migrating, sign in to `admin.handlingtheloop.com` and click **Reindex from R2** once to seed the community index from existing cached objects. From then on every new cache self-indexes.

## Quick reference

```bash
./deploy.sh                                   # public worker
pnpm deploy:admin                             # admin worker
wrangler d1 migrations apply htl-db --remote  # prod schema
wrangler tail htl --format pretty             # live logs (public)
wrangler tail htl-admin --format pretty       # live logs (admin)
wrangler d1 execute htl-db --remote --command "SELECT COUNT(*) FROM community_tracks"
node scripts/ytclient-watch.mjs --record      # streaming-client tripwire (read-only, records a receipt)
pnpm feed:prod                                # dry run: what local dev data would be copied INTO prod
```

`pnpm feed:prod` (`scripts/feed-prod.mjs`) copies community tracks, analysis, lyrics and cached audio/stems/art from the local dev store into production, insert-or-ignore, skipping taken-down tracks. It is a dry run unless given `--go`, and it writes to prod with your wrangler login: run it only on purpose.
