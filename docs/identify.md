# Identify — which recording is this upload?

As of 2026-12-07. A YouTube upload is a video id and an uploader's title. Rights
reporting, takedowns, the free features database and the recommender all need
the **recording**: an ISRC, plus a canonical artist and title. This subsystem
decides it, once per video, for everyone.

**The rule that shapes everything: a wrong ISRC is worse than none.** Usage
reports and takedowns are keyed by it ([usage-ledger](./usage-ledger.md)), so a
confident single guess goes to a human, not into the table.

| Piece | File |
|---|---|
| engine (asks the sources) | `server/identify/engine.ts` |
| sources: AcoustID, MusicBrainz, Deezer, TIDAL | `server/identify/sources.ts`, `server/acoustid.ts` |
| verdict (pure) | `server/identify/consensus.ts` |
| storage | `server/db/trackId.ts`, `server/db/analysis.ts` (`getIdentity*`) |
| public route | `worker/routes/catalog.ts` `POST /api/identify` |
| admin queue / manual decisions | `server/adminIdentify.ts` (`/api/ident/*`) |
| client fingerprint | `src/htl/fingerprint/` (wasm `rusty-chromaprint`, in a worker) |
| client callers | `src/htl/automix/usePrefetch.ts`, `src/htl/lyrics/client.ts` |
| schema | migrations 0010, 0028, 0031, 0034, 0036, 0037 |

## History

Until 2026-11-17 identification was one path: a client Chromaprint → AcoustID →
MusicBrainz. A miss was cached forever as "no match" (about 400 of 1451
catalogue rows), and a video nobody had fingerprinted had no identity at all.
`9e8701a` made it multisource (operator, 2026-11-17: "the identification engine
needs to be made more powerful and improve possibly with multisource, which
would also improve the user experience"). `9cf2471` (2026-11-18) taught the
name matcher to read "Artists - Title w/ guests" upload titles. The fingerprint
moved into a worker on 2026-11-04 (`57cac4d`): on the main thread it was one
250–500 ms long task mid-mix.

## The sources

Every source takes an injected `fetch`, times out at 8 s, and fails soft to `[]`:
an outage is "no evidence", never an error.

- **AcoustID** — the fingerprint plus duration; the best-scoring result with a
  recording, then a MusicBrainz recording read for its ISRCs. Only when the
  server has `ACOUSTID_API_KEY` and the request carries a fingerprint.
- **Deezer** — public search (`artist title`, 8 results) returns ISRCs inline;
  one album read each for the two best gives label and year.
- **TIDAL** — catalogue search with the app's client-credentials token, when
  configured. Artist is left empty on purpose: the search does not include it,
  and echoing the hint back would score the upload against itself. TIDAL's value
  is its ISRC agreeing with another catalogue.
- **MusicBrainz** — asked **after** the others, because it allows one request a
  second. *Corroborate, don't search*: when other sources proposed ISRCs, the two
  best plausible ones (evidence ≥ 0.5) not already from MusicBrainz via AcoustID
  are looked up directly (`/isrc/<code>`), 1.1 s apart. Only with no proposal at
  all does it fall back to a name search. Its name search mostly surfaces
  compilation versions without ISRCs (measured: "One More Time", "Glue").

The hint comes from `resolveTrackName` over the upload title and channel, with
the cached duration.

## The verdict

`consensus.ts` is pure: candidates in, verdict out.

- **Evidence per candidate**, in [0, 1]. AcoustID: its acoustic score, tempered
  slightly by name match (a compilation can carry wrong credits, never the wrong
  waveform). A name search: `server/match.ts` score of title/artist/duration ×
  source weight (Deezer and TIDAL 0.85, MusicBrainz 0.8). The upload's names are
  read two ways (as given, and as `Artist - Title` with a credit tail dropped)
  and the better counts. A candidate carrying a variant the upload does not
  (live, remix…) is halved; an extra version qualifier ("Closer (Deviation)") ×0.7.
- **Groups by ISRC.** Confidence = 1 − Π(1 − e) over the **best candidate per
  source**, so two catalogues agreeing beats either alone, and one catalogue
  repeating itself counts once.
- **Duration fit** (`lengthFits`): within max(4 s, 3 %), or the upload a little
  longer (a video's intro and outro, up to max(15 s, 12 %)); never much shorter
  (an edit) or much longer (an extended mix).
- **Contested**: a runner-up only contests if it is ≥ 0.45, within 0.15 of the
  leader, backed by **as many** sources, and fits the length. One song nearly
  always exists under several ISRCs (single, album, remaster); without the
  source-count rule every well-known upload came back contested by its own
  re-releases.

Decision:

| decision | when |
|---|---|
| `isrc` | confidence ≥ 0.9, **independent** (AcoustID or manual backs it, or ≥ 2 sources agree), length fits, not contested |
| `review` | leader ≥ 0.45 otherwise — stored with candidates for a human |
| `none` | nothing ≥ 0.45 |

A single name search never writes an ISRC, however confident.

## `POST /api/identify`

Body `{videoId, fingerprint?, duration?}`. Anonymous. The route is a small state
machine over the cached row, so each source is asked at most about once per
video:

1. Cached ISRC, or a `manual` / `original` / `mix` row → answer from cache.
2. `source = acoustid` (AcoustID named it, MusicBrainz had no ISRC) → the
   catalogues are asked **once** using AcoustID's canonical names as the hint.
3. Catalogues already tried and no usable fingerprint in this request → answer
   `{identity: null, needsFingerprint}` without asking anything.
4. Otherwise run the engine. A first, catalogue-only pass that does not reach
   `isrc` is saved and answers `needsFingerprint: true`, so the fingerprint still
   gets its turn. A fingerprint is used at most once per video (`method`
   records `acoustid` as tried).

Rate limits: one **global** budget for outbound identification, `RL_ACOUSTID`
(30 per 10 s across the account, key `acoustid`; AcoustID's free tier is about
3/s). Cache hits are not counted. Ahead of it, since 2026-12-07, a **per-IP** cap
(`RL_WRITE`, 30/min, key `ident:<ip>`) on the same outbound paths, so one anonymous
client cannot spend everyone's budget.
Throttled requests answer `{identity: null, throttled: true}`.

**Stay-down.** After a verdict is saved, an upload found to carry a recording
that was taken down leaves the catalogue and the R2 cache — **only on a
server-side corroborated identity** (2026-12-07). The public route deletes only
when `corroboratedIsrc(verdict)` (`server/identify/engine.ts`) names the stored
ISRC: some source other than AcoustID — a catalogue searched by the stored
upload title, or MusicBrainz — agreed. The fingerprint comes from the client and
nothing ties it to the video, so a fingerprint-only match is not enough to
delete (before this, any caller could purge a not-yet-fingerprinted upload). The
admin path (`server/adminIdentify.ts` `stayDown`) identifies from server data
only and purges on any match. Independently, the
public audio route refuses a cold fetch of any taken-down video or a video whose
stored ISRC was taken down (`isTakenDown`, `server/db/admin.ts`; HTTP 451), and
a counter-notice restore lifts exactly the takedowns it caused (`lifted_at`,
0037).

## Storage

`track_identity` (0010, columns added in 0034), keyed by `video_id`, global and
permanent: `isrc`, `mbid`, canonical `artist` / `title`, `source` (`acoustid |
multi | manual | review | none | original | mix`), `confidence`, `method`
(accepted: the agreeing sources joined by `+`; otherwise `tried:<sources>`),
`candidates` (JSON, top 8, for the review queue), `checked_at`, and `label` /
`release_title` / `release_year`. `saveIdentification` is conservative:

- a manual or `original` / `mix` row is never overwritten by the engine (only
  its candidates refresh);
- an automatic run never downgrades an existing ISRC, or AcoustID's canonical
  names, to `review` / `none` — a later search that finds less is not evidence
  against an earlier one.

Accepted label and release facts also go to `recording_meta` (0036), keyed by
ISRC. A label an admin sets is stored with source `manual`, which the engine never
overwrites (until 2026-12-08 it was stored as `engine`, so it could be). `isrc_video` (0028) is the reverse map (ISRC → a playable video) memoised
for provider radio; takedown by ISRC reads both tables (`videosForIsrc`).

## The client

`usePrefetch` (the AUTO queue's background precompute) is the only fingerprint
producer. For up to ten upcoming rows it probes `/api/identify` with no
fingerprint (cheap: a cache read, or one server-side catalogue pass). For the
first three it may decode; if there is still no ISRC and the server did not say
`needsFingerprint: false`, it fingerprints the **first 120 s** (under 10 s is not
worth it) in `fingerprint.worker.ts` (int16 mono downmix + wasm) and posts it.
Heavy steps wait for `whenGpuClear()` so they never run mid-transition. The
in-thread path remains as a fallback where workers fail. `lyrics/client.ts`
probes without a fingerprint for canonical names.

## Downstream

- **Usage ledger**: `recordUsage` snapshots the ISRC per row; `playsForPeriod`
  re-joins `track_identity`, so a later identification counts in open months.
  Labels for per-rights-holder reports come from `recording_meta`.
- **Takedowns** by ISRC and stay-down (above).
- **Features / AUTO**: an ISRC unlocks key/BPM from the free features DB
  (`fetchFeaturesByIsrc`) without a decode, and seeds TIDAL track radio.
- **Library**: `TrackMeta.isrc` is the cross-service anchor for an unresolved
  catalogue track (`trackKey` in `src/htl/library/identity.ts`).
- **Names**: profile top tracks (`getTopTracks`), `trackName.ts` and the lyrics
  lookup prefer the canonical artist / title.
- **Admin Identify tab** (`/api/ident/*`): the queue of unidentified catalogue
  tracks, **most heard this month first** (identifying those improves the usage
  report most); run one or a batch of up to 12 (sequential, MusicBrainz's 1/s);
  accept a candidate, set an ISRC by hand, mark `original` / `mix`, or clear.
  Every action is audit-logged.

## Known limits

- The AcoustID evidence is a fingerprint the client computed; the server cannot
  check it came from this video's audio, and AcoustID alone can meet the `isrc`
  bar. The first fingerprint per video wins. Since 2026-12-07 that is no longer
  enough to **delete** an upload (stay-down needs `corroboratedIsrc`), but it
  still writes `track_identity`: a forged fingerprint can mislabel a
  never-fingerprinted track (a wrong ISRC in the usage report, or a 451 until an
  admin corrects it). Closing that needs the server to fingerprint its own R2 copy.
- MusicBrainz's 1/s is honoured within one request, not across concurrent
  requests or isolates; `RL_ACOUSTID` is the only global brake.
- The lyrics client's identity probe can trigger a full catalogue pass on a
  never-seen video (rate-limited, then cached). That is intended — it names the
  song without a decode — and its comment no longer calls it free (2026-12-08).
- Tracks never queued in AUTO are never fingerprinted; they rely on the
  catalogue pass or the admin queue.
