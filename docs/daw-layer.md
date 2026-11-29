# MPC MODE — a remix-native sampler/sequencer layer for htl

> **Status: conceptual plan, nothing built.** Written 2026-11-29 by metron
> (`seat:e0209e36`) against `worktree-ytclient-watch-roster` @ d9879d9.
> Operator's brief: *"a daw layer that is remix native — in essence the question to
> answer is whether i can make a song inside htl"*, sharpened to *"some kind of akai
> mpcish super sampler mode"* with an MPC One+ reference and the
> **MPC Standalone OS User Guide v3.10.1** (529pp).
>
> Core tech is deckard's lane; this is the shape, not the implementation.
>
> **v3.** v1 proposed a linear timeline; v2 reframed to MPC; v3 is read against the
> actual manual and corrects v2 where it guessed. §9 records what changed.
>
> **Citations:** htl by file + symbol, never line number (the branch is 335 commits
> ahead of `main`; line numbers drift). MPC by printed page. Closed-world claims about
> htl were grepped on the **branch**, never `main`.

---

## 1. The question, answered

| | Today |
|---|---|
| **Perform** a song-length arrangement and keep it | **Yes.** |
| **Compose** — build a beat, go back, change the hat on step 7 | **No.** |
| **Publish** something someone else opens, hears and changes | **Almost** — backend done, format not musical, no fork. |

You can already *play* in htl. You can't *write*. The gap is not audio:

> **htl's sampler has no clock and no memory. That is the whole of what's missing.**

---

## 2. What htl already has

Condensed; the full verified inventory is Osiris decision `7264a353`.

- **24 voices** (`Sampler.ts`): 8 global (captured/uploaded, master route) + 8 **GRAB**
  region pads per deck. A region pad holds a `{start, end, mode, gain, rate, stem}`
  slice of *that deck's own track*, routed through the deck channel so EQ/filter/fader
  shape it, tempo-synced to the deck rate, in `oneshot | gate | loop | bounce`.
- **Pads are already references, not audio.** `RegionDesc {start, end, name, mode,
  gain, pitch?, stems?}` persisted as `{[videoId]: (RegionDesc|null)[8]}`.
- **Banks already exist.** `boardActions.ts` carries
  `PadMode = "cue" | "cue2" | "loop" | "sampler" | "fx"` — "which 8-pad bank is live" —
  and it syncs and replays through a registry with forward-compat built in (an unknown
  action in a newer recipe no-ops rather than throwing).
- **Sampling in**: `Recorder.ts` taps **any node** (deck, mic, post-limiter master) to
  an `AudioBuffer` + WAV. `ringRecorderWorklet` keeps a rolling 24 s master buffer with
  `grabRing(sec)` and **`grabBars(bars)`** — retroactive capture, already shipped.
- **Chopping**: `Deck.extractRegion(start, end, stems?)` pulls arbitrary **stem-subset**
  PCM out of the audio thread.
- **Musical knowledge**: `Beatgrid` (`beats[]`, `downbeat`, `beatsPerBar`,
  `barAnchor()`), plus `phrases` / `phraseLabels` — real A/B/C/D section labels from
  chroma self-similarity + Foote novelty (`analysis/structure.ts`). Plus key + Camelot.
- **Per-stem FX**: the rack partitions into stem chains; a chain claims a stem subset.
- **It already syncs and replays**: pads are fully in the room protocol
  (`kind:"sample"`, self-contained region slices, `stems?: StemName[]`).
- **A publishing spine**: `setCapture.ts` / `useSetReplay.ts` / `sets` in D1 + R2 —
  *"Commands only — NO audio (the legal posture)"*.

---

## 3. The missing piece

**There is no scheduler anywhere in htl.** Transport is `postMessage({type:"start"})`
with no time argument. The sampler is `src.start(0, …)` on *every* path. `quantizeOn`
snaps the *position you jump to*, never the *moment you jump*. On the branch:
`sequencer` 0 hits, `eventQueue` 0 hits.

The one lookahead pattern is `GateFx.tick()` (0.35 s window). It has its own 100 ms
`setInterval` and keeps running regardless of the UI — but its **tempo and grid are fed
to it only by a mounted viz component**, so with the panel closed it schedules against
stale values. Three devices do this (Gate, Noise, Mod). That is precedent *and* a live
defect (§8), and it yields a design rule — §4.0.

The seed is `Deck.barGridCtx()`: the dynamic beatgrid as `AudioContext`-time bar lines.
It exists, it's correct, and two FX visualisers use it.

**The good news:** `AudioBufferSourceNode.start(when)` already takes a `when`.
Sample-accurate pad launch is a parameter at the voice level. The work is the clock and
the sequencer above it, not the audio.

---

## 4. The model

Read against the manual, with htl's own names. Where the MPC's answer is better than my
earlier guess, I've taken the MPC's.

### 4.0 ★ The clock PUSHES. Nothing pulls it.
Deckard's framing, from a defect already in the tree (`cd162078`): Gate, Noise and Mod
keep scheduling with their panel closed, but their tempo and grid are *pulled* by a
mounted viz component's rAF loop — so with the panel shut they run against stale values.

Generalised, that is the failure mode a song clock invites: **a consumer whose timing
only updates while its UI happens to be on screen.** So the rule, before anything is
built: tempo, grid and transport are **pushed** by the deck or the clock to whoever
needs them. No timing consumer may depend on being rendered. This is a constraint on
stage 1, not a bug to fix after it.

### 4.1 No "Program" object — a TRACK is its own kit
v2 proposed Program + Sequence + Track. **Akai themselves removed that split.** Manual
p.8: *"The transition from MPC2 to MPC3 introduces significant architectural changes,
most notably the unification of tracks and programs into a single track container."*
Track Edit Mode is "formerly Program Edit Mode" (p.189); "program" now survives only as
a file format and MIDI program-change.

So htl should **not** invent a Program. A **track** is a pad kit plus its events.
One less object, and it matches where the reference hardware actually landed.

### 4.2 The hierarchy
```
Project ── Sequences ── Tracks ── Pads (banks × 16) ── RegionDesc / sample ref
        └─ Songs (ordered sequence steps)
```
MPC limits, for calibration: 128 tracks per project; 8 banks (A–H) × 16 pads = **128
pads per drum track**; up to 8 layers per pad; 32 songs × up to 999 steps. htl needs
nothing like that ceiling — but 16 pads × a few banks is the right shape, and htl's
existing `padMode` bank mechanism is where it goes.

### 4.3 Sequence
Per the manual (pp.110–114), a sequence carries: **Bars**, **Time Signature**
(numerator 1–16, denominator 4/8/16/32, settable *per sequence*), **BPM with a
Seq/Global toggle** — tempo can be per-sequence — **Loop on/off with Start/End**, and
**Transpose**.

**★ Independent Track Length** (p.178) is the feature worth stealing hardest: a track's
length can be set free of the sequence's, so you can run *"a 1-bar drum sequence
repeatedly under a 4-bar bass line."* Events wrap within each track's own length from
1:1:00. It is cheap, it is extremely musical, and it is how polyrhythm and long-form
variation get into a short loop.

### 4.4 The event
Time is **Bars:Beats:Ticks** everywhere; note length is **in ticks**. Per event, beyond
pad/velocity/length, the MPC carries **Probability (%)** and **Ratchet** (subdivisions),
plus note modifiers (Filter / Envelope / Sample / Tuning / Mix) each **Absolute or
Relative** to the pad's own setting.

Probability and ratchet are cheap to implement and disproportionately good for a remix
instrument — they turn a static loop into one that varies.

### 4.5 Timing Correct — and it is two things, not one
The manual keeps these separate and htl should too (pp.73–74):

1. **Global TC** — non-destructive input/record quantize, *and* the snap grid for
   every editor.
2. **Destructive apply** — "Do It" rewrites existing events.

Parameters that make it feel human rather than robotic, and which are the actual
difference between a good sequencer and a bad one:
- **Type**: `Start` / `End` / `Length` / `Legato` (Legato disables all other options).
- **Swing**: **50%–75%**.
- **Shift Timing**: shift all events by ticks.
- **Window**: only events within this distance of the grid get quantized.
- **Strength**: *how far* toward the grid — "a less mechanical feel".
- **Snap Mode** (p.167): `Absolute` or **`Relative`** — relative snaps to the grid
  *plus the event's original offset*, so an event three ticks late stays three ticks
  late. That preserves feel through quantization and is a genuinely clever default to
  offer.

### 4.6 Recording behaviour — copy this exactly
- **REC erases** the current sequence's events; **OVERDUB** layers without overwriting.
- **★ After one pass, REC auto-flips to OVERDUB** (pp.14, 20). One button, the right
  behaviour, no mode confusion. This is the single best small detail in the machine.
- **Count-In**: `Off` / `Record` / `Record + Play`.
- **ERASE while playing**: hold Erase, press a pad → deletes that pad's events at the
  current playback position. Real-time, in-time deletion, no stopping.
- **UNDO while recording** erases everything from that take.
- **Note Length on record**: `As Played` / `To Sequence Length` / `To Sequence End` —
  matters the moment a held note crosses the loop point.

### 4.7 Note Repeat
*"The rate is based on the current tempo and Timing Correct settings"* — so it inherits
TC's division **and swing**. **Latch** via Shift so you don't hold the button.
Rates 1/1–1/64 including triplets.

Note repeat is beat-quantized launch wearing its most musical hat, and it is the most
immediately satisfying thing stage 1 can ship.

### 4.8 Switching sequences — the DJ-shaped part
**Next Sequence Mode** (p.317): pads map to sequences; the queued one takes over **at
the end of the current sequence** by default, with **Next Bar**, **Sudden** and
**Hold** as overrides.

That is *exactly* how a DJ thinks, and htl already has the quantize vocabulary for it.
The modern MPC also has an Ableton-style **clip matrix** (tracks × scenes, per-clip
launch quantization, and **Legato** — a launched clip picks up from the previous clip's
position rather than restarting — which is phase-locked switching, something htl's SYNC
already does). The clip matrix is a paid add-on and a much larger surface.

**Recommendation: build Next-Sequence semantics first, not a clip matrix.** It is a
fraction of the work, it matches how htl's users already think, and the clip matrix
remains a later superset if it earns its place.

### 4.9 Publishing: the artifact stays a score
A track (kit + events) is **tiny declarative data referencing stems and regions of known
tracks**. Publishing one moves no audio; each device re-resolves and re-renders, exactly
as recorded sets already do.

This is not only elegant — operator research (`46f36f97`) records that YouTube's API
policy forbids separating, isolating or modifying audio. **The render is the liability;
the score is not.** And it makes **fork** the natural primitive: opening someone's beat
and changing it is the same operation as making your own.

Independently confirmed by the manual: the MPC's own model is non-destructive
references. A chopped pad holds either `Slice = <number>` (a live reference into the
parent's slice list) or `Slice = Pad` + `Pad Start`/`Pad End` (an arbitrary region of the
parent). p.287: *"Chop Mode is non-destructive… you can save your sliced sample and but
also reuse all of the slice data in another project."* **htl's `RegionDesc` is already
that object**, plus a stem subset the MPC has no field for.

### 4.10 ★ The htl twist — what no MPC can do
An MPC samples **dead audio**: load a file, chop it, it sits there.

**htl's sampler source is a running mix.** GRAB pads already slice the deck that is
*playing* and tempo-sync to it, per stem, shaped by that deck's FX stem chain. So a pad
can mean *"the vocal of whatever is on deck B right now."*

Three places htl is ahead of the hardware, concretely:

1. **Stems.** "MPC Stems" is a **paid add-on** (akaipro.com/stems, activated in
   Preferences ▸ Activations) separating into exactly **Vocals / Bass / Drums / Other** —
   the same four htl has, free and native, from a live deck rather than a dead file.
2. **Tempo-aware chop.** The MPC's BPM chop asks the user how many bars and beats the
   sample contains. htl *knows*, from the beatgrid.
3. **★ Phrase chop.** htl has `Beatgrid.phrases` + `phraseLabels` — actual section
   boundaries with repeat labels. Chopping a track at its real sections has **no MPC
   equivalent and no equivalent in any DJ app**.

So the native htl workflow isn't "load samples, build beat". It is:

> play a track → grab 2 bars of just its drums to a pad → grab another track's vocal to
> a second pad → sequence them against the song clock → keep performing the decks over
> the top.

**That is remix-native, literally: the instrument's raw material is other people's
records, sliced by stem, in time.**

---

## 5. What NOT to copy

Scope discipline matters more than feature parity.

- **Keygroup tracks, 8 layers per pad, 1024 samples.** htl is not a romplers' sampler.
  One sample per pad, maybe velocity layers much later.
- **The Arpeggiator's full surface** (patterns, progressions, 19 scale types, four
  modifier sources). Note Repeat alone carries most of the value.
- **The clip matrix**, for now — §4.8.
- **Plugin / MIDI / CV track types.** htl has no external gear story.
- **Song Mode's "cannot be entered during playback"** restriction — that's a hardware
  artifact, not a design goal.
- **More decks.** `DeckId = "A" | "B"` — and deckard (`3c581919`, their engineering read,
  not an operator ruling) makes the stronger case: it is **assumed as a PAIR beyond the
  type**. FX panels compute "the other deck" for the sidechain source; sync roles and
  the crossfader are two-sided. So a third value doesn't extend the union, it breaks
  every pairwise assumption — a correctness argument, not a cost one. Grow the kit and
  make freeze cheap instead; if a third voice is ever genuinely needed, it should be a
  **separate voice kind**, not a third deck.

---

## 6. Staged path

| # | Stage | What becomes true | First win |
|---|---|---|---|
| 1 | **Song clock + `when`-scheduled pads** | Bars/beats/ticks; pads land *on* the beat. | **Quantized pad launch + NOTE REPEAT with swing.** Biggest felt change for the least work. |
| 2 | **Sequence: REC → auto-OVERDUB, loop, TC** | Build a 2-bar beat and keep it. Erase-while-playing, undo-take. | **The first moment "can I make a song" is yes.** |
| 3 | **Banks + kit** | 16 pads × banks, choke groups, amp envelope. Hats behave. | Kits become savable and shareable. |
| 4 | **Slice-to-pads** | Chop to pads by beat, bar, transient or **phrase**, stem-aware. | htl's analysis makes this better than the hardware's. |
| 5 | **Step + grid editor** | See and edit what you played: nudge, velocity, probability, ratchet. | "Change the hat on step 7." |
| 6 | **Sequence switching** | Next-Sequence semantics: end-of-sequence / next bar / sudden / hold. | Playing a structure live. |
| 7 | **Song + publish + fork** | Ordered steps; tracks are forkable scores. | Remix-native in the data model. |
| 8 | **Render** *(gated)* | Offline bounce. | Derisked — `scripts/fxlab` and `scripts/joglab` already render real `AudioWorkletProcessor`s in an `OfflineAudioContext`. Deliberately last, gated on licensed sources. |

**Stages 1 and 2 are the bet.** After stage 2 the product question is answered; 3–7
make it good. Stage 1 is independently worth shipping even if nothing follows it,
because quantized pads and note repeat improve the instrument htl already is.

---

## 7. Where it runs

**MPC mode is phone-native in a way a timeline is not.** A 4×4 pad grid plus transport
fits a phone; an arrangement view would have been the first thing in htl that genuinely
couldn't go on one. On hardware: FLX4 gives 8 pads per deck (two banks); the mapped
Donner Starrypad is closer to 16.

⚠ The pad layout constant lives in `Sampler.ts` *because* `useSampler.ts` and
`midi/controls.ts` must agree, and the file records that they drifted once and silently
mismapped every learned pad past the 8th. **A bank/kit model changes that layout and
therefore touches MIDI learn. One change, two consumers.**

---

## 8. Risks and open tensions

**The scheduler is the whole bet.** Everything sits on stage 1, and it is the piece with
no precedent in the codebase to copy.

**The board bus is per-deck; a sequencer is not.** `boardActions` is
`BoardApply(deck, phase, arg)` — deck-scoped by construction. Song-clock and sequence
transport are global and do **not** fit it. That is an early design decision, not a
detail: either widen the bus or add a global intent.

**Timing fidelity across devices.** Replay today is *convergent, not bit-exact* — decks
play their own audio at 1× and ~1/sec ticks correct drift. Fine for a broadcast. A pad
landing 20 ms late is audible in a way a crossfade is not. Open question for stage 7.

**Fidelity rot.** `ENGINE_VERSION` is 1 and a mismatch only *warns*. Fine for a recorded
set, not for a published beat: every DSP change widens it, and a versioning policy is
owed before stage 7. *Correction from deckard (`3c581919`): the FX redesigns in flight
are **not** such a change — EQ `3e1f01d..8a00bd9`, COMP `701d5f3..6c0dccd` and FX board
`02dfbe9` are **UI only**, with no DSP, worklet or parameter range touched. I had cited
them as widening the gap; they don't.*

**Stems are a cache problem.** Only desktop Chromium with WebGPU separates; everyone
else downloads from R2. A forked beat whose stems aren't warm degrades — and a stem
chain with no stems reachable is **inert while the deck still sounds normal**
(`Fx.rebuild` feeds the sum the whole signal; `chainRouting` surfaces it as
`chainIsDeaf`). Stem-sliced pads need an availability contract.

**Capture only runs while broadcasting.** Intents emit only when `room.controlling`,
capture starts/stops with `goPublic()` — a solo user records nothing today. Stage 7
needs off-air capture; stages 1–6 don't, since a sequence is its own object.

**Live defect, deckard's, already logged as thread `cd162078`:** Gate, Noise and Mod
keep scheduling with their panel closed, but `setSyncBpm()` / `setGrid(barGridCtx())`
are called only from viz rAF loops — so they run on a **stale tempo and grid**. (I first
filed this as "the scheduler stops"; deckard checked and it doesn't — `GateFx.ts:174`
has its own 100 ms interval. Wrong mechanism, wider blast radius: three devices, not
one. My thread `0cce7782` is corrected and points here.) §4.0 is the design rule it
yields.

---

## 9. What changed across versions

**v1 → v2.** v1 proposed a linear timeline over the recorded-set log and named its own
worst problem: that log is a diff stream of intents against mutable engine state, so
editing it is surgery. Its keystone was bar-aligned periodic keyframes. **The MPC
framing removes that problem rather than solving it** — a sequence has no history to
replay, it has contents. So bar-aligned keyframes left the critical path; they remain
worth doing *if* htl ever wants to edit a recorded performance, which is a separate and
optional feature.

**v2 → v3,** after reading the manual:
- **Dropped the Program object.** MPC3 merged programs into tracks; v2 had reinvented a
  split Akai had already removed.
- **Added Independent Track Length** — v2 missed it, and it's the best small feature
  in the machine.
- **Specified TC properly**: two mechanisms (input vs destructive), Start/End/Length/
  Legato, swing 50–75%, window, strength, and absolute-vs-relative snap. v2 said
  "quantize on input" and left the feel controls unspecified.
- **Took REC → auto-OVERDUB after one pass** as the recording model.
- **Added probability and ratchet** to the event.
- **Recommended Next-Sequence semantics over a clip matrix** — v2 hadn't distinguished
  them, and the clip matrix is a paid add-on and a much larger surface.
- **Confirmed the publishing posture from a second direction**: the MPC's own slices are
  non-destructive references, which is what htl's `RegionDesc` already is.

Unchanged throughout: the song clock is the keystone; the artifact is a score, not a
file; don't widen `DeckId`; and **performing and arranging must be the same act** —
which MPC overdub delivers by construction rather than by discipline.

---

## 10. Open questions for the operator

1. **Reshape the pads, or add a mode?** Does MPC mode turn the existing 24 pads into
   banked kits, or sit beside them with its own pad set? Reshaping is cleaner and
   touches MIDI learn; adding is safer and risks two sampler models. **I'd reshape.**
2. **How much kit?** Choke groups plus an amp envelope are the minimum for believable
   drums. Filters, LFOs and layered pads are real scope. Where's the line?
3. **Does the beat have to leave htl?** Stage 8 is the licensing-exposed end. If a
   forkable score that plays in htl counts as "a song", stage 8 can wait indefinitely.

---

## 11. The answer, plainly

**Today:** you can perform in htl and keep a recording. You can't write a beat.

**With a song clock and a loop you can overdub into — stages 1 and 2 — you can.** The
voices, the sampling, the stem-aware chopping, the per-pad routing, the banks, the sync
and the publishing spine already exist. What's missing is a clock, a loop, and a record
button.

And what it becomes isn't an MPC clone. It's an MPC **whose raw material is the records
you're playing, sliced by stem, in time** — which is what remix-native actually means,
and is not available anywhere else.
