# Analysis — the beatgrid, and everything that inherits it

The most consequential subsystem with the least written about it. **Every timing
feature in the app is downstream of this**: SYNC, quantize, beat loops, beat jump,
the on-screen grid, the section lane and section cue pads, auto-mix mix points,
Smart Fader, the sampler's four-beat grab, and NOISE/GATE's bar-locked landing. An
error here is an error in all of them, which is why "the grid is off" is the
most-reported class of bug.

**Source of truth is the code, and it is written to be read** —
`src/htl/analysis/beats.ts` opens with the full pipeline rationale, and
`analyze.ts` documents the `Beatgrid` shape field by field and carries the
`ANALYSIS_VERSION` history in the comment above the constant. This document is the
connective tissue: what feeds it, what consumes it, what has been tried, and what
is next.

## What it produces

```ts
Beatgrid {
  bpm, firstBeat, interval    // a best-fit CONSTANT grid — every legacy consumer
  beats?: Float32Array        // the beat times consumers read (see gridKind)
  downbeat?, beatsPerBar?     // which beat is a musical "1" (4/4 assumed)
  phrases?: Float32Array      // section start times (s), variable length
  phraseLabels?: string[]     // parallel: repeat letters A/B/C… (a repeat reuses its letter)
  phraseNames?: SectionName[] // parallel: Intro/Verse/Build/Chorus/Break/Bridge/Outro (v9+)
  phraseBars?                 // median section length in bars; phraseJump's fallback only
  firstSound?, lastSound?     // loudness-trimmed content bounds (s)
  gridKind?: "constant" | "dynamic" // v6+: one comb, or the tracked beats
  gridMoved?                  // the comb was moved half a beat onto the kick
  edit?                       // a hand correction on this device (audio/gridShift.ts)
}
```

Two grids on purpose. `beats[]` is either one exact comb (`gridKind: "constant"`)
or the tracked, regularised beats (`"dynamic"`: live drums, ramps, DJ mixes); the
`bpm`/`firstBeat`/`interval` triple is a linear regression over it, so anything
written before dynamic tracking existed still gets a sensible constant grid.
**Read it through the helpers** (`beatPhase`, `nearestBeat`, `beatTimeOffset`,
`barAnchor`, `barPhase`, `nearestDownbeat`), never by indexing `beats[]` directly —
the helpers are what handle the fallback.

## The pipeline

Offline, single pass, O(n), in a worker (`analysis.worker.ts`, driven by
`analyzeWorker.ts` → `analyzeTrackAsync`) so loading a track never stalls the main
thread. Entry point is `detectBeats` in `beats.ts`.

1. **Onset envelope** — STFT at 1024/512, decimated to ~22 kHz first (onsets live
   below ~11 kHz; halves the cost for nothing lost). Then a **percussive-emphasis**
   pass: each bin carries a slow EMA of its *sustained* level, and the flux is
   computed on the transient excess over that baseline. Pads, held vocals,
   strings, vibrato and gated synths stop faking onsets; drum hits that tower over
   their own baseline stay crisp.
2. **Tempo** — autocorrelation over 60–180 BPM with a gentle log-normal prior
   around ~125 BPM, so octave errors do not win. Since v6 the envelope is lightly
   smoothed for this estimate and the score is read at quarter-frame lags: a
   131 BPM period falls between whole frames and used to lose to a 3/2 lag (read
   as ~88).
3. **Beats** — Ellis (2007) dynamic programming: the globally optimal beat
   sequence that both lands on onsets *and* keeps a near-constant period. Each
   beat is stamped at its analysis window's centre (v5; v4 stamped the start, so
   every line was ~23 ms early), then `regularizeBeats` fits a robust local line
   through them (per-beat jitter to ~1 ms, v6).
4. **One tempo, one comb** (v7) — `constantFit` asks whether the tracked beats sit
   on one comb or its half (≥85 % within 0.08 beat, second-harmonic r2 ≥ 0.75,
   ≤15 ms RMS). If so, `beats[]` *is* that comb, and the tracker's wanderings (a
   minute on the off-beat hat) can no longer move a synced follower. Which half of
   the beat is the beat is the tracker's majority, unless the half-way points carry
   ≥4× the low band with the high band not falling away (`KICK_SIDE_FLIP_LOW/HI`);
   then the comb moves half a beat and `gridMoved` is set. Sequenced music passes;
   live drums, ramps, rubato and DJ mixes keep the dynamic grid.
5. **Downbeat** — a low-band onset envelope drives 4/4 bar detection.
6. **Sections** — see below.
7. **Content bounds** — `firstSound`/`lastSound` from the broadband loudness
   envelope (−18 dB of the 90th-percentile level, 0.25 s guard).

v5 also refined each beat to its attack on a fine envelope and flipped grids onto
the kick automatically; on real tracks the first tripled jitter and the second
moved correct grids, and v6 removed both. The measurement harness for all of this
is `scripts/synclab` (`earlab`).

### Why the grid used to drift

The original detector fit **one** tempo and **one** phase to the whole track. Any
error in `interval` walks a uniform comb off the beats over time — and worse at
higher playback rate, where more beats pass per real second. "The grid is off on
load" and "the grid drifts when I move the tempo" were **the same bug**, and the
fix was to track the beat sequence rather than assume one.

(v7 went back to one comb, but only for tracks whose *tracked* beats prove they
sit on one; the comb is fitted to them, not assumed.)

### Why the percussive pass is not a stem

It was re-scoped from "stem-cleaned onsets" deliberately. Making grid quality
depend on a neural drum stem would silently degrade every device that does not run
the heavy lane — phones, cache misses — so the grid would differ per device for the
same track. The percussive pass lives entirely in the light metadata lane:
universal, cheap, **the same grid everywhere**. No audio is reconstructed, nothing
is cached or played; it is born and dies inside the analysis call.

Honest about its scope: it strips harmonic *wash*, not pitched *attacks*. A piano
stab is a transient too. Removing those is a neural stem's job, or Tier 2's.

## Sections (as of 2026-12-07)

`beats.ts` builds per-bar features off the same STFT (`barFeatures`); the
segmentation is pure, in `structure.ts` `segmentBars`, so the lab can run variants
on real tracks. Under 16 bars there are no sections.

- **Four views of each bar** (v8): harmony (12-bin chroma), timbre (six coarse band
  levels, centred per track and softly normalised), rhythm (onset strength per
  16th), and loudness jumps. Club sections change in kick, bass and hats, which
  chroma and loudness alone could not see. Since v10 the timbre view also carries
  each bar's *sustained low end* (`lowFloor`, its 25th-percentile low-band frame),
  so a bassline entering under a kick already playing reads as a change.
- Each view gets a self-similarity matrix and Foote checkerboard novelty at radii
  4/8/16 bars (no 32: it turned a breakdown into a long ramp that drowned its
  neighbours).
- **Gating**: a view speaks only if its novelty peak is ≥4× its own median and
  reaches `MIN_VIEW_PEAK`; a view with no real change in it is switched off rather
  than having its noise scaled up to a section. Loudness is gated the same way.
- **`scaleQ` 0.9**: each view is scaled by its 90th percentile, not its peak, so one
  breakdown does not flatten every other change in the track.
- **Snap**: boundaries are free peaks, moved onto a 4-bar line one bar away when
  that line has ≥75 % of the novelty. Forcing every boundary onto the phrase grid
  measured worse at the exact bar; it remains an option (`grid`).
- **Never nothing**: no clear change → plain 16-bar phrases.
- **Letters** come from a similarity matrix blended over the views that spoke.
- **Names** (v9, `sectionNames.ts`): rules over the same features, no model. Each
  section's level and low band are placed between the track's quietest and loudest
  section, plus its rise and the hook (the loud letter that repeats). Hook at full
  level is Chorus; quiet is Break; a quiet late section with a letter of its own is
  Bridge; a short section climbing ≥3 dB into a chorus is Build; the rest Verse;
  the ends Intro/Outro (always, on a flat track). One vocabulary for every genre: a
  drop is the Chorus. `SECTION_SHORT` (IN/VS/BLD/CH/BRK/BRG/OUT) and `SECTION_COLOR`
  are what the lane, the overview rail and the cue pads draw.

`SEGMENT_DEFAULTS` was chosen on an answer key made from stems, not by ear. In
`scripts/structurelab`, `stemtruth.ts` turns an instrument entering or leaving
(241 cached tracks with stems) into section-change events and scores
precision/recall/F at the exact bar and within one (`--exclude` gives a held-out
score). On the first 60 stem tracks v8 moved exact-bar F from 28 to 33–34 and
within-one-bar F from 42 to 48–49; v10 finds 34 % of held-out bass entries within a
bar, up from 30 %. `names.ts` checks each name against stem presence (Chorus has
drums in 97 % of its bars, Break 33 %), `compare.ts` compares variants without an
answer key, `inspect.ts` prints one track bar by bar, and `run.ts` runs the app's
own analyser on decoded tracks. `SEGMENT_V1` keeps the first version for
comparison.

## Sharing the work

Analysis is cached in D1 (`track_analysis`) by `videoId` and carries
**`ANALYSIS_VERSION`** (10 as of 2026-12-07). The second person to load a track
skips the analysis entirely. The version travels *with* the data, so the rule is:
**reuse iff the stored version ≥ yours, else recompute and upgrade**, and the pool
climbs one track at a time as tracks are played. Never downgrade on upsert
(`upsertAnalysis` in `server/db/analysis.ts`; the grid/palette/energy follow-up
writes carry the same guard). That contract applies to every pooled artifact
(grids, palettes, lyrics), not just this one. Rows imported from third-party
databases are stamped `THIRD_PARTY_ANALYSIS_VERSION` (0), so any real measurement
replaces them.

`mayReuseGrid` (`src/App/gridReuse.ts`) also checks that the stored duration
matches the decoded audio (0.1 s for millisecond-precision rows, 2 s for legacy
whole-second rows): `firstBeat` is absolute, and a re-upload with a different
leading offset would displace every beat.

Version history in brief (full reasons above the constant): 1 Ellis DP;
2 percussive front-end; 3 chroma SSM sections + letters; 4 `energy`;
5 window-centre stamp (+ attack refinement and kick flip, both later removed);
6 regularised beats, between-lag tempo; 7 constant comb; 8 four-view sections;
9 section names; 10 sustained low end. v8–v10 changed sections only: beats come out
the same, so two boards mid-rollout agree on every beat. What a bump costs is in
[analysis-reversioning.md](./analysis-reversioning.md).

In a shared session the anchor's grid rides the board snapshot
(`src/htl/room/gridWire.ts`: beat and phrase times as ms deltas, `pl` letters,
`pn` names, `gk` grid kind) and a follower adopts it for that `videoId`, so a track
has one grid per session.

## What consumes it

| Consumer | Uses |
|---|---|
| `Deck` snap / `beatJump` / `setBeatLoop` | the dynamic grid + helpers |
| `Deck.barGridCtx()` | **the one primitive for "land on the beat"** — derived from `barAnchor`, converts track seconds to context time by the sounding rate. GATE, NOISE's SNAP and every bar-locked effect go through it |
| `AudioEngine.sync` | bar-aligns when both decks have a downbeat (minimal move), else per-beat |
| `WaveformViewport` | beat → bar → phrase grid, bar numbers, section names in their colours (letters on a pre-v9 grid) |
| `SongOverview` | the overview rail's section strip (short names) |
| CUE mode menu (`DeckControls`, `sectionCues.ts`, `components/sectionCuePads.ts`) | the sections by name; **§ "Cue the sections"** puts each section start on an *empty* pad of the bank on show, never over the DJ's own, sent as ordinary cue saves so every board holds the same pads. A pad on a section start shows the section's short name |
| auto-mix (`mixPoints.ts`) | mix-out at the end of the last Chorus, else the Outro start; mix-in so the Intro ends as the blend ends. Letters are the fallback, first/last sound the floor. See [automix.md](./automix.md) |
| AUTO / Smart Fader | `tempoLockable` (folded tempos within the Beat-match range, default ±10 %) decides whether a pair is beat-matched at all |

## Where it goes next

A tiered plan, from a survey of current beat-tracking practice.

- **Tier 0** — sync-side fixes that do not touch detection. Done.
- **Tier 1** — a better onset front-end. **Done** (percussive emphasis), followed
  by the v5–v7 timing work above.
- **Tier 2** — port a modern neural tracker (*Beat This!*) to run in the browser.
  This is where pitched-attack confusion actually gets solved. Not started (as of
  2026-12-07).
- **Tier 3** — a particle filter for tempo/phase, for material that genuinely
  changes tempo. Not started.

Known-weak material: half/double-tempo confusion survives the log-normal prior on
some genres, and SYNC inherits whatever the grid believes. The manual correction
now exists: **GRID EDIT** mode (entered from the BPM chip; `audio/gridShift.ts`)
moves the lines half a beat, nudges them 5 ms at a time, or moves the bar's "1".
An edit is a record layered on the analysed grid, never written into it; it is
undoable, saved per track in `Settings.gridEdits`, and one press restores the
analysis.
