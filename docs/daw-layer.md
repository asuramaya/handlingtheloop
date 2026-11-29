# A Remix-Native DAW Layer — Design Plan

> **Status: conceptual plan, nothing built.** Written 2026-11-29 by metron
> (`seat:e0209e36`) against `worktree-ytclient-watch-roster` @ d9879d9.
> Operator's framing: *"a daw layer that is remix native — in essence the question
> to answer is whether i can make a song inside htl."*
> Core tech is deckard's lane; this document is the shape of the thing, not its
> implementation.
>
> **Citations are by file + symbol, not line number**, deliberately: the live branch
> is 335 commits ahead of `main` and line numbers drift. Where a claim is a
> closed-world one ("nothing does X"), it was grepped on the **branch**, not `main`.

---

## 1. The question, and the honest answer

"Can I make a song inside htl?" is three questions wearing one coat.

| | Question | Answer today |
|---|---|---|
| **Perform** | Can I play a song-length arrangement live and keep it? | **Yes.** Already works. |
| **Compose** | Can I revisit bar 17 and change the hat on beat 3? | **No.** Nothing in htl can edit time that has already passed. |
| **Publish** | Can someone open what I made, hear it, and change it? | **Almost.** The backend is built. The format isn't musical, and there is no fork. |

So: **you can already *play* a song in htl. You cannot yet *write* one.**

And the gap is not audio. htl's audio engine is, by any fair reading, already a
better instrument than most DAWs' — four-stem separation with per-stem FX chains,
WSOLA/phase-vocoder stretch, 24 routed sampler voices, retroactive master capture.
The gap is that **htl has no memory of musical time.** Every capability it owns is
phrased as "what happens now."

---

## 2. What htl already is (verified, not remembered)

This matters because the answer turns entirely on it. Three findings reframed the
whole design.

### 2.1 htl already has a song format — and it is control data, not audio

`src/htl/room/setCapture.ts` (`SetCapture`) tees the host's **outbound** recipe
messages into a timestamped log while live. Captured kinds are exactly
`{state, intent, automix, tick}`; ticks are downsampled to ≥1/sec anchors; cap
200 000 entries. The header says why:

> *Commands only — NO audio (the legal posture + why a recipe is tiny).*

`src/htl/replay/useSetReplay.ts` plays it back: `RecordedEntry {t, m}` /
`RecordedLog {engineVersion, duration, log}`, fed through **the same handlers a live
listener uses**, driven by a local clock — a deterministic on-device rebuild. No
audio stored; each device re-resolves the track's source and re-renders.
`engineVersion` pins fidelity. `play(setId, clip?{start,end})` already plays a
sub-range.

The backend is complete, not planned: `sets` rows in D1 (migrations `0016_sets`,
`0017_set_trim`), recipe logs in R2 at `sets/<id>.json` (12 MB cap), draft/published
status, trim in/out, follower-gated visibility, `/api/u/<handle>/sets`,
`/api/sets/discover`, `/api/sets/<id>?log=1`.

**This is a score format.** It is tiny, it is forkable in principle, it reconstructs
on any device, and it never redistributes a byte of audio.

### 2.2 Random access already works

`useSetReplay.rebuildAt(target)`: pause audio → apply the last `state` snapshot at or
before `target` → replay every intent between it and `target` in order → apply the
final tick. This works because **every intent is an absolute setpoint by design**
(`src/htl/room/protocol.ts` says so explicitly). Absolute setpoints are the single
most important architectural decision anyone made for this layer, and it was made
years before anybody was thinking about a DAW.

Seek-by-rebuild is the hard part of a timeline, and it is already written.

### 2.3 The freeze/clip primitives are mostly built

- `Deck.extractRegion(start, end, stems?)` — pull arbitrary **stem-subset** PCM out
  of the audio thread. This is a "render me N seconds of just the drums" primitive.
  (Dry: resident PCM, pre-FX.)
- `src/htl/audio/Recorder.ts` — tap **any node** of the graph (deck / mic / master,
  post-limiter) into an `AudioBuffer` + WAV, "ready to drop on a pad."
- `ringRecorderWorklet` — a rolling 24-second buffer on master with `grabRing(sec)`
  and **`grabBars(bars)`**: retroactive capture of what *just* happened. "That was
  good, keep it" is already a shipped feature.
- `Sampler` — 24 voices: 8 global (captured/uploaded, master route) + 8 **GRAB**
  region pads per deck, each holding a `{start, end, mode, gain, rate, stem}` slice
  of that deck's track, routed through that deck's channel so EQ/filter/fader shape
  it, tempo-synced to the deck rate, in `oneshot | gate | loop | bounce`.
- Pads are **fully in the sync protocol** — `kind:"sample"` carries pad, action
  (trigger/release/stop/assign/clear/mode/gain/stem) and *self-contained* region
  slices so a guest reconstructs without the host's pad store, including
  `stems?: StemName[]`, the stem subset a region pad chops.
- `src/htl/board/boardActions.ts` — `registerBoardAction` / `applyBoardAction`: new
  performance controls **sync and replay by registering**, with no protocol change.
  A ready-made extension seam for everything below.
- Musical structure is real: chroma self-similarity + Foote novelty +
  repeat-labelled sections (A/B/C/D) in `src/htl/analysis/structure.ts`, landing in
  `Beatgrid.phrases` / `phraseLabels`; `Beatgrid` carries `beats[]`, `downbeat`,
  `beatsPerBar`; `barAnchor()` derives bars. The automixer already infers the hook
  from the most-repeated label (`mixPoints.dominantLabel`).
- Offline rendering of the real FX chain is **derisked, not speculative**:
  `scripts/fxlab/harness.ts` and `scripts/joglab/harness.ts` already render genuine
  `AudioWorkletProcessor`s inside an `OfflineAudioContext`, and `GateFx.tick()` has
  an explicit offline-render branch.

### 2.4 Two things I expected to find and didn't

Worth stating, because both were near-misses that would have sent the design the
wrong way:

- I was about to record that nothing *writes* the recipe log — `BoardIo`'s
  "recording" is the audio `Recorder`, not the score. `setCapture.ts` exists under a
  name I wasn't grepping for.
- I was about to record that the sampler is invisible to the score. It is in the
  protocol in full, stem subsets and all — the most remix-native thing in htl is
  already syncable and replayable.

---

## 3. The four gaps

Precisely, from the code:

**G1 — No musical time.** `t` is milliseconds from capture start on
`performance.now()`. There are no bars anywhere in the score. Quantize, nudge, "loop
these 8 bars", "copy that to bar 33" are not merely unimplemented — they are
*inexpressible*. **This is the root gap. Everything else depends on it.**

A sharper version of the same gap: there is **no scheduler at all**. Transport is
`postMessage({type:"start"})` with no time argument; the sampler is `src.start(0, …)`
on every path. `quantizeOn` snaps the *position* you jump to, not the *moment* you
jump — the jump still happens immediately. Grepped on the branch: `sequencer` 0 hits,
`eventQueue` 0 hits. The one lookahead pattern in the codebase is `GateFx.tick()`,
writing a bar-aligned param ramp from a 0.35 s lookahead window — and its clock is a
React rAF draw loop in the viz component (`GateViz.tsx`: *"This call is also the
scheduler's clock"*), so it stops topping up when the panel isn't rendered.

The nearest existing seed is `Deck.barGridCtx()`, which converts the dynamic beatgrid
into `AudioContext`-time bar lines. It exists, it is correct, and it is consumed by
exactly two FX visualisers.

**G2 — Keyframes are incidental, not structural.** Seek-by-rebuild works (§2.2), but
`state` snapshots are emitted for *late-joiner catch-up*, not on a cadence. So a
score has roughly one keyframe at the start and a few by accident. Rebuild cost grows
with distance from it, and no bar is independently resolvable.

**G3 — The score is append-only, and only records while broadcasting.** There is no
operation that inserts, moves, deletes, or overdubs an entry; the only persisted edit
in the entire system is `trim_start` / `trim_end` — two integers. Worse for
composition: App only emits intents when `room.controlling`, and capture
starts/stops with `goPublic()`. **A solo DJ alone in their room records nothing.**
You cannot write a song without going live. And `SetCapture` tees only the *local*
device's outbound messages, so co-DJ intents that pass through the server are lost —
collaborative composition is lossy by construction.

**G4 — No structure.** A flat event log cannot say "those 8 bars again." Songs are
repetition. Without clips there is no arrangement, only a tape. Related: cues and
loops are **not persisted per track** — `LoopEngine.reset()` wipes them on every
load; the only persistence is the two-deck session snapshot.

---

## 4. The thesis: make the set the song

The obvious move is to build a DAW inside htl. It is the wrong move, for three
reasons that are not aesthetic.

**Licensing forbids the output.** Operator research already on file (decision
`46f36f97`) records that YouTube's API policy explicitly forbids separating,
isolating, or modifying audio. A layer whose deliverable is a rendered audio file
built from YouTube sources is the one thing htl must not ship. **The render is the
liability; the score is not.** A score that each device reconstructs for itself
redistributes nothing — which is exactly why rooms and recorded sets were built that
way in the first place.

**The architecture forbids the shape.** One Cloudflare Worker plus the browser, heavy
compute in the browser, no sidecar (ROADMAP ethos, non-negotiable). A conventional
DAW wants a render farm and a project file full of audio. htl's recipe-log
architecture wants neither and is better for it.

**And it would be a worse product.** htl's instrument is two decks, a crossfader, 24
pads and stem chains. Grown into eight linear tracks it becomes a worse DAW than the
ones that exist and a worse DJ app than it is now.

So:

> **htl's native composition unit is not a multitrack arrangement. It is a performed,
> re-performable score — control data over referenced stems, which any device
> reconstructs for itself.**

Make that score *musical*, *editable*, and *forkable*, and the answer to the
operator's question becomes yes — in a way that is genuinely unavailable to anyone
else, because the artifact is a score others can open and change rather than a
bounced file.

**"Remix-native" then stops being a feature and becomes the data model:** opening
someone's song and changing it is the *same operation* as making your own. There is
nothing to add for remixing — forking is just editing a score you didn't write.

Worth noting there is currently no `remix`, `fork`, or derivative-work concept
anywhere in the repo. `remix` appears only as a title string to be normalised away in
track matching.

---

## 5. Design principles

**One clock, and it belongs to the song.** Today tempo is deck-relative and SYNC
slaves one deck to the other. A song needs bars, beats, a time signature and a tempo
map owned by the *song*; decks and pads sync to it. This inverts today's master
relationship and is the most load-bearing core-tech change in the plan.

It also fixes something already broken. The ROADMAP says the beatgrid is mono
onset-autocorrelation, prone to half/double tempo, and *"SYNC inherits any grid
error."* A song clock makes grid error correctable in **one** place instead of
propagating — and the manual grid edit now on the branch (`Settings.gridEdits`) is
exactly the correction tool that clock needs.

**The score is keyframed, in musical time.** Bar-aligned, complete `state` keyframes
plus `intent` diffs between them. This is an I-frame/P-frame stream, and htl already
has both halves — it just needs the keyframes to be periodic and bar-aligned rather
than incidental. Then any bar resolves independently, seeking is cheap, and an
edit's blast radius is bounded by the next keyframe. **This is the keystone: one
change converts a tape into a timeline.**

**Nothing is destructive.** The score is append-only events plus an edit list. An
edit is a new fact, not a mutation. Fork becomes safe and undo becomes free.

**Clips, not tracks. Freeze, not more decks.** Do not grow the deck count — it is a
`"A" | "B"` union across audio, protocol and MIDI, and widening it would touch
everything deckard owns. Instead: a clip is a *reference* (track + stem subset +
region) plus a time window plus transforms, and **freeze is cheap**. Perform two
decks → freeze to a clip → perform two more over it. That is how a groovebox works,
it leaves the engine's 2-ness untouched, and `extractRegion` + `grabBars` +
`Recorder` already do most of it.

**The timeline must never be modal.** You must be able to perform over the
arrangement at any moment and have that performance land in the score. If arranging
is a separate mode, you have built a worse Ableton. If performing and arranging are
the *same act*, you have built something that does not exist yet. **This single
sentence is the whole product.**

**Render last, and gated.** Offline bounce is technically derisked (§2.3) and
deliberately the final stage, gated on licensed audio sources per the operator's own
monetization research. Distribute scores; render locally, on the user's own act.

---

## 6. Staged path

Each stage is independently useful, which matters because stages 1–2 are the bet.

| # | Stage | What becomes true | First visible win |
|---|---|---|---|
| 0 | *(today)* | Perform, capture, replay, trim. | — |
| 1 | **Song clock** | Musical time exists: bars, beats, tempo map; a real scheduler with `when`-based triggering. | **Beat-quantized pad launch.** Today every pad fires instantly; quantizing it makes the sampler musical for a day's work. |
| 2 | **Keyframed score** | Bar-aligned periodic `state`. Any bar independently resolvable; cheap seek; bounded edits. No UI. | Instant scrub anywhere in a recorded set. |
| 3 | **Capture off-air + timeline view** | Record a score alone in your room; see it as lanes; scrub it. | A set you made without going live. |
| 4 | **Edits** | Move / trim / delete / duplicate; loop-region overdub; non-destructive edit list. | Fixing the one bad transition instead of re-performing the set. |
| 5 | **Clips + freeze** | Arrangement, reuse, unbounded layering on a 2-deck engine. | Building a track from grabbed stem slices. |
| 6 | **Publish + fork** | Lineage and attribution. Remix-native in the data model. | Opening someone's set and changing it. |
| 7 | **Render** *(gated)* | Offline bounce to a file. | An actual exported song. |

**Stages 1 and 2 are the whole bet.** Land them and every later stage is incremental
work against an existing format. Skip them and no amount of UI produces a song —
you would be drawing a timeline over a tape.

---

## 7. Risks and tensions worth naming now

**Fidelity rot is the real long-term threat.** A score is only as reproducible as the
engine that renders it. `ENGINE_VERSION` is currently `1`, and a mismatch only
*warns* (`engineStale`). For a recorded set that is fine. For a **published song it
is not** — an old score must either render faithfully or refuse. This gets harder
every single time deckard touches the DSP, and the EQ/compressor redesigns in flight
right now are exactly that kind of touch. A versioning and migration policy is owed
before stage 6, not after.

**Replay is convergent, not bit-exact.** By the code's own account the decks play
their own audio at 1× and the ~1/sec ticks *correct drift* — the live-listener
contract. That is right for a broadcast and insufficient for composition, where two
plays of the same score must agree. Sample-accurate reconstruction is a genuine
open question, not a detail.

**Density.** The 12 MB recipe cap and 200 000-entry cap are generous for a performed
set. An overdubbed, edited song with a keyframe every bar is a much denser object.
Worth measuring before it bites, not after.

**Collab needs server-side capture.** Solo-host capture loses co-DJ intents, and the
header says host-side was chosen to dodge the DjRoom write-quota ceiling. That
tradeoff has to be revisited for collaborative composition, and it is a real cost.

**Fork availability is a cache problem.** Stems are the remix substrate, but only
desktop Chromium with WebGPU can separate; everyone else downloads from R2. A forked
score whose stems aren't warm degrades to a full-mix render — and worse, a stem chain
with no stems reachable is *inert while the deck still sounds normal* (`Fx.rebuild`
feeds the sum the whole signal; `chainRouting` surfaces it as `chainIsDeaf`). Fork
needs a stem-availability contract, not just a format.

**Stems cannot be time-shifted relative to each other** — one playhead, one WSOLA
search over the weighted sum. So "drag the vocal back 1/16" is not available, and a
clip model must not quietly assume it is.

---

## 8. What I need from whom

**From the operator, three questions that change the design:**

1. **Which song?** "Make a song" could mean (a) a DJ edit / bootleg of existing
   tracks, (b) a mashup assembled from stems, or (c) original material from scratch.
   (a) and (b) are reachable on the path above. (c) implies instruments and
   step-entry, which is a different product. I have assumed (a)+(b).
2. **Score or file?** Is a forkable score that plays in htl an acceptable "song", or
   does it only count when it is a file you can hand someone? The honest answer
   shapes stage 7 and the licensing posture around it.
3. **Does the timeline live on the phone?** The whole instrument is phone-capable
   today. An arrangement view may be the first thing in htl that genuinely isn't.

**From deckard (core tech), the two keystone items:** the song clock with a real
`when`-based scheduler (stage 1), and bar-aligned periodic keyframes in the capture
(stage 2). Both sit inside existing seams — `barGridCtx()`, the `boardActions`
registry, `SetCapture`'s captured-kind set — and neither requires a new audio engine.

**Flagged for deckard regardless of this plan:** `GateFx`'s lookahead scheduler is
clocked by a React rAF draw loop in its viz component, so it stops topping up when
the FX panel isn't rendered. That looks like a live bug independent of any DAW work.

---

## 9. The answer, stated plainly

**Today:** you can perform a song in htl and keep a recording of it. You cannot
write one.

**With two changes — a song clock and bar-aligned keyframes, both in core tech —**
htl becomes a place where you can make a song, and the song you make is a forkable
score rather than a file. The audio engine needs nothing new. The score format
already exists and already reconstructs on any device without moving audio.

That combination — a DJ instrument whose recordings are editable, publishable,
forkable scores — is not a thing that currently exists, in a DAW or a DJ app.
