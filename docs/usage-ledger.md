# Usage ledger — what was actually heard

As of 2026-12-07. The record of **how many seconds of each recording someone
could hear**, per listener, per month, and the reports cut from it for rights
holders. It is the meter any future licence would be billed against (operator,
2026-11-17: "industry standard reporting for usage, improving the ledger
details"), so the write path is strict and the report path refuses to drift.

Built in four commits on 2026-11-17: `140c8c8` (ledger, DDEX-shaped reporting,
stay-down), `80d3ce0` (play tokens, caps, counted rejects, audit log), `12b6605`
(closed monthly reports, anomalies), `96a9a39` (rights holders per recording),
`d4d756f` (DSRF UGC profile 1.4 and its validator).

| Piece | File |
|---|---|
| meter (pure) | `src/htl/usage/meter.ts` |
| device id, play tokens, sending | `src/htl/usage/index.ts` |
| the 1 s tick that feeds the meter | `src/App.tsx` (search `THE USAGE METER`) |
| token mint / verify, listener key | `server/usageToken.ts` |
| ingest routes | `server/accounts.ts` (`/api/usage/token`, `/api/usage`) |
| validation, admission gate, storage, read-back | `server/db/usage.ts` |
| anomaly view | `server/db/usageAnomalies.ts` |
| closed months | `server/db/usageReports.ts`, `server/admin.ts` |
| aggregation, CSV, DSRF, validator | `server/usageReport.ts` |
| schema | migrations 0030, 0033, 0035, 0036 |

## What is measured

Once a second, App asks of each deck: **could anyone hear this?** A deck is
audible only when all of these hold (`App.tsx`):

- the device's sound is on — solo, or a room listener who has turned listening
  on, or a replay (`soundOn`);
- `engine.masterVolume > 0` and the deck is `playing`;
- the deck's **post-fader** peak (`Deck.meterStereo`) is above −60 dBFS, so a
  channel fader pulled down, or silence, does not count;
- the crossfader passes more than 0.03 of it (`crossfadeGains`).

A deck cued only in the headphones, faded out, or muted on a room listener's
device is **not** a play: nobody heard it. Every device renders its own mix, so
every device meters its own — a room of twenty is twenty listeners.

`UsageMeter` (pure, clock-free, the caller passes `dt`) accumulates audible
seconds per **play**: one load of one track on one deck. A new track on the deck,
or the same track heard in a different capacity (role, room, set or source
changed), closes the play and opens a new one, so attribution never smears
across contexts. A tick is clamped to `MAX_TICK_SECONDS` (5): a longer gap is a
suspended tab or a sleeping laptop, not listening.

Each play carries `role` (`solo | host | performer | audience | replay`, from
`usageRole`), `room` (the host's handle), `setId` (a replayed set), `stems`
(stem separation was on while audible) and `source`.

## What is sent, and when

`drain()` returns per-play **deltas** (seconds since the last drain, rounded to
0.1 s; under 0.5 s is not sent). `sendUsage` posts them:

- every 60 s from the tick, by `fetch` with `keepalive`;
- on `visibilitychange → hidden`, `pagehide` and effect cleanup, by
  `sendBeacon` (survives a closing tab). The beacon goes with whatever tokens
  are already held; it does not wait.

Body: `{ device, events: [...] }`, at most 40 events per request
(`MAX_DELTAS_PER_BATCH`), sent as `text/plain` because that is what
`sendBeacon` posts; the route parses the text and ignores the content type.
Loss is accepted: a failed post is a lost minute, never a broken deck. One play
reports several rows under one `play_id`, so a crash loses at most one flush.

## Identity: account or opaque device

The **listener key** (`listenerKey`) is the account id when signed in, else
`dev:` + the first 12 bytes of `SHA-256("htl-usage:" + device)`. The device id
is 16 random bytes kept in localStorage (`htl_usage_device`). It is never tied
to an IP or to an account. Signed-out plays are counted on purpose: a room's
crowd is mostly anonymous, and an anonymous play is still owed for.

**Global Privacy Control.** With `navigator.globalPrivacyControl === true` the
device id is generated fresh for each page load and **never written** to
storage. The cost is honest and one-sided: that person counts as a new listener
on every visit, which inflates unique-listener figures and nothing else
(seconds and plays are unaffected). Blocked storage behaves the same way.

The hash is a pseudonym, not anonymisation: the salt is a constant in the
source, so anyone holding a raw device id can recompute its key.

## Anti-forgery: play tokens and the admission gate

`/api/usage` takes the word of whoever posts to it, and a signed-out listener is
an id the device made up. Once money is split by usage, a script inventing
listeners is stream fraud. The defence is cost, not prevention
(`server/usageToken.ts` says so):

- **Play token.** `POST /api/usage/token {videoId, device}` returns an HMAC-SHA256
  over `htl-play|listener|videoId|UTC day`, truncated to 22 chars. Minting is
  rate-limited per IP (`RL_WRITE`, key `usagetok:<ip>`). The client fetches it
  when a deck holds the track (`prefetchPlayToken`, called every tick, cached
  per `videoId|day`, 30 s back-off on failure) and attaches it to each delta.
  Valid for today or yesterday (UTC), so a set crossing midnight keeps
  reporting. Secret: `USAGE_SECRET`, else derived from `TOKEN_ENC_KEY`; with
  neither (local dev) the route answers `{token: null, required: false}` and
  tokens are not checked. The vite dev server stores nothing (`server/api.ts`).
- **Admission gate** (`admitDeltas`, pure). A delta is dropped **whole, never
  clamped** — a partial reading of a forged delta is still forged — when: the
  token does not verify (`token`); its play id already belongs to another
  listener or video (`play_reuse`); the play would exceed 2 h total
  (`PLAY_CAP_SECONDS`, far above any track, since a DJ may loop four bars for a
  long time) (`play_cap`); the listener would exceed 48 h in the UTC day, two
  decks all day (`day_cap`). Parsing also drops any delta over 15 min
  (`MAX_DELTA_SECONDS`), malformed ids, unknown roles.
- Rejects are **counted, never stored as usage**: `usage_rejects(day, reason, n)`.
- `/api/usage` itself is rate-limited per IP (`RL_WRITE`, key `usage:<ip>`).

A determined attacker with many IPs still gets through; the point is that each
fake play costs a rate-limited request and each token can claim a bounded amount.
What gets past is for a human: the **anomaly view** (`usageAnomalies`) shows
rejects by day and reason, listener-days over 12 h, and tracks with at least
30 min heard where one listener supplied over 60 % (the shape of a looped fake
stream; a niche track with one fan stays under the floor).

## Storage

`usage_events` (0030) is **append-only**, one row per accepted delta: `ts`
(server receipt), `period` (`YYYY-MM` UTC of `ts`), `play_id`, `video_id`,
`isrc`, `listener`, `role`, `room`, `set_id`, `seconds`, `stems`, `source`,
`country` (from `cf.country` / `cf-ipcountry`, ISO alpha-2 only). The month is
the server's receipt month, not the listening month. `isrc` is a **snapshot** of
`track_identity` at write time; reports re-join it, so a recording identified
later is still reported under its ISRC (see [identify](./identify.md)).
Every table is also created at runtime by an `ensure*` function, once per
isolate (`server/db/once.ts`).

## Reports for rights holders

`playsForPeriod` sums each `play_id` for the month and re-joins
`track_identity`, `community_tracks` and `recording_meta` (0036: label, release,
year per ISRC — labels belong to the recording, not to one upload).
`aggregateUsage` then keys by `isrc:<ISRC>` when identified, else
`video:<id>`, and counts per recording: **plays** (heard ≥ 30 s,
`PLAY_THRESHOLD_SECONDS`, the streaming-industry threshold), **short plays**
(heard, under 30 s), seconds, distinct listeners, stem seconds, and splits by
territory (`ZZ` = unknown), role and source. Unidentified recordings are still
reported, by video: under-reporting is the failure a rights holder cannot see.

Outputs, all from the admin Worker (`server/admin.ts`, behind Cloudflare Access):

- `GET /api/usage?period=` — JSON totals, recordings, and `usageByLabel`;
  `&label=` slices one rights holder (`(unknown rights holder)` groups the rest).
- `GET /api/usage/export?format=csv|dsrf` — CSV one row per recording ×
  territory (cells starting `= + - @` are quoted against formula injection), or
  a DDEX DSRF UGC profile 1.4 flat file (HEAD / SY02.04 / AS02.04 / SU03.03 /
  FOOT). **The DSRF file is shaped, not certified**: no licensor has received
  one, SenderPartyId needs a registered DDEX DPID, and `IsRoyaltyBearing` is
  `false` because no licence obliges royalties yet. `GET /api/usage/dsrf-check`
  runs `validateDsrf` and reports "valid except for X".
- `POST /api/labels/enrich` / `/api/labels/set` fill labels from Deezer's ISRC
  lookup, or by hand (a manual label is never overwritten by a lookup).

**Closed months are frozen** (0035). `POST /api/usage/close` (only after the
month has ended) writes the JSON, CSV and DSRF files to R2 at
`reports/usage/<period>/v<n>/` and records their SHA-256s in `usage_reports`.
From then on the routes answer from those files, not the ledger, so a late
identification or a deleted account cannot change a report already sent.
`&live=1` recomputes for comparison. A reissue is a new version and requires a
reason; nothing is overwritten. All of it lands in the admin audit log (0032).

## Retention

Raw rows are **kept for good**: nothing expires or deletes `usage_events`, so a
reissue of any closed month rebuilds from the same plays. An admin "compact"
action used to roll a closed month into totals and delete its rows, which would
have made a later reissue publish an empty month; it was removed on 2026-12-09
(operator decision) before it ever ran in production, along with its
`usage_monthly` table (migration 0038). D1's size limit is the eventual
constraint. `usage_rejects` is never pruned either.

## Account deletion

`purgeAccount` (`server/db/account.ts`) does **not** delete ledger rows: it
rewrites `listener` to `'deleted'`. The seconds are owed to rights holders
whoever heard them; only the person goes. Signed-out device rows are not linked
to an account and are not touched. Consequence: after deletions, the
distinct-listener count of an open month falls (all deleted accounts collapse
into one `'deleted'` listener); closed months are unaffected.

## Known limits

- **Decks only** (operator decision, 2026-12-09). Decks only ever play YouTube
  tracks (TIDAL and Spotify playlists are matched to YouTube first), so every
  deck play is metered. **Sampler pads are outside the ledger**, both regions
  grabbed from a YouTube track and audio files a user uploads (which everyone in
  a room hears). The never-sent `upload | local | tidal | spotify` source values
  were removed; `source` is always `youtube`. The column and the report's
  `sources` map stay, so a future source needs no migration.
- `role`, `room`, `setId` and `stems` are the client's claim; only the listener,
  token and country are established by the server.
- One IP shares the `RL_WRITE` budget (30/min) per route key: a venue with many
  devices behind one NAT can be throttled, and a throttled flush is lost.
- The client caches a token per track and day, not per listener. Signing out
  reloads the page and signing in navigates away, so in one tab the cache is
  always rebuilt for the new listener. If ANOTHER tab signs in or out, this tab's
  next flush fails as `token`; since 2026-12-08 the client reads that rejection,
  drops its tokens and fetches new ones, so one flush (about a minute) is lost
  rather than the rest of the day (`src/htl/usage/tokens.test.ts`).
- Usage is attributed to the receipt month; a play spanning midnight on the last
  day of a month is split across two periods.
- The play threshold, the DSRF shape and the anomaly thresholds are judgement,
  not contract; no licensor has agreed any of them yet.
