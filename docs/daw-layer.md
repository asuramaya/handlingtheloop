# MPC MODE — a remix-native sampler/sequencer layer for htl

> **Status: conceptual plan, nothing built.** Written 2026-11-29 by metron
> (`seat:e0209e36`) against `worktree-ytclient-watch-roster` @ d9879d9.
> Operator's framing: *"a daw layer that is remix native — in essence the question to
> answer is whether i can make a song inside htl"*, then sharpened to
> *"some kind of akai mpc-ish super sampler mode"* (with an MPC One+ reference).
> Core tech is deckard's lane; this is the shape of the thing, not its implementation.
>
> **Citations are by file + symbol, not line number** — the live branch is 335 commits
> ahead of `main` and line numbers drift. Closed-world claims ("nothing does X") were
> grepped on the **branch**, never `main`.
>
> **v2.** v1 argued for a linear timeline over the recorded-set log. The MPC framing is
> better and I've replaced it — see §8 for what changed and why, because the correction
> removes the single hardest problem in v1.

---

## 1. The question, answered

"Can I make a song inside htl?"

| | Today |
|---|---|
| **Perform** a song-length arrangement and keep it | **Yes.** |
| **Compose** one — build a beat, revisit bar 3, change the hat | **No.** |
| **Publish** something another person opens, hears and changes | **Almost** — backend done, format not musical, no fork. |

You can already *play* in htl. You can't yet *write*. And the gap isn't audio — the
engine is a better instrument than most DAWs'. **The gap is that htl's sampler has no
clock and no memory.**

The MPC framing makes the answer sharper and much cheaper than a DAW would be:

> **htl doesn't need a DAW. It needs its existing 24-voice sampler to get a clock, a
> loop, and a record button.** Everything else is UI over primitives that already ship.

---

## 2. Why MPC is the right shape for htl specifically

An MPC is not a small DAW. It's a different machine, and the difference is what makes
it buildable here.

A DAW's unit is a **linear arrangement** — a long timeline you scrub and edit. An MPC's
unit is a **looping pattern of a fixed bar length** that you overdub into, then chain.
That distinction does almost all the work:

- A pattern is **small and declarative** — `{track, pad, tick, velocity, length}` inside
  a 1–8 bar window. It is trivially quantizable, editable, and re-renderable.
- A pattern is **its own keyframe.** There is no "replay from the start to know the
  state at bar 17", because a pattern has no history — it has contents.
- Overdub-into-a-loop is **the same act as performing.** You don't switch into an edit
  mode; you keep playing and the loop keeps what you played. That solves, for free, the
  thing I was most worried about in v1 (§8).

And it fits htl's actual constraints: one Worker plus the browser, heavy compute in the
browser, two decks that nobody should widen. An MPC layer adds no decks, needs no render
farm, and leaves `DeckId = "A" | "B"` alone.

---

## 3. What already exists (verified, not remembered)

More than I expected. The instrument is largely built; it's the clock that's missing.

**The voices.** `src/htl/audio/Sampler.ts` — 24 voices: 8 global (uploaded/captured,
master route) + 8 **GRAB** region pads per deck. A region pad holds a
`{start, end, mode, gain, rate, stem}` slice of *that deck's own track*, routed through
that deck's channel so EQ/filter/fader shape it, tempo-synced to the deck rate, in
`oneshot | gate | loop | bounce`. One voice per pad; retrigger replaces.

**Sampling in.** `src/htl/audio/Recorder.ts` taps **any node** of the graph — a deck,
the mic, or post-limiter master — into an `AudioBuffer` + WAV, "ready to drop on a pad."
`ringRecorderWorklet` holds a rolling 24-second master buffer with `grabRing(sec)` and
**`grabBars(bars)`**: retroactive capture of what *just* happened. That is an MPC's
SAMPLER and LOOPER, already shipped, and the retroactive grab is better than the
hardware's.

**Chopping.** `Deck.extractRegion(start, end, stems?)` pulls arbitrary **stem-subset**
PCM out of the audio thread. "Give me bar 9's drums only" is a function call today.

**Musical knowledge to chop *with*.** `src/htl/analysis/structure.ts` produces real
variable-length sections via chroma self-similarity + Foote novelty, repeat-labelled
A/B/C/D, landing in `Beatgrid.phrases` / `phraseLabels`. `Beatgrid` carries `beats[]`,
`downbeat`, `beatsPerBar`; `barAnchor()` derives bars. Plus key (`KeyInfo`, Camelot).
So slice-by-beat, slice-by-bar and slice-by-phrase are nearly free, and pads can be
pitched in key.

**Per-pad FX routing.** The FX rack is per-deck, an ordered chain, partitioned into
**stem chains** — a chain claims a subset of the four stems and processes only those
(`Fx.rebuild`). Region pads route through the deck channel, so they inherit it.

**It already syncs and replays.** Pads are fully in the room protocol: `kind:"sample"`
carries pad, action (trigger/release/stop/assign/clear/mode/gain/stem), *self-contained*
region slices so a guest reconstructs without the host's pad store, and
`stems?: StemName[]`. And `src/htl/board/boardActions.ts` (`registerBoardAction` /
`applyBoardAction`) means **new performance controls sync and replay by registering**,
with no protocol change. That is the extension seam for all of §5.

**A publishing spine, already complete.** `setCapture.ts` tees the host's outbound
recipe into a timestamped log — *"Commands only — NO audio (the legal posture)"* —
`useSetReplay` rebuilds it deterministically on any device, and the backend is done:
`sets` rows in D1, recipe logs in R2, draft/published, trim, follower-gating,
`/api/sets/discover`, `/api/u/<handle>/sets`.

---

## 4. The missing piece, stated exactly

**There is no scheduler anywhere in htl.** Transport is `postMessage({type:"start"})`
with no time argument. The sampler is `src.start(0, …)` on *every* path — checked on the
branch, not main. `quantizeOn` snaps the *position you jump to*, never the *moment you
jump*. Grepped on the branch: `sequencer` 0 hits, `eventQueue` 0 hits.

The one lookahead pattern in the codebase is `GateFx.tick()`, writing a bar-aligned param
ramp from a 0.35 s window — and its clock is a React rAF draw loop in its viz component
(`GateViz.tsx`: *"This call is also the scheduler's clock"*), so it stops topping up when
the panel isn't rendered. Useful precedent, and also a live bug (§9).

The nearest seed is `Deck.barGridCtx()`, which converts the dynamic beatgrid into
`AudioContext`-time bar lines. It exists, it is correct, and exactly two FX visualisers
use it.

**The good news, and it is genuinely good:** `AudioBufferSourceNode.start(when)` already
takes a `when`. Sample-accurate pad launch is a *parameter* away at the voice level. The
work is the clock and the sequencer above it — not the audio.

---

## 5. The design

### 5.1 The song clock
A clock that belongs to the **song**, not to a deck: bars, beats, a tick resolution
(PPQ), a time signature, a tempo map. Decks and pads sync to *it*. This inverts today's
deck-master relationship and is the one genuinely load-bearing core-tech change.

It also fixes something already broken: the ROADMAP says the beatgrid is mono
onset-autocorrelation, prone to half/double tempo, and *"SYNC inherits any grid error."*
A song clock makes grid error correctable in **one** place instead of propagating — and
`Settings.gridEdits` (on the branch) is exactly the correction tool it wants.

### 5.2 PROGRAM — pads become a kit
Today the 24 pads are a fixed layout: 0–7 master, 8–15 deck A, 16–23 deck B. An MPC wants
**16 pads × banks**. A *program* is a named kit of pad definitions; banks page through it.

Per pad, beyond today's `{mode, gain, rate, stem, region}`: **choke/mute groups** (the
thing that makes hi-hats work), a simple **amp envelope**, and tuning as semitones over
the existing `rate`. "16 LEVELS" is then just a UI that maps one pad across 16 velocity
or pitch steps — cheap, because `rate` and `gain` are already per-voice.

⚠ The pad layout constant lives in `Sampler.ts` *because* `useSampler.ts` and
`midi/controls.ts` must agree on it, and the file's own comment records that they
drifted once and silently mismapped every learned pad past the 8th. **Any bank/program
model changes that layout and therefore touches MIDI learn.** Treat it as one change,
not two.

### 5.3 SEQUENCE — the composition unit
A looping pattern of fixed bar length holding events:

```
Sequence { bars, ppq, tracks: [ { programId, events: [ {pad, tick, velocity, length} ] } ] }
```

Small, declarative, self-contained. **REC** arms it, **OVERDUB** layers into the loop,
**TC** quantizes on input, **ERASE** holds-to-delete in time, **UNDO** is free because
events are data. **NOTE REPEAT** is a clock-driven retrigger while a pad is held — and
note that note repeat *is* beat-quantized launch, wearing its most musical hat.

### 5.4 SONG — sequences chained
Song mode is an ordered list of sequences with repeat counts, plus live `NEXT SEQ`
chaining. This is how MPC users actually finish tracks, and it is a far smaller object
than a linear arrangement.

### 5.5 The htl twist — this is the part no MPC can do
An MPC samples **dead audio**: you load a file, chop it, it sits there.

**htl's sampler source is a running mix.** GRAB pads already slice the deck that is
playing and tempo-sync to it. Add stems and you get a pad that means *"the vocal of
whatever is on deck B right now"* — and the FX stem chains shape it on the way out.

So the natural htl workflow is not "load samples, build beat". It is:

> play a track → grab 2 bars of just its drums to a pad → grab the vocal of another
> track to a second pad → sequence them against the song clock → keep performing the
> decks over the top.

**That is remix-native, literally: the instrument's raw material is other people's
records, sliced by stem, in time.** It is also the one thing here that is genuinely
unavailable in an MPC, in Ableton, or in any DJ app.

### 5.6 Publishing: the artifact stays a score, never a file
A program + sequence is **tiny declarative data referencing stems and regions of known
tracks**. Publishing one moves no audio — each device re-resolves and re-renders, exactly
as recorded sets already do.

This matters beyond elegance. Operator research on file (decision `46f36f97`) records
that YouTube's API policy forbids separating, isolating or modifying audio. **A rendered
audio file is the liability; a score is not.** Keeping the published artifact declarative
preserves the posture htl already relies on — and makes **fork** the natural primitive:
opening someone's beat and changing it is the same operation as making your own.

There is currently no `remix`, `fork` or derivative-work concept anywhere in the repo;
`remix` appears only as a title string to normalise away in track matching.

---

## 6. Staged path

| # | Stage | What becomes true | Why it's worth shipping alone |
|---|---|---|---|
| 1 | **Song clock + `when`-scheduled pads** | Bars/beats/ticks exist; pads launch *on* the beat. | **Quantized pad launch + NOTE REPEAT.** The sampler becomes musical in one step. Biggest felt change for the least work. |
| 2 | **Sequence: REC / OVERDUB / loop / TC** | You can build a 2-bar beat and keep it. | This is the first moment the answer to "can I make a song" becomes *yes*. |
| 3 | **Program + banks + choke groups** | Pads become a kit; hats behave. | Kits become savable and shareable. |
| 4 | **Slice-to-pads** | Chop a region to 8/16 pads by beat, bar, transient or **phrase**, stem-aware. | htl's analysis makes this near-free and better than hardware. |
| 5 | **Grid / step editor** | See and edit what you played; nudge, velocity, transpose, erase. | The "revisit bar 3" capability. |
| 6 | **Song mode** | Chain sequences into a finished track. | A song exists as an object. |
| 7 | **Publish + fork** | Programs and sequences are forkable scores. | Remix-native in the data model. |
| 8 | **Render** *(gated)* | Offline bounce to a file. | Deliberately last; gated on licensed sources. Technically derisked — `scripts/fxlab` and `scripts/joglab` already render real `AudioWorkletProcessor`s inside an `OfflineAudioContext`. |

**Stages 1 and 2 are the bet, and they are much smaller than v1's.** After stage 2 the
product question is answered; 3–6 make it good.

---

## 7. Where it runs

**MPC mode is phone-native in a way a timeline is not.** A 4×4 pad grid plus transport is
a far better fit for a phone than an arrangement view — it is close to the layout htl
already ships on mobile. That is a real argument for this shape over v1's: the DAW
timeline would have been the first thing in htl that genuinely couldn't go on a phone.

On hardware: the FLX4 gives 8 pads per deck (a natural two-bank surface); the mapped
Donner Starrypad is a closer fit to 16. MIDI-Learn already exists, with the layout caveat
in §5.2.

---

## 8. What changed from v1, and why it matters

v1 proposed a **linear timeline editor over the recorded-set log**, and identified its
own hardest problem: that log is a *diff stream of intents against mutable engine state*,
so editing it is hazardous — delete one entry and everything after may be wrong. v1's
keystone was making `state` keyframes bar-aligned and periodic so any bar could resolve
independently.

**The MPC framing removes that problem rather than solving it.** A sequence has no
history to replay; it has contents. Quantize, nudge, delete and undo are operations on a
small event list, not surgery on a performance log.

So, honestly: **v1's second keystone is no longer on the critical path.** Bar-aligned
keyframes remain worth doing *if and when* htl wants to edit a recorded performance —
which is a separate, later, optional feature. They are not needed to make a song.

What survives from v1 unchanged: the song clock (stage 1, still the keystone), the
score-not-file publishing posture (§5.6), "don't widen `DeckId`", and the principle that
**performing and arranging must be the same act** — which MPC overdub delivers by
construction rather than by discipline.

---

## 9. Risks and open tensions

**The scheduler is the whole bet.** Everything in §6 sits on stage 1. If the song clock
isn't solid, nothing above it is worth building. It is also the piece with no precedent in
the codebase to copy — `GateFx` is the closest thing and it is a per-device param
scheduler clocked by a React component, not a transport.

**Pad layout touches MIDI learn.** §5.2. One change, two consumers, with a documented
history of drifting apart.

**Timing fidelity across devices.** Replay today is *convergent, not bit-exact* — decks
play their own audio at 1× and ~1/sec ticks correct drift. Fine for a broadcast. For a
sequenced beat, two plays must agree, and a pad landing 20 ms late is audible in a way a
crossfade is not. This is a genuine open question for stage 7, not a detail.

**Fidelity rot.** `ENGINE_VERSION` is 1 and a mismatch only *warns*. For a recorded set
that's fine; for a published beat it isn't. Every DSP change — the EQ and compressor
redesigns in flight right now — widens it. A versioning policy is owed before stage 7.

**Stems are a cache problem.** Only desktop Chromium with WebGPU separates; everyone else
downloads from R2. A forked sequence whose stems aren't warm degrades — and worse, a stem
chain with no stems reachable is **inert while the deck still sounds normal**
(`Fx.rebuild` feeds the sum the whole signal; `chainRouting` surfaces it as
`chainIsDeaf`). Stem-sliced pads need an availability contract.

**Stems can't be time-shifted relative to each other** — one playhead, one WSOLA search
over the weighted sum. Doesn't block pads (each pad is its own voice from extracted PCM)
but rules out "nudge the vocal 1/16" *on the deck*.

**Capture only runs while broadcasting.** Intents emit only when `room.controlling`, and
capture starts/stops with `goPublic()` — so a solo user records nothing today. Stage 7
needs off-air capture; stages 1–6 don't, since a sequence is its own object.

**Live bug, unrelated and deckard's to judge:** `GateFx`'s lookahead scheduler is clocked
by its viz component's rAF loop, so it stops topping up when the FX panel isn't rendered.
Verified on the branch. Thread `0cce7782`.

---

## 10. Open questions for the operator

1. **Pads: replace or add?** Does MPC mode *reshape* the existing 24 pads into
   programs/banks, or sit beside them as a mode with its own pad set? Reshaping is
   cleaner and touches MIDI learn; adding is safer and risks two sampler models.
   I'd recommend reshaping.
2. **How much of a kit?** Choke groups and an amp envelope are the minimum for believable
   drums. Filters, LFOs and layered pads are real MPC features and real scope. Where's
   the line?
3. **Does the beat have to leave htl?** Stage 8 (render to a file) is the licensing-exposed
   end. If a forkable score that plays in htl counts as "a song", stage 8 can wait
   indefinitely.

---

## 11. The answer, plainly

**Today:** you can perform in htl and keep a recording. You can't write a beat.

**With a song clock and a looping sequence you can overdub into — stages 1 and 2 — you
can.** The voices, the sampling, the stem-aware chopping, the per-pad routing, the sync
and the publishing spine all already exist. What's missing is a clock, a loop, and a
record button.

And the thing it becomes isn't an MPC clone. It's an MPC **whose raw material is the
records you're playing, sliced by stem, in time** — which is what "remix-native" actually
means, and is not available anywhere else.
