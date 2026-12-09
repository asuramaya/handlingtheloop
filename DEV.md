# Local development

Two ways to run the app locally. Pick by what you're working on.

## `pnpm dev` — fast loop (default)

```
pnpm dev          # Vite on http://localhost:5173, HMR
```

Vite serves the UI and mounts `server/api.ts` as middleware for `/api/*`. The media
routes (YouTube search/playlist/audio/stems/analysis/art) hit the real Innertube
resolver in `server/` — the same pure-JS code the Worker runs.

The **account layer is emulated** (`server/devStore.ts`, file-backed under `.dev-data/`,
gitignored) so you can exercise it with zero config:

- **Sign in with Google** → instant fake login as a single "Dev User" (no real OAuth).
- `/api/me`, `/api/me/profile`, `/api/me/play` → the dev user + locally-logged top songs.
- `/api/me/settings` → **really persists** to `.dev-data/settings.json`, so cross-device
  settings sync (themes / keymaps / MIDI maps) round-trips and is testable.
- `/api/lyrics` → a file-backed pool under `.dev-data/lyrics/`. There is no
  `/api/lyrics/lookup` here, so the browser falls back to asking LRCLIB itself.
- `/api/bug-report` → appended to `.htl-reports.log`.

What this path **can't** do: real Google/Spotify/TIDAL OAuth, and the real-time
shared-session / social (knock·approve·kick) which runs on a Durable Object. For those,
use `wrangler dev` below. (The People dock still renders under `pnpm dev` against
single-user stubs; the live relay just isn't wired.) Reset local account state by
deleting `.dev-data/`.

## `pnpm worker` — full backend (real OAuth + social DO)

Runs the actual Cloudflare Worker against a **local** D1 + Durable Objects.

```
cp .dev.vars.example .dev.vars              # then fill in real values
wrangler d1 migrations apply htl-db --local # create the local D1 schema (once / after new migrations)
pnpm worker                                 # vite build && wrangler dev  → http://localhost:8787
```

For **real Google sign-in** you must, in the Google Cloud OAuth client, add the
Authorized redirect URI:

```
http://localhost:8787/api/auth/google/callback
```

(The redirect URI is derived from the request origin — `server/accounts.ts` — so a
missing `.dev.vars` or an unregistered localhost redirect URI is the usual reason
"Sign in with Google" fails locally.)

### Skip Google: the dev shortcut login

To avoid the OAuth setup entirely, set `DEV_LOGIN=1` in `.dev.vars`, then visit:

```
http://localhost:8787/api/auth/dev?name=Hector   # signed in instantly as a real local user
```

It mints a real D1 user + session (no Google), so rooms / broadcast / follow / block
all work. Use a **different `?name=`** in a second browser (or incognito) to be a
**different real user** — the way to test multi-user follow/block and host↔listener.
This route is gated on `DEV_LOGIN`, which is **never set in production**, so it 404s
there. (A *public broadcast listener* needs no login at all — just open the room.)

To test **shared sessions / social**: open two browser tabs against `:8787`, start a
session in one, knock from the other. For the **broadcast plane**: dev-login, then turn on
**Public** in the session panel (or **● Go live** in the People dock), and open an incognito
window as the anonymous listener. `node scripts/seed-social.mjs` prints SQL that seeds the
local D1 with a fake social graph (see its header for the apply command).

### Join from a phone on the LAN

```
pnpm worker:lan:https   # build, then the Worker on 127.0.0.1:8787 + an HTTPS proxy on <lan-ip>:8787
```

- **Laptop:** `http://localhost:8787`. `localhost` is a secure context with no certificate, so
  cross-origin isolation, worklets, and threaded stem separation behave exactly as in production.
- **Phone (same Wi-Fi):** `https://<lan-ip>:8787`. The proxy prints the address it picked (it skips
  Docker bridges and Tailscale; pass `--ip` to override). The certificate is self-signed and
  generated on first run, so Safari warns once: **Show Details → visit this website**. Dev login:
  `https://<lan-ip>:8787/api/auth/dev?name=Phone`.
- Both go through **one** Worker, D1 and R2, so stems the laptop separates are the stems the phone
  downloads. That's the production topology.

**Why not plain HTTP, and why not `wrangler dev --local-protocol https`:**
- *Plain HTTP on the LAN (`pnpm worker:lan`):* the phone loses `AudioWorklet` entirely, because
  browsers only expose it in secure contexts, and playback runs on a worklet. Fine for poking at
  layout, useless for audio.
- *wrangler's own HTTPS:* it hangs desktop separation at "0%" forever. Chrome's click-through for a
  self-signed cert does not cover a worker spawned from inside a worker, and onnxruntime starts its
  threads that way, so session creation waits for threads that never load. Production (a real
  cert) is unaffected. Details: `scripts/lanproxy.mjs` header, osiris decision 7b5a5bfd.

If the phone can't load the page, allow inbound TCP 8787 through the laptop's firewall.

## Harnesses

Two things in this app cannot be tested from jsdom, and both have a real harness
that drives real code:

```bash
pnpm dev                                  # both need the dev server up
pnpm draglab                              # the UI: menus, drag/drop, sync
pnpm draglab --headed                     # watch it
pnpm draglab --only 12                    # one scenario (index from its own listing)
node scripts/fxlab/…                      # the DSP: real worklets, measured
```

**draglab** runs the actual app in headless Chromium and asserts on what is
RENDERED. It exists because the preset menus were "fixed" five times from
screenshots and broke again every time: what decides where a drop lands is
`document.elementFromPoint` over floating windows with their own stacking,
clipping and hover-dismissal, and none of that is visible in the source or
reachable from a unit test — jsdom has no layout, so every rect is zeroes and
every hit-test answers the same thing.

It also carries a **fake account** (`scripts/draglab/account.mjs`): `page.route`
stands in for the whole signed-in server, so cross-device sync is drivable on one
machine with no D1 and no OAuth.

```js
const acct = await fakeAccount(page, { settings: { fxBanks: { eq: bankOf("MINE", "Bass Kill") } } });
acct.pushes / acct.lastPush   // what left this device
acct.setRemote(data, ts)      // another device just wrote
acct.fail(413)                // the server starts refusing (the 256 KB cap)
await acct.done()             // always in a finally
```

Every bug this area has is about ORDER — the account blob lands after mount, two
devices write in the wrong sequence, a push is refused and nobody says so. Faking
the *server* rather than the client is what keeps it honest: the app runs its real
`fetchMe`, reconcile, debounce and push.

**Touch is driven too**, via CDP `Input.dispatchTouchEvent` — Playwright's mouse
emits `pointerType: "mouse"`, which arms a drag on the first pixel and skips the
gesture race entirely. The race that matters: a drag arms after 180 ms of
stillness, the long-press row menu fires at 460 ms, and whichever happens first
cancels the other.

⚠ **A green harness on a synthetic path is not evidence about a real one.**
Playwright's mouse teleports — one event at the destination, no intermediate
elements, no unmounts under a moving pointer. When a bug report survives a passing
test, suspect the path, not the report.

### The other harnesses (as of 2026-12-07)

Each lives under `scripts/` and documents its own usage in its header comment. Most
drive the real app or the real worklets in headless Chromium and need a dev server
(several expect `npx vite --port 5199`; check the header).

| Directory / script | What it measures |
|---|---|
| `clocklab/` | acceptance runs in the real engine from the DAW-layer work: note repeat (`padaccept`), the kit on the SMP pads + sample editor (`kitdeckaccept`), FX print, gate timing. `autoaccept`, `exportaccept`, `launchaccept`, `mixaccept`, `loopaccept` test the retired song arranger's engine, much of which was pruned 2026-12-07 — not re-checked since |
| `joglab/` | jog throws, backspins and micro-jogs rendered to WAV through the real JogEngine + scratch worklet |
| `synclab/` | beatgrid and sync accuracy on real grids (`combfit`, `earlab`, `listenlab`) |
| `structurelab/` | section segmentation variants scored against a stem-derived answer key (`stemtruth.ts`) |
| `stemlab/` | stem Opus encode/decode and what the main thread does meanwhile |
| `phonelab/` | phone and dock layouts across viewport sizes, restore, landscape |
| `libresumelab/` | board-only library navigation from a fake DDJ-FLX4 |
| `followlab/` | what a phone listener's screen does while a host mixes |
| `perflab/perfreport.mjs` | reads a Settings ▸ Debug ▸ Performance capture |
| `deckscan/` | coverage of the both-deck action scan |
| `lyrics/` | the LRCLIB backfill (operator-run, writes to prod; see its header) |
| `sessionsim.mjs`, `loadtest-room.mjs`, `test-host-drop.mjs` | the room DO over a real socket (`pnpm worker` running) |
| `liveprune.mjs` | whether a live AudioContext stops running a bypassed device |
| `ytclient-watch.mjs` | the tripwire on the one streaming client (see DEPLOY.md) |

## Production

**`./deploy.sh`, not `pnpm deploy`** — see [DEPLOY.md](./DEPLOY.md) for why (model
weights would blow Cloudflare's asset cap) and for the admin worker, D1 migrations
and Access setup. `deploy.sh` runs `pnpm typecheck` (all three tsc projects: src,
server/worker, scripts) + the full test suite before it touches the edge;
`SKIP_TESTS=1` exists and should stay unused. `pnpm check` is the lighter local gate
(src + server/worker, no scripts project).

Secrets are set with `wrangler secret put <NAME>` and are write-only — no CLI call
reads one back. Never committed. **Do not deploy unless asked.**
