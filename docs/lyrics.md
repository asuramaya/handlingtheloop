# Lyrics — LRCLIB words, timed to the vocal stem

As of 2026-12-07. **The words come from LRCLIB, which publishes them. The times are measured from
this track's isolated vocal.** No model generates anything. The headers of `src/htl/lyrics/client.ts`,
`lrclib.ts`, `lrcAlign.ts` and `analyze.worker.ts` carry the full rationale. This file connects
them: where each piece runs, what is cached where, and what is still weak.

## What replaced Whisper, and why

Until 2026-11 the vocal stem was transcribed by Whisper, loaded in the browser (586–759 MB,
GPU decode). On real songs it **invented words**, for example "(crow cawing)" ×N over
instrumentals. (YouTube captions, the other source of the time, once gave French nonsense for a
German single.) A larger model (large-v3-turbo) failed too. The headers'
diagnosis: a generative model samples tokens conditioned on ambiguous audio, sung vowels are
as ambiguous as audio gets, so invention is within its normal output. Meanwhile the words to
nearly every song are already published. Measured on the operator's library (36 identified
tracks): 92% line-synced on LRCLIB, 97% with words at all, including Japanese, Korean and
Spanish, which Whisper handled worst.

The result is a pipeline that degrades gracefully:

| Device has | Gets |
|---|---|
| nothing (any phone) | LRCLIB's **line** clock, shown at once |
| a neural vocal stem (separated here or downloaded from R2) | **word** timing, plus a whole-track offset correction |
| LRCLIB has only plain text | nothing until a vocal stem exists, then `estimated` timing |
| LRCLIB marks the track instrumental | "Instrumental — no lyrics", correctly |
| LRCLIB has no row | "No lyrics found". There is no fallback |

## What runs where

| | |
|---|---|
| `client.ts` | `resolveLyrics`: cache → pool → lookup → show → wait for the stem → align → contribute. Also `lookupWords`, `waitForNeuralVocals`, `cacheRemoteLyrics`, `clearLyricsCache`, `LYRICS_VER`, `FIRST_TRUSTWORTHY_VER` |
| `lrclibQuery.ts` | **how to ask LRCLIB**, with no app imports so the browser and the Worker share it: `/get` with exact duration, then `/search` on the raw names and on `primaryArtist` + `cleanTitle`. Synced rows are preferred, then the closest duration. A 404 is a miss; anything else is a failure |
| `lrclib.ts` | LRC parsing (`parseLrc`: stacked stamps, 1–3-digit fractions; timed blank lines dropped), `readRow`, `lrcToLines`, the browser fallback `fetchLrcLib` (15 s per request) |
| `server/lyricsLookup.ts` | `GET /api/lyrics/lookup`, which asks LRCLIB once per video and caches the answer in D1 |
| `server/db/lyricsLookup.ts` | the `lyrics_lookup` table (migration `0041`, also created at runtime by `ensureLyricsLookup`) |
| `server/db/transcripts.ts` · `worker/routes/audio.ts` | `GET/POST /api/lyrics`, the community pool of *timed* transcripts (`lyrics`, migrations `0009` and `0026`) |
| `analyze.worker.ts` | CPU-only DSP on the vocal at 16 kHz: spectral-flux onsets (10 ms hop) and an energy envelope. Dispatches to `alignLrc` or `alignPlain` |
| `lrcAlign.ts` | the timing: whole-track offset from structure, `decideShift`, per-line seeding, `alignPlain` / `assignLinesToRuns` for plain text |
| `align.ts` | the monotonic DP that snaps a seeded word train onto real onsets (one onset per word, may decline) |
| `convergence.ts` | `planLyrics`: the pure rule for reusing a stored copy or deriving a new one |
| `diag.ts` | Settings ▸ Debug ▸ Lyrics A/B: `lyricsVerdict` names the first link that failed |
| `src/App/useLyricsSync.ts` | session sync (below) |

## The words: one LRCLIB lookup per track, ever

Since 2026-11-19 (operator: "yes to a lyrics backfill and a server-side lookup"). Before that,
every device asked LRCLIB itself, taking 4–9 s each time, and production's pool held 81 rows for
1,552 community tracks.

`GET /api/lyrics/lookup?v=&artist=&title=&duration=[&force=1]`:

- A D1 hit is answered immediately and is not rate-limited. `synced` / `plain` / `instrumental` are
  kept **for good**. `force=1` asks LRCLIB again; under the **same** names the answer may replace
  the row (LRCLIB was corrected), under **other** names the caller gets its answer and the kept
  row stands (2026-12-07 — the route is anonymous, and a forced re-ask used to pin any song's
  lyrics to any video). A `miss` is asked again after 30 days (`MISS_RETRY_MS`), or sooner if the
  caller arrives with different names (the identity may have been found since).
- **A failure is not a miss.** A timeout, 429 or 5xx returns `status: "failed"` and **nothing is
  stored**. Caching a slow response as a month-long "no lyrics" is the starvation this route
  exists to end.
- Names, in order: the caller's; the global identity cache (`track_identity`, from AcoustID +
  MusicBrainz); the community upload title split on " - "; an auto-generated "Artist - Topic"
  channel. With none, it returns `unnamed`.
- The cold path is limited to 90/min per IP (`RL_LYRICS`, `wrangler.jsonc`). Concurrent
  requests for one video in one isolate share a single lookup. Each request has 12 s and the
  lookup has 30 s. The outbound User-Agent names the app and nothing about the user. Lyrics are
  capped at 60,000 characters.
- The client (`lookupWords`) falls back to asking LRCLIB from the browser on any non-200 or
  unreachable route (an older server, or plain `vite` dev). Its outer guard is 45 s
  (`NET_TIMEOUT_MS`). That is a hang guard, not a race: LRCLIB's `/search` really takes ~9 s.

The client gets names from `canonicalName`: the acoustic identity first (the recommender's
fingerprint chain, probed from the cache only), then the uploader's title split on a dash.
**Duration must come from the catalogue, not the deck.** Lyrics resolve before decode, so
`deck.duration` is 0, and a 0 skips the fast duration-matched `/get` (noted in `App.tsx`).

## The times: alignment to the vocal stem

`waitForNeuralVocals` polls each waiting deck's `vocalPcm(videoId)` every 1.2 s. It **waits on
the stem's progress, not on the setting** (2026-11-19, operator on a phone: "no lyrics waiting
for stems but there were no stems"). It keeps waiting while `stemsComing()` is true (up to 240 s),
and gives up 8 s after nothing is coming. `vocalsWait.test.ts` covers this.

`alignLrc` (`lrcAlign.ts`):

1. **Whole-track offset from structure, not words.** A "someone is singing" mask built from the
   LRC line spans is slid against the same mask from the vocal's energy. An upload that opens
   with an ident or an interview is off by *seconds*, which no per-word search can find. The
   search reaches `max(30 s, duration − last line + 15 s)`, so Britney's +37.5 s interview cut
   is reachable.
2. **`decideShift`**, calibrated on three real failures: no shift with fewer than 4 lines, or
   coverage below 0.6, or no better than leaving it as-is. A small fix (≤ 0.5 s) needs only an
   improvement. A larger move needs a coverage gain of ≥ 0.15. Noise peaks measured around
   0.06 and true offsets around 0.30.
3. **Per line**, words are seeded by syllable count (CJK counts characters) within voiced time,
   split across onset bursts, then `align.ts` snaps them to onsets. The DP is confined to the line,
   because one DP over the whole track let a word steal the next line's onset and shifted everything.

`alignPlain` (plain text only, source `estimated`) assigns lines to the mask's voiced runs first
(`assignLinesToRuns`), then uses the same anchored path. It is weaker on purpose and says so.

**Don't grade the aligner by distance to the nearest onset.** It snaps to onsets, so that number is
~0 by construction (`align.ts`, `diag.ts`). `LrcReport` reports what the aligner *did*: offset,
coverage, `voiced`, snapped/free. `voiced` near 1 means the stem is leaky (bleed above the gate),
so every coverage number is meaningless. Rammstein read 97% "confidence" for exactly that reason.
The real acceptance test is listening.

## Caches, the pool, and versions

Three layers: the in-memory `mem` (with a separate `memSource`, because one hard-coded "aligned"
label misreported provenance), IndexedDB (`putLyricsLocal`), and the D1 pool `lyrics`
(primary key `video_id, model`).

- **Provenances** (`LyricsSource`): `aligned` > `estimated` > `lrclib` in the pool's ranking.
  `pool` is a display tag only. POST refuses any other `model`. The old code that coerced the
  model ("`small`/`base`") relabelled new rows as Whisper output and was removed.
- **`LYRICS_VER = 11`** (`client.ts` keeps the history). **Bump it whenever the derivation
  changes, not only the shape.** That was missed twice in one session (v7 → v8), and the pool kept
  serving the old bug from rows stamped as current.
- The convergence contract, shared with `track_analysis`: reuse a stored copy if its `ver ≥ LYRICS_VER`,
  otherwise show it and re-derive underneath. The D1 upsert never moves a row backwards
  (`WHERE excluded.ver >= lyrics.ver`). So the pool's write cap is `MAX_LYRICS_VER` in
  `worker/routes/audio.ts`, **equal** to `LYRICS_VER` (it was 100 until 2026-12-07, which let an
  anonymous post claim a version no real client could ever overwrite);
  `worker/routes/lyricsVer.test.ts` fails if the two drift — bump both together.
- **Below `FIRST_TRUSTWORTHY_VER = 6` the words are invented, not just stale.** Those rows are
  never shown. The server filters them on read, and the client deletes them on sight in IndexedDB
  and refuses them from the pool. Records with a non-LRCLIB provenance (YouTube) are deleted the same way.
- Line-timed copies are pooled too (since 2026-11-19, ranked lowest). When a stem appears,
  `upgradeLineTimed` turns a line-timed copy into a word-timed one without a second lookup.
- `↻ LRC` on the caption bar (`reprocessLyrics`) wipes all local layers, asks again with
  `force=1`, and realigns. If that fails, it recovers the pooled copy rather than show nothing.

## YouTube captions: removed 2026-11-19

Operator ruling: "clear them out and take out youtube lyrics". `/api/captions` is gone
(`worker/routes/audio.ts`). The D1 `captions` table (0007) remains in the schema and
`scripts/lyrics/clear-youtube-captions.mjs` empties it. `settings.lyricsModel` is forced to
`"lrclib"` by the settings migration. `src/htl/media/captions.ts` keeps only the `CaptionCue` shape.
Lyrics that claim source `youtube` are dropped everywhere: pool read, IndexedDB, and session
messages (`isLyricsSource`).

## The UI

- **`CaptionBar.tsx`** (under each deck in `DeckLane.tsx`) shows a source tag: `SYNC` (aligned), `LRC`,
  `EST`, `POOL`. In word mode each word sits at its onset and lights while held. A label shows only
  if its measured width fits, otherwise a dot. Zoomed out it switches to line mode (when fewer than 40%
  of words fit). Never both at once. Click to seek. The status text ("lyrics — aligning 62%",
  "Lyrics found, not timed yet — …") appears here, where a user looks for lyrics.
- **`LyricsSettings.tsx`**: one toggle, `lyricsAuto` (default on). There is no model picker.
- **Settings ▸ Debug ▸ Lyrics A/B**: `formatLyricsDiag` reports each link (identify → look up →
  line clock → vocal stem → align) and a verdict with a fix.

## Session sync

`useLyricsSync.ts`. The board authority (controller or anchor) sends its resolved lines
(`sendLyrics`, `{t:"lyrics", deck, videoId, lines, source}`), so a guest with no stem gets the host's word
timing. The send is deduplicated by a value signature (video, count, first/last time), and the
forced re-send happens once per roster change. A live session measured 4,090 frames in 25 s, 99% of
room traffic, before this. The `DjRoom` keeps the last lyrics per deck, coalesces the relay
(`LYRICS_FLUSH_MS = 400`), persists it, and replays it to late joiners. A guest caches each pair
(`cacheRemoteLyrics`) but paints it only if that deck shows that video (guard against lyrics
landing on the wrong track).

## Backfill

`scripts/lyrics/backfill.mjs`, resumable. Pass 1 calls `/api/lyrics/lookup?v=` for every
community track (about 1 request/s). Pass 2 runs the app's own `resolveLyrics` in headless Chromium
for tracks that already have a shared R2 stem set. It never separates. Not re-run for this doc.

## Known limits (as of 2026-12-07)

- **Fixed 2026-12-07 — anonymous writes poisoning the shared answers.** A forced lookup under
  other names no longer overwrites a kept answer, and `POST /api/lyrics` caps `ver` at the app's
  own `LYRICS_VER` instead of 100 (see above). The *first* cold lookup for a video still uses the
  caller's names, so whoever asks first decides which song is looked up — bounded by the per-IP
  limit and by `force` with the same names being able to correct it.
- **Fixed 2026-12-07 — guest caches stamped with the guest's version.** `cacheRemoteLyrics` stored a
  host's lines at the receiving client's `LYRICS_VER`, so an older host's derivation was never
  redone on that device (the failure migration `0026` fixed for the pool). It now stores them at
  `FIRST_TRUSTWORTHY_VER`: kept and shown, re-derived underneath on a later load.
- Plain-only words show nothing without a stem: a phone waits for a desktop to time them.
- Speech in the vocal stem (interviews) looks like singing to the mask, and leaky stems
  inflate coverage. `decideShift` and the `voiced` check limit the damage but cannot fix the cause.
- TIDAL/Spotify metadata is not used for names. The lookup depends on acoustic identity or the
  upload title (about 1 in 5 tracks has no identity).
- Leftover Whisper-era text: `convergence.ts` (`canDecode` "can run Whisper", "GPU decode"), the
  Debug ▸ Lyrics comment in `App.tsx` (lists "segment fallback / model scatter"), a `CaptionBar`
  comment, and the `POOL` tooltip, which says "aligned by someone else's device" although a pooled
  row may be line-timed `lrclib`.
