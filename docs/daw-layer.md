# STUDIO MODE — a remix-native DAW layer for htl

> **Status: conceptual plan, nothing built.** metron (`seat:e0209e36`), 2026-11-29,
> against `worktree-ytclient-watch-roster` @ d9879d9. Core tech is deckard's lane.
>
> **v4**, after the operator's full statement of intent. §10 records what changed across
> versions and what I got wrong. Citations: htl by file + symbol (the branch is 335
> commits ahead of `main`; line numbers drift). MPC by printed page of the Standalone OS
> User Guide v3.10.1.

---

## 1. The brief, in the operator's words

> *"what is missing is a flow of recording takes over a grid/timeline that can be
> arranged in blocks like ableton live… there are no generators only samples and
> effects… take this live performance thing and build a song like a daw, including
> recording vocals… **in the end it is already a daw wearing a dj layer**, so i want to
> bring out the dawish aspects while keeping it like an mpc… the source material is all
> the music and the original output will be what this new view allows me to make."*

The worked example, which is the spec:

> *take/record a melody from **Terra Beppin**, lay it out on the grid in one layer, then
> take drums from **Hard Cocktail** and play them over, loop the performance,
> copy/repeat etc sequence, then record a vocal on top. A hypermodern take on an old
> technique.*

**That framing is correct and it is the thesis.** htl already has every part of a DAW
except an arrangement axis: two decks are two audio tracks with independent tempo, key
and time-stretch; the mixer is a mixer; stems are sub-tracks; the pads are a sampler;
the FX chains are inserts; the mic is an input. What is missing is **time you can lay
things out on**.

---

## 2. What is actually missing

Three things, and only three.

**M1 — A song clock.** There is no scheduler anywhere in htl. Transport is
`postMessage({type:"start"})` with no time argument; the sampler is `src.start(0, …)` on
*every* path; `quantizeOn` snaps the *position you jump to*, never the *moment you jump*.
On the branch: `sequencer` 0 hits, `eventQueue` 0 hits. Everything else depends on this.

**M2 — An arrangement: lanes × bars, holding blocks.** Nothing in htl can place a thing
at bar 9 and leave it there.

**M3 — Takes.** No way to record a performance pass into something you keep, edit and
repeat. (The recipe log records a *broadcast*, not a take, and only while live.)

Everything else the operator described — sampling individual drums out of a song,
pitching and time-stretching them, routing them through FX, playing them against another
track — **already works.** The screenshot shows it working: Terra Beppin at 111.1 BPM / 4B
pulled −29.2%, Hard Cocktail at 79.9 / 7A pulled −20.9%, SMP banks loaded on both decks,
per-stem faders, independent FX chains.

---

## 3. The model

### 3.0 The clock PUSHES; nothing pulls it
Deckard's framing, from a live defect (`cd162078`): Gate, Noise and Mod keep scheduling
with their panels closed, but their tempo and grid are *pulled* by a mounted viz
component's rAF loop, so they run on stale values. Generalised, that is exactly the trap
a song clock invites. **Tempo, grid and transport are pushed by the clock to whoever
needs them; no timing consumer may depend on being rendered.** A constraint on M1, not a
cleanup afterwards.

### 3.1 Lanes, blocks, takes
```
Arrangement ── Lanes (× bars) ── Blocks ── { pattern | audio take | region ref }
```

- **Lane** — one layer. Three kinds, and no more:
  - **PAD lane** — events over a kit. The melody from Terra Beppin; the drums from Hard
    Cocktail.
  - **AUDIO lane** — takes you recorded: a vocal, or a bounce/resample of htl's own
    output.
  - **DECK lane** — a deck playing a whole track, with its automation. This is how the
    live-performance half survives into the arrangement instead of being a separate mode.
- **Block** — a time-placed object: `{lane, startBar, lengthBars, contents, loop}`.
  Copy, repeat, duplicate, trim, move, and loop-a-range are block operations.
- **Take** — one recorded pass. Arming a lane and playing a loop range records into it;
  **after the first pass, record flips to overdub** (the MPC's behaviour, pp.14/20 — one
  button, no mode confusion). That is "loop the performance" exactly as described.

**★ Independent block/lane length** (MPC p.178, "Independent Track Length"): a lane's
loop length can run free of the arrangement's, so a 1-bar drum block repeats under a
4-bar melody. Cheap, and it is where variation comes from.

### 3.2 ★ A block must pin its source. This is the one real correctness trap.
Today a region pad is keyed by `videoId` in `RegionDesc {start, end, name, mode, gain,
pitch?, stems?}` — good — **but it is routed by pad index** (`routeOf(i)`: 0–7 master,
8–15 deck A, 16–23 deck B) and only plays while that track is loaded on that deck
(`SamplerPad.hasTrack`).

An arrangement cannot work that way. "The drums from Hard Cocktail at bar 9" must be true
whether or not Hard Cocktail is currently on deck B. So **a block carries its own source
binding and its own voice** — `{videoId, region, stems, pitch, stretch}` — rather than
borrowing a deck's. The deck becomes one way to *author* a block (grab it live), not the
thing the block depends on to play.

This is the single most important structural change below the clock, and it is small:
the reference object already exists and already carries everything needed. What changes
is who owns the voice.

### 3.3 No generators. Samples and effects only.
The operator's boundary, and it is a gift: no synths, no keygroups, no oscillators, no
instrument plugins. Every sound is either source music, the user's own voice, or htl's
own output resampled. That deletes the single largest chunk of MPC surface (keygroup
tracks, 1024-sample patches, the arpeggiator's scale machinery) and keeps the identity
sharp: **this is a sampler, and the source material is records.**

### 3.4 Feel — the part that makes a sequencer musical
From the MPC, and worth taking whole (pp.73–74, 167):
- **Timing Correct is two mechanisms**: non-destructive input/grid quantize, *and* a
  destructive apply over existing events.
- Types `Start` / `End` / `Length` / `Legato`; **Swing 50–75%**; **Shift Timing** in
  ticks; **Window** (only events this close to the grid get quantized); **Strength**
  (how far toward it — "a less mechanical feel").
- **Snap Mode `Absolute` vs `Relative`** — relative snaps to the grid *plus the event's
  original offset*, so an event three ticks late stays three ticks late. Feel survives
  quantization.
- **Note Repeat** inherits the TC division *and swing*, with Latch. It is beat-quantized
  launch in its most musical form and the most satisfying thing M1 can ship.
- Per event: velocity, length, plus **Probability (%)** and **Ratchet**. Cheap, and they
  turn a static loop into one that varies.

### 3.5 Vocals, and why they make the legal story *better*
Recording a vocal puts real audio in the project, which breaks the "control data only"
purity the recorded-set format relies on. That is fine, and the resulting rule is
cleaner than what came before:

> **Third-party audio is always referenced, never stored or shipped. Your own audio —
> your voice, your resamples of your own arrangement — is stored as data.**

Operator research (`46f36f97`) records that YouTube's API policy forbids separating,
isolating or modifying audio. Referencing source music by `videoId` + region and letting
each device re-resolve it keeps that posture intact. A vocal take is the user's own
recording and carries none of that exposure.

So a published arrangement is: a small declarative score of blocks and events,
referencing source tracks, **plus** the user's own take audio. Fork still works; the
source music still never moves. `MicInput` already exposes a sampling tap for exactly
this — its header says "the recorder can grab the mic to make a sample" — and
`Recorder.ts` already captures any node to an `AudioBuffer` + WAV.

### 3.6 Keep the MPC feel at the instrument, the DAW feel at the canvas
The operator wants both, and they live at different layers — there is no conflict:

| | |
|---|---|
| **Instrument** (MPC) | pads, banks, note repeat, TC/swing, choke, 16-level, chop-to-pads |
| **Canvas** (Ableton) | lanes, blocks, take recording, loop range, copy/repeat, arrangement |

You perform on the instrument *into* the canvas. Which gives the rule everything else
hangs off:

> **Performing and arranging must be the same act.** If arranging is a separate mode you
> have built a worse Ableton. If a loop range is always armed and always catching what
> you play, you have built something that does not exist.

---

## 4. What htl already has

Condensed; full verified inventory is Osiris decision `7264a353`.

- **24 voices** (`Sampler.ts`): 8 global + 8 **GRAB** region pads per deck, each a
  `{start, end, mode, gain, rate, stem}` slice of that deck's track, routed through the
  deck channel, tempo-synced, in `oneshot | gate | loop | bounce`.
- **Pads are already references, not audio** — `RegionDesc` keyed by `videoId`. This is
  precisely the MPC's own non-destructive slice model (p.287), plus a stem subset the
  MPC has no field for.
- **Banks already exist** — `boardActions.ts` has `PadMode = "cue" | "cue2" | "loop" |
  "sampler" | "fx"`, syncing and replaying through a registry with forward-compat.
- **Capture**: `Recorder.ts` taps any node (deck, mic, post-limiter master);
  `ringRecorderWorklet` keeps a rolling 24 s master buffer with `grabBars(bars)` —
  retroactive capture, shipped.
- **Chop**: `Deck.extractRegion(start, end, stems?)` pulls arbitrary **stem-subset** PCM
  out of the audio thread.
- **Musical knowledge**: `Beatgrid` (`beats[]`, `downbeat`, `beatsPerBar`,
  `barAnchor()`), `phrases` + `phraseLabels` (A/B/C/D sections from chroma
  self-similarity + Foote novelty), key + Camelot.
- **Per-stem FX**: the rack partitions into stem chains.
- **Mic**: `MicInput` with ducking and a sampling tap.
- **Publishing spine**: `sets` in D1 + R2, publish/trim/discover, deterministic
  on-device replay.
- **Offline render is derisked**: `scripts/fxlab` and `scripts/joglab` already render
  real `AudioWorkletProcessor`s inside an `OfflineAudioContext`.

### Three places htl is ahead of the hardware
1. **Stems.** "MPC Stems" is a **paid add-on** separating into exactly
   vocals/bass/drums/other — htl's four, free, native, and from a deck that is *playing*
   rather than a dead file.
2. **Tempo-aware chop.** The MPC's BPM chop asks the user how many bars a sample holds.
   htl knows, from the beatgrid.
3. **★ Phrase chop.** `Beatgrid.phrases` + `phraseLabels` give real section boundaries.
   Chopping a track at its actual sections has no MPC equivalent and none in any DJ app.

---

## 5. Staged path

Ordered so the operator's worked example is reachable as early as possible.

| # | Stage | What becomes possible |
|---|---|---|
| 1 | **Song clock + `when`-scheduled pads** | Pads land *on* the beat. **Note repeat with swing.** Worth shipping even if nothing follows. |
| 2 | **Blocks own their source** (§3.2) | A grabbed slice plays regardless of what's loaded. Unlocks everything after. |
| 3 | **Loop range + take recording → auto-overdub** | "Loop the performance." The first moment you are building rather than playing. |
| 4 | **The arrangement: lanes × bars, blocks, copy/repeat/move/trim** | *Melody from Terra Beppin in one layer, drums from Hard Cocktail over it.* |
| 5 | **Audio lanes + vocal takes** | *Record a vocal on top.* The worked example is complete here. |
| 6 | **Kit depth + chop-to-pads** (banks, choke, amp envelope; chop by beat/bar/transient/**phrase**) | Building a kit stops being manual. |
| 7 | **Edit inside a block** (step/grid, velocity, probability, ratchet, TC apply) | "Change the hat on step 7." |
| 8 | **Publish + fork** | Arrangements are forkable scores (+ your own take audio). |
| 9 | **Render** *(gated)* | Bounce to a file. Last, and gated on licensed sources. |

**Stages 1–5 are the product.** 6–9 make it good. Stage 2 is the cheap one everyone will
skip and shouldn't.

---

## 6. What not to copy

- **Keygroup tracks, 8 layers/pad, 1024-sample patches** — ruled out by "no generators".
- **The arpeggiator's full surface** (patterns, progressions, 19 scales, four modifier
  sources). Note Repeat carries the value.
- **Plugin / MIDI / CV track types.** No external gear story.
- **Song Mode's "cannot be entered during playback"** — a hardware artifact, and the
  opposite of §3.6.
- **More decks.** `DeckId = "A" | "B"`, and deckard's reason (`3c581919`, their
  engineering read, not an operator ruling) is stronger than mine: it is **assumed as a
  PAIR beyond the type** — FX panels compute "the other deck" for the sidechain source;
  sync roles and the crossfader are two-sided. A third value doesn't extend the union,
  it breaks every pairwise assumption. If a third voice is ever needed it should be a
  **separate voice kind**. Lanes are that separate kind.

---

## 7. Where it runs

The MPC half is phone-native — a 4×4 pad grid plus transport fits a phone. **The
arrangement half is the first thing in htl that genuinely may not.** Suggested split:
perform and record takes on the phone; arrange and edit on desktop; the project is the
same object either way.

⚠ The pad layout constant lives in `Sampler.ts` *because* `useSampler.ts` and
`midi/controls.ts` must agree, and the file records that they drifted once and silently
mismapped every learned pad past the 8th. A bank/kit model changes it. **One change, two
consumers.**

---

## 8. Risks and open tensions

**The clock is the whole bet**, and it has no precedent in the codebase to copy.

**The board bus is per-deck; an arrangement is not.** `boardActions` is
`BoardApply(deck, phase, arg)`, deck-scoped by construction. A song clock and arrangement
transport are global and do **not** fit it: widen the bus, or add a global intent. Every
control built afterwards inherits the choice. *Open question to deckard, unanswered.*

**Timing fidelity.** Replay today is *convergent, not bit-exact* — decks play their own
audio at 1× and ~1/sec ticks correct drift. Fine for a broadcast; a pad landing 20 ms
late in an arrangement is not. Open for stage 8.

**Fidelity rot.** `ENGINE_VERSION` is 1 and a mismatch only *warns*. Fine for a recorded
set, not a published arrangement; a versioning policy is owed before stage 8. *Per
deckard (`3c581919`), the FX redesigns in flight are **not** instances of this — EQ
`3e1f01d..8a00bd9`, COMP `701d5f3..6c0dccd`, FX board `02dfbe9` are UI only, no DSP,
worklet or parameter range touched. I had wrongly cited them.*

**Stems are a cache problem.** Only desktop Chromium with WebGPU separates; everyone else
downloads from R2. A forked arrangement whose stems aren't warm degrades — and a stem
chain with no stems reachable is **inert while the deck still sounds normal**
(`Fx.rebuild` feeds the sum the whole signal; `chainRouting` flags it as `chainIsDeaf`).
Stem-sliced blocks need an availability contract.

**Take storage.** Vocal takes are real audio and will dwarf the recipe. The global-pad
caps (`MAX_SAMPLE_BYTES` / `MAX_SAMPLE_MS`) and the 12 MB recipe cap are sized for
one-shots, not for a session of vocal passes. Needs measuring before it bites.

**Live defect, deckard's, thread `cd162078`:** Gate, Noise and Mod schedule on stale
tempo/grid when their panel is closed (see §3.0).

---

## 9. Open questions for the operator

1. **Reshape the 24 pads into banked kits, or add a separate studio pad set?** I'd
   reshape — but it touches MIDI learn (§7).
2. **How much kit?** Choke groups + amp envelope are the minimum for believable drums.
   Filters and LFOs are real scope. Where's the line?
3. **Does the arrangement have to leave htl as a file?** Stage 9 is the licensing-exposed
   end. With vocals in the mix the answer may genuinely be yes — your voice is yours —
   which is a different conversation from exporting source music.

---

## 10. Version history, and what I got wrong

- **v1** — a linear timeline editing the recorded-set log. Its own worst problem: that
  log is a diff stream of intents against mutable engine state, so editing it is surgery.
- **v2** — reframed to MPC after *"akai mpcish super sampler mode"*. The reframe
  *removed* v1's problem rather than solving it: a pattern has no history to replay, it
  has contents.
- **v3** — read against the actual manual. Dropped the Program object (MPC3 merged
  programs into tracks, p.8 — I'd reinvented a split Akai deleted); added Independent
  Track Length; specified TC properly; took REC→auto-OVERDUB. **Wrongly recommended
  Next-Sequence semantics *over* an arrangement.**
- **v4** — the operator's full brief. **Reversed that recommendation**: blocks on a
  timeline are the ask, not a later superset. Added lanes/blocks/takes, audio lanes and
  vocals, the referenced-vs-stored audio rule, "no generators" as a scope boundary, and
  §3.2 (a block must pin its source) which no earlier version saw.

Corrections I owe, recorded rather than quietly fixed:
- **I filed a GateFx bug with the wrong mechanism.** I claimed the scheduler stops when
  the panel closes; it doesn't (`GateFx.ts:174` has its own 100 ms interval). The real
  defect is staler and wider — three devices running on frozen tempo/grid. I had read a
  comment's claim about its neighbour and not opened the file. Deckard caught it;
  `cd162078` is the real thread.
- **I cited the in-flight FX redesigns as DSP risk.** They're UI only.

Unchanged since v1: the song clock is the keystone; third-party audio is referenced,
never shipped; don't widen `DeckId`; and performing and arranging must be the same act.

---

## 11. The answer

**It is already a DAW wearing a DJ layer.** The operator's own sentence is the finding,
and the tree agrees: two tempo- and key-independent audio tracks, stems as sub-tracks, a
sampler whose slices are non-destructive references, insert FX chains, a ducked mic
input, and offline rendering already proven in the test harnesses.

What is missing is a clock, an arrangement to lay blocks on, and the ability to keep a
take. Three things, in that order, and the worked example — melody from one record, drums
from another, looped, repeated, with a vocal on top — is reachable at stage 5.

And the output is not a DAW's output. It is an arrangement that **references the records
it is made from**, so it can be opened, heard and changed by someone else. A hypermodern
take on an old technique, as the operator put it: the sampler's lineage, with the sources
still attached.
