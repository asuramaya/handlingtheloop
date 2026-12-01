# STUDIO MODE — a remix-native DAW layer for htl

> **Status: conceptual plan, nothing built.** metron (`seat:e0209e36`), 2026-11-29,
> against `worktree-ytclient-watch-roster` @ d9879d9. Core tech is deckard's lane.
>
> **v4**, after the operator's full statement of intent. §13 records what changed across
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

## 5. Scale: the four hard constraints

Raised by the operator, and they are the real engineering content of this layer:
multiplayer with audio on the wire, bandwidth, mobile RAM, and how voicing coexists
with the chain system.

**Three of the four have one answer: MATERIALIZATION.** Extract and bake each block
once, locally, at the arrangement's tempo; play it back as a plain buffer. That single
decision resolves memory, CPU and most of the bandwidth question, and it keeps the
licensing posture intact.

### C1 — Audio on the wire
The current contract is control-only: each device fetches its own audio, and stems are
host-split then redistributed via R2.

**But audio already travels in htl — just not over the WebSocket.** It goes over R2/HTTP.
Stems do exactly this. So do global sampler pads: the protocol carries a `sampleId` and
*"the guest fetches the clip's bytes (same-account today, cross-account once …)"* — the
cross-account case is already a flagged gap, not a new idea.

So a vocal take is a global sample with a longer duration. The wire carries `takeId`;
R2 carries the bytes; peers fetch out of band. That is a CDN problem, not a WebSocket
problem, on a substrate already serving audio and stems.

**★ The three-way rule that answers bandwidth, RAM and licensing at once:**

| Kind | Travels how |
|---|---|
| **Source music** | **Referenced.** Each device fetches it and extracts **locally**. |
| **The user's own takes** (voice, resamples of their own arrangement) | **Uploaded to R2, fetched by peers.** Their audio; no third-party exposure. |
| **Materialized regions** (derived from source music) | **Mostly local**, by economics rather than by rule — see the correction below. |

> **★ Correction to an earlier draft of this section.** I wrote that derived third-party
> audio must *never* leave the device. That was wrong, and it contradicted htl's own
> practice: **stems are already host-separated and redistributed via R2** — that is the
> operator's stated architecture and the reason phones can use stems at all. So the
> posture question was settled by the stems precedent, not by me, and derived audio can
> travel on the same footing inside the same access control.
>
> What actually differs is **reuse**, and that is an economics argument, not a legal
> one: a stem is *track-level* and reused by everyone who ever loads that track, so
> shipping it pays for itself many times over. A materialized block is
> *arrangement-specific* — this region, these stems, this tempo — so its cache-hit rate
> across users is near zero and shipping it rarely pays. Hence: **stems are the shared
> derived layer; materialized blocks are local by default, with R2 as an assist for a
> device that cannot bake them itself.**

**Consistency model:** an arrangement is *strictly* consistent in control data and
*eventually* consistent in audio. Blocks carry a readiness state. htl already has this
vocabulary for stems (`chainWaitingForStems` / `chainIsDeaf`) and should reuse it
rather than invent a second one.

### C2 — Audience: name the asymmetry, then defer it
A DJ set reconstructs on a listener's device because the listener resolves the *same
YouTube sources*. A studio arrangement contains user audio plus many per-block
references, so join cost is high and climbing — and the obvious alternative, streaming a
mixdown, is exactly what policy forbids.

**Recommendation: audience is out of scope for studio mode v1, explicitly.** The DJ-set
broadcast path stays exactly as it is. Studio mode is a small-N collaborative surface.
Stating that now is better than letting it become a silent blocker on everything else.

### C3 — Mobile RAM: the constraint that actually threatens the design
Today whole-track PCM is resident in the stretch worklet. **There is no pager.** (Checked:
OPFS appears nowhere in the audio path — only in `DebugTab.tsx`. `docs/stems.md` is
correct that no pager exists; the ROADMAP's "sliding-window OPFS paging keeps resident
PCM under a byte budget" does **not** describe the tree. `docs/engine-stem-paging.md` is
explicitly labelled design-not-built.) `trackCache` holds `MAX_ENTRIES = isMobile() ? 2 :
16`, and the iOS OOM thread `971d5eb2` is still open.

So the naive arrangement — every source track resident — is simply impossible on a
phone. But:

> **★ A block is a short region, not a track.** "Bars 17–19 of Terra Beppin, drums
> only" is about four seconds of one stem, not a 3:14 song. `Deck.extractRegion(start,
> end, stems?)` already returns exactly that.

**The working set is the sum of the blocks' regions, not the sum of the source tracks.**
That is an order-of-magnitude reduction and it is the clever engineering the problem
demands — and it needs no new DSP, only a different question asked of an existing
function.

The cost is a **materialization step**: opening an arrangement loads each distinct
source *one at a time*, extracts the regions that reference it, and releases it. That is
cache warming — bounded, resumable, and progress-reportable — not residency.

Store materialized PCM in **IndexedDB**, which htl already uses for its audio cache and
which works on iOS — not OPFS, which is unused in the audio path today.

### C4 — Voicing vs the chain system: it resolves by *not* generalizing
The worry is that lanes need FX while the rack is built around a deck's four-stem
partition. The resolution is a noticing, not a mechanism:

> **A stem chain exists because a deck plays a full mix that has to be split. A block is
> already a stem subset — the split happened upstream, at chop time.**

So a lane does not need stem chains. It needs a plain serial insert chain, which is
*strictly simpler* than what exists. The two mechanisms solve the same problem at
different moments and do not have to merge.

On voice cost: only blocks overlapping the playhead sound, and `AudioBufferSourceNode`
is cheap. Worklets are the expensive thing. Hence:

> **★ Materialize at the arrangement's tempo.** Extract *and* time-stretch once, offline,
> when the block is baked. Playback is then a plain buffer source at rate 1.0 — no
> realtime stretch, no per-lane worklet.

This is "warped and frozen", and it is why Ableton is cheap. The offline render path is
already proven in-tree (`scripts/fxlab`, `scripts/joglab` render real
`AudioWorkletProcessor`s inside an `OfflineAudioContext`); it just has never been wired
into the app.

The consequence is the load-bearing one: **the decks stay realtime, because you are
performing on them. The lanes are pre-baked.** Adding an arrangement therefore costs
roughly no steady-state CPU — the expense moves to a bounded, visible, one-off step.

### What this honestly costs
Offline render wired into the app (proven in a harness, never in the product); an
IndexedDB materialization cache with a byte budget and eviction; take upload/fetch plus
readiness states; a lane mixer tier with serial inserts. For multiplayer specifically:
**the score needs nothing new** — it is control data and the existing intent bus already
carries absolute setpoints — and the only genuinely new problem is take audio, which has
a known shape in the global-sample path.

### Recommended sequencing for the scale work
**Single-player studio first, multiplayer second, audience deferred.** Not because
multiplayer is unimportant, but because the score half is already solved by the existing
bus, and the audio half is a strictly smaller problem once materialization exists. Build
the thing that makes the audio small, then share it.

---

## 6. Building it multiplayer from commit one

> **Operator directive, 2026-11-29:** *"all devices are to be treated as primary, with
> exception of stem processing due to browser limitations on mobile which will be
> supported in the future… how to build this from the start so it is possible to
> maintain a multiplayer real time timeline and playback without breaking?"*

This retires "desktop-first". Two consequences before anything else:

**Materialization is not stage 6. It is the lane playback path, on every device, from
the first commit.** A phone cannot hold several source tracks resident, so the baked
path *is* the phone's path — and if desktop keeps a separate realtime-stretch fast path,
you have two playback engines that will diverge exactly where it is hardest to debug.
**One path, all devices.** Desktop's advantage is a bigger cache, nothing more.

**The decks stay realtime everywhere** (they already are). The only capability split in
the whole design is stem *separation*, which is the operator's stated exception — and
that split is already absorbed by R2 redistribution, so it never reaches the document.

### The seven invariants you cannot retrofit

Build these into stage 1 even while the UI is single-player. Each is nearly free now and
expensive-to-impossible later.

**I1 — The document is control data. Audio is never document state.** Already htl's law
for sets; make it law for arrangements.

**I2 — Every edit is an absolute setpoint on a stably-identified object. Never a delta.**
Not "move block right one bar" — `block/<id>.startBar = 17`. htl already holds this line
for intents (`protocol.ts`: every intent is an absolute setpoint *by design*, which is
exactly what makes `rebuildAt()` possible). Extend it to the arrangement: stable block
ids, last-writer-wins per field, tombstones for deletes. That is the simplest correct
CRDT and htl is already most of the way into it.

**I3 — Transport is a function, not a stream.** `position = f(epoch, tempoMap, playing)`
over the shared clock, computed independently by every device. Nobody is *told* the
playhead.

> **★ htl already has the hard half of this.** `src/htl/room/clockSync.ts` is a real
> NTP-style room clock — four-timestamp exchange, `offset = s − (c + rtt/2)`, and the
> smallest-RTT sample wins because "queueing only ever lengthens a leg, it never
> shortens one". Ticks are already stamped with **when the value was true** in
> room-server ms, so a follower computes where the host is *now* rather than comparing
> against a value of unknown age. A musical timeline is that same mechanism lifted from
> seconds to bars:beats:ticks. This is the single biggest reason the answer to "can this
> be multiplayer without breaking" is yes.

**I4 — ★ Readiness must never gate time.** A block whose audio is not ready is
**silent, and visibly so** — never buffering, never stalling, never waiting. The instant
one device pauses for audio, devices diverge in *time*, and that is the failure from
which a real-time timeline does not recover. Precedent exists and should be reused
rather than reinvented: the broadcast plane already degrades "uncached → graceful
full-track mix for everyone", and the rack already surfaces `chainIsDeaf`.

**I5 — Capability differences never enter the document.** The document says
`stems: ["drums"]`. Whether *this* device has that stem is a local availability
question answered by R2. A phone that cannot separate must still be able to open,
edit, and play the arrangement — just with some blocks silent until the cache warms.
This is precisely the operator's stem exception, generalised.

**I6 — Derived audio is content-addressed.**
`key = hash(sourceId, region, stems, tempo, stretchAlgo, engineVersion)`. This cannot be
retrofitted cheaply and buys three things at once: cache hits that are reliable rather
than hopeful; automatic invalidation when the engine changes (the `ENGINE_VERSION`
problem solved for free at the cache layer); and the *option* to serve a bake from R2
later without redesigning anything.

**I7 — Edits apply on a bar boundary.** An edit to a block that is currently sounding
takes effect at the next bar — launch-quantized, exactly as clip launch works. Two
people editing the same arrangement while it plays then converge **at the same musical
instant** on every device, with no locking and no mid-block glitch. This is what makes
"real-time timeline" tractable rather than a distributed-systems research project.

### What this costs in stage 1
Stable ids, absolute setpoints, LWW + tombstones, a transport computed from
`clockSync` rather than streamed, content-addressed bake keys, and a readiness state
that is cosmetic rather than temporal. None of it needs the sync UI to exist. All of it
is painful to add to a design that assumed otherwise.

### What R2 carries
The operator's point stands — R2 already absorbs htl's audio bottlenecks, and this layer
adds one new category rather than a new mechanism:

| | On R2 today | Added |
|---|---|---|
| Source audio by `videoId` | ✓ | — |
| Stems, host-separated | ✓ | — |
| Global sampler clips by `sampleId` | ✓ | — |
| **Vocal/resample takes** | — | **new, same shape as a global clip** |
| Materialized blocks | — | optional assist only (§5, C1) |

---

## 7. Staged path

Reordered for "all devices primary" (§6). Materialization moved from sixth to **second**
— it is the lane playback path on every device, not a scaling optimization, and the
earlier ordering quietly assumed a desktop.

**Stage 0 is not a stage — it is a set of rules that applies to every commit below:** the
seven invariants of §6. Absolute setpoints, stable ids, transport as a function of
`clockSync`, content-addressed bake keys, readiness that is cosmetic rather than
temporal, and bar-quantized edit application. They cost almost nothing to honour from
the start and cannot be added afterwards.

| # | Stage | What becomes possible |
|---|---|---|
| 1 | **Song clock + `when`-scheduled pads**, transport computed from `clockSync` | Pads land *on* the beat. **Note repeat with swing.** Worth shipping even if nothing follows — and it is already multiplayer-shaped. |
| 2 | **Blocks own their source** (§3.2) **+ materialization** (§5): offline extract + warp to project tempo, content-addressed IndexedDB cache, budget and eviction | A grabbed slice plays regardless of what's loaded, on a phone, at rate 1.0. Everything after rests on this. |
| 3 | **Loop range + take recording → auto-overdub** | "Loop the performance." The first moment you are building rather than playing. |
| 4 | **The arrangement: lanes × bars, blocks, copy/repeat/move/trim** | *Melody from Terra Beppin in one layer, drums from Hard Cocktail over it.* |
| 5 | **Audio lanes + vocal takes** (R2, same shape as a global clip) | *Record a vocal on top.* The worked example is complete here. |
| 6 | **Multiplayer studio** (score over the existing bus; takes via R2; readiness UI) | Two people build one arrangement. Small, because §6 was honoured from stage 1. |
| 7 | **Kit depth + chop-to-pads** (banks, choke, amp envelope; chop by beat/bar/transient/**phrase**) | Building a kit stops being manual. |
| 8 | **Edit inside a block** (step/grid, velocity, probability, ratchet, TC apply) | "Change the hat on step 7." |
| 9 | **Publish + fork** | Arrangements are forkable scores (+ your own take audio). |
| 10 | **Render** *(gated)* | Bounce to a file. Last, and gated on licensed sources. |

**Stages 1–5 are the product**; the worked example lands at 5, and it lands on a phone
rather than only on a desktop.

**Why multiplayer is stage 6 and not stage 1.** Not because it is deferred — because by
stage 5 almost all of it is already done. The score is control data on a bus that
already carries absolute setpoints; the clock is already shared and already stamped; the
takes ride the global-clip path. Stage 6 is the UI for a capability the invariants
granted for free. **The way to not break multiplayer is to obey §6 from commit one, not
to build multiplayer first.**

---

## 8. Where to start

Four moves. The first is a measurement, not code, and the fourth is audible.

### Step 0 — MEASURE FIRST: is sample-accurate scheduling achievable in this engine?
**One day, no product code, and it can kill or green-light the whole plan.**

Every stage rests on one unproven assumption: that htl can schedule audio events against
a clock to musical accuracy, in a browser, on a phone. Nothing in the tree does this
today, so nothing in the tree proves it.

The harness already exists. `scripts/fxlab/harness.ts` and `scripts/joglab/harness.ts`
run real `AudioWorkletProcessor`s inside an `OfflineAudioContext` and already call
`startRendering()`. Add `scripts/clocklab`:

- Schedule N `AudioBufferSourceNode`s at exact `when` values — 1/16 notes over 60 s at
  several tempos.
- Measure **intended `when` vs. actual onset** in the rendered buffer.
- Run it twice: **offline** (the floor — this should be exact) and **realtime** (the
  real question).
- Repeat on a phone, because that is the number that decides "all devices primary".

Acceptance: realtime onset error bounded and stable — single-digit milliseconds, no
drift over 60 s. Report the distribution, not the mean.

★ Report what a *failure* would mean before running it, so the result can go either way:
if realtime error is large or drifts, the lanes must be driven by a worklet rather than
by main-thread scheduling, which is a bigger stage 1 and should be known now rather than
discovered at stage 4.

#### ✅ RESULT (2026-11-30, desktop headless Chromium 151) — no worklet needed
`node scripts/clocklab/clocklab.mjs --seconds 60` plus a `--loads spikes` look-ahead sweep.
Onsets are stamped in-graph, so output latency (32–40 ms, constant) is excluded.

| Condition | Result |
|---|---|
| Offline, 90/120/174 BPM | **0 frames** error, 0 drift — `start(when)` is frame-exact |
| Realtime, idle | **0.00 ms**, all tempos |
| Realtime, htl-like draw load (16 ms busy per frame) | **0.00 ms**, 0 late schedules, all tempos |
| Realtime, + 40–120 ms stalls, look-ahead **100 ms** | **fails**: 14–41 late schedules/min, p99 27–56 ms, max 129 ms, one collision |
| Same stalls, look-ahead **250 ms** | 0 late, 0.00 ms — *marginal* (worst wake gap 273 ms) |
| Same stalls, look-ahead **500 / 1000 ms** | **0 late, 0.00 ms**, wake gaps up to 328 ms absorbed |

**Verdict:** main-thread lookahead scheduling is exact provided the look-ahead exceeds
the longest main-thread stall. Stage 1 stands as written; no worklet scheduler. That
splits step 2 into two tiers:
- **Lanes** (known in advance) schedule **~1 s ahead**. Free, because edits already
  apply on a bar boundary (§6 I7): an edit takes the first bar line *beyond* the
  scheduled horizon.
- **Live pads** cannot be scheduled ahead; a stall at the instant of a tap delays that
  hit. That is a property of live input, not of the design.

**Instrument note:** the first full run paired onsets greedily by time, and one missed
detection shifted every later pairing by a slot — reporting "0 late schedules, every
error 86.21 ms" (exactly a 16th at 174 BPM). Impulse amplitudes now encode their event
index, so pairing is exact and coincident late events register as *collisions*.

**Still open:** the same run on a **phone** (`scripts/phonelab` + `lanproxy`). Phone
main threads stall longer; the 1 s lane tier is the margin, the number has to confirm it.

### Step 1 — `SongClock`: pure, headless, exhaustively tested
No audio, no React, no `AudioContext`. A module that owns `tempoMap`, `timeSignature`,
`epochServerMs` and `playing`, and exposes two inverse functions:

```
positionAt(serverMs)      → {bar, beat, tick}
timeOf({bar,beat,tick})   → serverMs
```

This is where invariant **I3** lives: the transport is a *function over the shared
clock*, not a stream of positions. Building it this way costs nothing extra now and is
what makes stage 6 cheap.

Two rules at this step, both from §6 and both easy to violate by accident:
- **No delta API.** `setTempo(bpm)`, never `nudgeTempo(±)`. (I2)
- **Server-ms epoch from the start**, fed by `clockSync` — even though nothing is
  multiplayer yet. A clock keyed to local time cannot be converted later without
  touching every caller.

Acceptance: property tests. Round-trip `timeOf(positionAt(t)) === t` across tempo
changes; a 4/4 bar at 120 BPM is exactly 2.000 s; monotonicity; zero accumulated drift
over ten simulated minutes.

### Step 2 — The scheduler: engine-owned, lookahead, never React-clocked
The standard web-audio pattern: a timer wakes every ~25 ms and schedules everything
falling in the next ~100 ms with an exact `when`.

**It must be owned by the engine, not by a component.** `GateFx.tick()` is the pattern
to copy for the lookahead write, and `cd162078` is the mistake not to repeat — Gate,
Noise and Mod take their tempo/grid from a *mounted viz*, so they run stale when the
panel closes. §3.0: the clock pushes; nothing pulls.

**Recommendation on the open bus question** (previously left for deckard): the clock is
global, and `boardActions` is `BoardApply(deck, phase, arg)` — deck-scoped by
construction. Don't widen it. Add a **sibling registry for global actions**, same
register/apply shape, no deck argument. The deck bus stays honest, transport gets a
proper home, and the forward-compat property (unknown action no-ops) is preserved.

### Step 3 — Note repeat + launch-quantized loops: the first thing you can hear
`Sampler.play()` was `src.start(0, …)` on every path; it now takes a `when`.

> **★ Corrected 2026-11-30.** The earlier text here said hand-played pads should "fire at
> the next TC division instead of immediately." **That is wrong for drum hits.** On an
> MPC a pad *sounds* the instant it is struck; Timing Correct moves the *recorded* note
> (manual pp.73–74). Delaying the sound to the next 16th would make the instrument feel
> late. Grid-timed *sounding* is right in exactly two places:
> - **Note repeat** — a held pad retriggering on the grid, inheriting the TC division
>   **and swing (50–75%)**.
> - **Launch quantize for loop pads** — a looping slice starts on the next beat or bar,
>   like clip launch. A press a hair *after* the line starts *now*, offset into the loop,
>   phase-aligned, instead of waiting a whole bar.
>
> Hand-played one-shots stay immediate; quantizing them belongs to recording (stage 3).

**Built (2026-11-30, branch `daw-layer-design`):** `Sampler.play(… when)` — a scheduled
hit chokes the previous voice *at* `when` rather than at the call, and `play` returns a
canceller for the scheduler's `reset()`. `src/htl/clock/noteRepeat.ts` — divisions incl.
triplets, swing over division pairs (bar-aligned), stable per-(pad, tick) event ids, and
`launchTick` returning `{tick, offsetTicks, late}`. **Not yet wired into the UI** — that
needs a running clock in DJ mode (see below).

Acceptance: on glass. Note repeat at 1/16 with swing at 58% produces visibly alternating
intervals in a capture; a loop pad pressed just after a bar line starts in phase.

**Settled (operator, 2026-11-30, decision 3efa87e3):** in DJ mode a pad follows **its
own deck's grid**. Built: `deckClock.ts` turns a deck's beatgrid, playhead and rate into
a SongClock state; `padPerformer.ts` runs one LIVE-tier scheduler per deck.

**Wired (2026-11-30):**
- `Deck.padClock()` — the deck's clock on an **audio-context-ms time base**. `position()`
  is defined on `ctx.currentTime` and a pad is scheduled on `ctx.currentTime`, so both share
  one clock and one output latency. Routing through `getOutputTimestamp` would have shifted
  every pad by the output latency against the deck it locks to.
- `AudioEngine.pads` (a `PadPerformer`) — fed from the existing 80 ms sync tick by
  `pushPadClocks()`, which pushes **only when the clock moved** (`clockMoved`: compares
  where each state puts the music now and 250 ms out, 1 ms tolerance). Each push re-plans
  queued hits, so an unconditional push would cancel and re-voice them every tick.
- `engine.padVoice` — bound by `useSampler`, which owns buffers; `playRegion` takes a
  `when` and returns a canceller that also works before async PCM arrives.
- UI: SMP mode shows a `1/4 1/8 1/16 1/32 T` row; with a division armed, holding a
  region pad repeats it. Global pads have no deck, so no grid, and are not offered repeat.
- **Local only:** repeat hits are not emitted to the room. The right wire form is
  hold/release as control intents, with each board running its own performer.

**Measured in the real engine** (`scripts/clocklab/padaccept.mjs`, headless Chromium, no
React): two decks 0.3 s apart, a pad held on each at 1/16. Steps are 125.000 ms; after a
+6% tempo move they are 117.92 ms (expected 117.92). Every hit is within one render quantum
(0–2.67 ms, run to run; the tap's own calibration resolution) of **its own** deck's grid,
deck B's hits sit 52.7 ms off deck A's grid, and nothing sounds after release.
Mutation-checked: feeding deck A's clock to deck B fails it (50 ms).

**Built (2026-11-30): loop the performance, per deck.** `studio/takeLooper.ts` plus
`AudioEngine.takes`. The SMP row has `LEN · REC · CLR`:
- REC lays an N-bar loop on the deck's next bar line, records hand hits and note-repeat
  hits, flips to OVERDUB on the first wrap, and plays the take back on that deck's grid.
- SHIFT+REC undoes the last take.
- Real-engine acceptance: `scripts/clocklab/takeaccept.mjs` PASS.

Two rules the measurements forced:
- **A struck hit is never replayed on its own pass.** It already sounded, and a hit
  quantized slightly ahead would otherwise double.
- **A repeat hit recorded at plan time is retracted if its voice is withdrawn.** The
  first real-engine run caught a released repeat leaving a phantom hit on the next
  downbeat.

Local only. Next for multiplayer: take events become notes in a pattern block of the
arrangement document (`arrangement.ts` `putNote`), so the wire carries control data
and every board plays the take off its own copy of the deck.

**Multiplayer, end to end (2026-11-30; operator: "multiplayer has to work for everything
being built end to end").**
- Take loops and note repeat ride the `board` intent (`studio/takeWire.ts`).
- Takes ride the board snapshot: packed, at most 1024 events, with a 3 s merge window
  so a stale snapshot can't undo a live op.
- Proven three ways: DjRoom tests on real room code, two-board unit tests, and
  `scripts/clocklab/roomaccept.mjs` (two real engines).

**Studio mode, slice 1 (2026-11-30).** `studio/studio.ts`, `AudioEngine.studio`, and the
SONG panel (chin "Song"; a pad's menu sends it "→♪").
- **One CRDT for the song:** lanes, region blocks and the transport, as per-field LWW
  setpoints on server-time stamps. Live edits, late joiners and conflicting presses all
  merge the same way.
- **Bakes:** every board bakes each block from its own copy of the source track.
- **Playback:** blocks play at songBpm/srcBpm.
- **Start alignment:** PLAY anchors 150 ms past the earliest schedulable moment. Without
  that, a voice started "now" landed 46 ms late, by the output latency.
- **Late messages:** a board that hears PLAY after the lead chases into the song.
- **Measured:** `scripts/clocklab/songaccept.mjs` shows both boards within 2.2 ms of the
  song grid.

Open:
- A board whose decks do not hold a block's source track cannot bake it. It stays silent
  until it loads that track. An off-deck fetch-and-decode is needed.
- Song edits are gated as deck-A gestures, so a co-DJ granted only deck B cannot edit
  the song.
- Switching from solo to a room changes the transport's time base (performance clock →
  server clock).
- Still to come: vocal recording.

**Built (2026-12-01): record into an armed track** (operator ruling 680f383b, "arm a track first
like ableton"). Arm ● a track, press record ●, and play the pads. Stop lays the take down as one
**pad clip**: whole bars, Timing-Corrected to 1/16, carrying its own kit (each pad's slice, tempo,
pitch and gain). Clips move, copy, repeat and export like audio blocks.

**Built (2026-12-01): CAPTURE and deck loops into the song** (step 2 of the agreed order).
- **The studio always listens.** Every pad this board plays (hand hits and its own note repeat;
  never a remote board's) is kept in a local buffer, whether or not anything is recording.
- **⟲ CAPTURE** in the song transport turns the *last phrase* into a clip. The phrase ends at a
  pause longer than 4 s, and at most 16 bars are kept. Where the clip lands depends on what is
  known about where the hits were played:
  1. The song was running → exactly where you played it.
  2. Every hit sat on one deck's running grid → the clip's bars are that deck's bars, laid at the
     playhead's bar.
  3. Neither → the first hit is the clip's "1", at the song tempo.
- **Tempo seeding.** The first clip in an empty song sets the song to the tempo it was played at,
  the way a sent region does.
- **Deck loops.** A deck's take loop (SMP REC) appears as a chip next to ⟲. Click it to put it on
  the armed track at the playhead, or drag it (or ⟲) onto any track and bar; a drop on "+ Track"
  makes a new track. The SMP menu also has "→♪ loop to song".
- **Where it goes.** The armed track by default; with nothing armed, a new track.
- **Multiplayer.** A placed clip is an ordinary song edit, so it crosses the room and rides the
  snapshot. The capture buffer is local, like arm.
- **Verified.** `capture.test.ts` (13 tests, mutation-checked). `scripts/clocklab/captureaccept.mjs`
  runs two real engines: pads played over a stopped song land on a deck's beats 2 and 4.5, are
  captured as [960, 3360], and both boards then play the clip within 4.5 ms of the song grid.
  With the deck grid removed, the harness fails by 250–500 ms.

**Built (2026-12-01): clip editing like Ableton's arrangement** (step 3 of the agreed order).

*Edges.*
- The right edge sets a clip's length; a loop repeats to fill it.
- The left edge trims in, or (for a loop) extends out, and the content stays where it was on the
  grid. This needs a content offset, `Block.offsetTicks`: the first hit starts `into` its content.
  The scheduler (`blockEvents`), the chase (`blockHitAt`), pad clips (`padClipHits`) and the export
  all honor it.
- A one-shot can't extend before the start of its content.

*Snap.* The grid follows the zoom (AUTO: bar → beat → 1/8 → 1/16), or is fixed. Shift while
dragging places freely. The snap step is drawn faintly under the bar lines.

*Selection.*
- Click selects; Shift or Ctrl/⌘-click adds or toggles; dragging on empty timeline draws a box.
- Dragging a selection moves it, across tracks too; Ctrl/⌘-drag copies it. Not Alt: a bare Alt
  toggles the Library dock in this app.
- A click on empty timeline puts the playhead there while the song is stopped.

*Keys.* They belong to the song only while it has focus. Click in the panel (its border lights) to
take them; click outside to give them back, because Space is the deck's play key everywhere else.
- Space: play/stop
- ⌫: delete
- Ctrl/⌘ D: duplicate by the selection's span
- Ctrl/⌘ C / X / V: copy, cut, paste at the playhead
- Ctrl/⌘ A: select all
- Ctrl/⌘ Z: undo; Shift+Z or Y: redo
- ← / →: nudge (Shift: by a bar)
- Esc: deselect

*Undo/redo* (`Studio.undo/redo/batch`). This board's own gestures only. An undo writes the previous
values back as new setpoints, so it crosses the room like any edit and never reaches into another
board's work. A multi-select gesture is one undo, and the transport isn't undoable.

*Verified.*
- `edit.test.ts`: 16 tests, covering offset playback live, by chase and by export; trims; copy/paste;
  undo; two boards. Mutation-checked on all four offset paths.
- `songEdit.test.ts`: 10 tests for snap, drag math, the box and the key map.
- `scripts/clocklab/songeditaccept.mjs`: 9 real pointer and keyboard gestures on the running app,
  with the song document checked after each, all PASS.

Known gap: clips may overlap on a track and both sound. Ableton replaces the clip underneath.

**Built (2026-12-01): track mixer, waveforms and the hit grid** (step 4).

*Mixer.*
- Each track has a level (0 to +3.5 dB), pan, mute and solo. These are lane fields in the song, one
  field each, so two people on two faders never undo each other.
- `laneLevels()` folds mute and solo into each track's effective level. Live, every voice plays
  through its track's strip (gain → pan → song bus), so a change ramps smoothly and also moves
  voices that are already sounding. The export builds the same strips and leaves silent tracks out.
- A fader drag sends at most 20 updates per second and counts as one undo (gesture-keyed merging).
- In the header: double-click the name to rename; ✕ deletes the track with its clips (one undo
  restores both).

*Waveforms.* Audio clips draw their source from this board's own bake (`peaks.ts`, cached with
the buffer). Each repeat draws the slice it plays, so a trimmed clip shows only what it plays. A
clip that isn't baked yet stays plain, because readiness never gates.

*Hit grid* (`HitGrid.tsx`; double-click a pad clip, or ✎).
- One row per sound, one column per 1/16, with MPC beat shading.
- Click a step to add a hit; click a lit step to remove it. The wheel sets velocity, shown as
  brightness.
- Q is a destructive Timing Correct. ÷2 and ×2 change the loop length; ×2 is Ableton's "duplicate
  loop", copying the hits into the new half. "+ pad" adds a sound to the clip from what that pad
  plays now.
- A new hit is its own `note` entity, so two people adding hits to one clip both keep theirs.
  Removing a recorded hit rewrites the clip's packed notes, so two people deleting different
  recorded hits at the same instant can lose one of the deletes.

*Verified.*
- `mixer.test.ts` (9), `hitgrid.test.ts` (6), `peaks.test.ts` (3).
- `scripts/clocklab/mixaccept.mjs`, real engine: per-channel peaks live and in the decoded export
  match level, pan and mute; a solo pressed mid-song silences the queued track. With live strip
  updates removed, it fails.
- `songeditaccept`: 11 real gestures, including the hit grid.

**Built (2026-12-01): the SESSION, Ableton's clip launcher, as a function** (operator: "need some
clever engineering based on ableton live's playlist/clip paradigm. research and implement").

Research: Live 12 manual, ch. 7 "Session View" and ch. 16 "Launching Clips":
- a track plays one clip at a time;
- a launch waits for the launch quantization line (global or per clip);
- Trigger / Gate / Toggle launch modes, and Legato;
- follow actions (Stop, Again, Prev, Next, First, Last, Any, Other; chance A/B; linked or timed),
  within the clip's group of adjacent filled slots;
- scenes;
- session clips override the arrangement until Back to Arrangement;
- Arrangement Record.

*The engineering* (`session.ts`, `playable.ts`). In Live the launcher is runtime state in one
process. Here it has none: what every track plays at any tick is a pure function of one setpoint
per track. The setpoint holds the last launch (clip, quantized tick, phase origin, a random seed),
chained to what was in effect before it, so a press that lands on a later line leaves the old clip
playing until then. Consequences:
- A launch, a scene, a stop or Back to Arrangement is one op. A late joiner computes the exact
  launcher state, mid-chain, from the snapshot.
- Follow actions need no messages. The dice are a deterministic PRNG seeded by the launch, so every
  board walks the same chain, random ones included.
- Legato is arithmetic on the phase origin.
- Arrangement Record keeps only the setpoints that arrived while recording. On stop it evaluates the
  function over the span and writes the result as clips, follow actions included; one undo.
- Everything that sounds reduces to plain blocks: a launched clip becomes a virtual block per stretch
  it plays, with its phase folded into the content offset. The scheduler, chase and export did not
  change.

*Overlaps on the timeline are resolved, not destroyed.* The clip placed last (z = its placement
stamp) wins where clips overlap, and covered parts become visible pieces. Moving the top clip away
reveals the one underneath (Live overwrites it), and two people dropping clips on one spot converge
by stamp. The export renders the resolved timeline.

*Voices.* A voice's signature no longer includes its clip's length. A clip that only gets shorter
(a launch line, a stop, a clip placed over it) keeps its voice, which is cut exactly at the new end
(`stopAt`, `AudioBufferSourceNode.stop(when)`), with no restart and no click.

*UI* (`SessionGrid.tsx`).
- ☰ Arr / ▦ Session, and Tab switches between them.
- The grid is tracks × scenes. ▶ launches a clip; a playing clip is lit with a loop bar, a queued
  one blinks.
- An empty slot's ■ stops its track; the bottom row and "■ all" do the same; a row's ▶ launches the
  scene; "+ scene" adds a row.
- The clip's Launch box sets mode, quant, legato and follow A/B with chance and time (× loop or bars).
  Its other buttons are ✎ (edit hits), ⇤ arr (copy to the playhead) and ✕ (delete).
- Clips get into slots via ⇥ on a timeline selection, ⟲ capture, or deck loops dropped on a slot.
  Drag a slot to move it, Ctrl-drag to copy.
- "↩ Arr" lights while any track is overridden; each track header also has its own ↩.
- On the timeline, an overridden track shows its clips greyed.
- In the Session view, ● is Arrangement Record.

*Verified.*
- `session.test.ts` (15) and `launcher.test.ts` (13). Mutation-checked: unseeded dice, ignored
  legato origin, no cut at a shortened end, no override, and unresolved overlaps all fail.
- `scripts/clocklab/launchaccept.mjs`, two real engines, one launch and then follow actions alone:
  both boards played the same random chain (A B C B A C), within 4.1 ms of the grid. With the dice
  from Math.random they diverge.
- `scripts/clocklab/sessionaccept.mjs`: 8 real gestures in the app (⇥, Tab, ▶, queued then playing,
  a follow action set in the Launch box, a scene, Back to Arrangement, Arrangement Record), all PASS.

Known limits:
- Follow-action chains are evaluated from their launch, capped at 4096 steps (over two hours of
  1-bar loops), then silence until the next launch.
- Scene tempo / time signature is not built: the transport has one tempo, and a tempo change at a
  future launch line needs a tempo map.

**Built (2026-12-01): click-free cuts, Repeat, the loop brace, and performance time.**

*Click-free cuts* (`edgeFades`). Fades go only where the waveform is cut: entering mid-content fades
in, and stopping before the slice ends fades out, both over 4 ms (Live's default). A slice played
from its top keeps its transient. Every cut, including stopAt at a launch line, ramps on the voice's
own cut gain node.
- The first version ramped the level node with `cancelAndHoldAtTime`, and Chromium dropped the voice
  the instant it was called.
- `fadeaccept.mjs`: a pure sine through launch cuts, a legato entry, a chase and a stop. Worst step
  0.0462 against the sine's own 0.0461; with hard cuts, 0.23.

*Repeat* (Live: "triggered repeatedly at the clip quantization rate" while held).
`PlayState.repeat` makes the press one setpoint that lays a retrigger on every line. Letting go is
one more setpoint: the clip plays on from the last retrigger.

*The loop brace* (`loop.ts`). Song time T stays linear; only the arrangement position wraps:
`p = start + (T − start) mod length` once T passes the end.
- `playable()` cuts each scheduler window into passes and plays the timeline per pass, shifted by
  whole loop lengths.
- A clip spanning the brace's start is cut there, so it re-enters mid-content on every pass.
- No message is sent at a wrap.
- A brace edit while playing re-anchors the transport in the same op, so the playhead doesn't jump.
- Recording round the loop gives one clip of the brace's span, with each pass overdubbed into it and
  a replayed hit kept once.
- UI: drag on the ruler to set the brace, drag its ends to move them; ⟳ toggles it; Ctrl/⌘ L loops
  the selection to the bar.

*★ Performance time.* The launcher used to run on song time, so a seek or a loop re-anchor would have
jumped every launched clip's phase. The transport setpoint now carries `perfTick`, a second,
monotonic clock that seeks, wraps, stops and plays all keep continuous.
- The launcher's setpoints, follow chains and hit ids live in performance time.
- Launch lines are still taken on the song's bar grid.
- A re-anchor at the same tempo stops only the arrangement's voices; launched clips play on
  untouched.
- Stop silences launched clips, and their tracks stay the launcher's until Back to Arrangement
  (Live's behaviour).

*Verified.*
- `loop.test.ts` (4) and `loopbrace.test.ts` (7), mutation-checked on five mechanisms: the cut at the
  brace start, the re-anchor, launcher hit ids, performance continuity, and overdub dedupe.
- `loopaccept.mjs`, two real engines: A B C, then B C B C, on both boards, worst 2.2 ms off the grid.
- `songeditaccept`: 13 real gestures, including drawing the brace, ⟳ and Ctrl+L.

**Built (2026-12-01): WARP — clips at the song's tempo, at their own pitch** (`warp.ts`).

Until now an audio clip played varispeed: a 111 BPM sample in a 100 BPM song also dropped about 10%
in pitch. Live warps instead. Here each clip is baked once per tempo through htl's own stretch
engine (`stretchWorklet.ts`, WSOLA, key-locked), offline, which is §5's "materialize at the
arrangement's tempo".

*Measured before building* (`scripts/clocklab/warplab.mjs`). A 120 BPM click train with a 440 Hz
tone, warped to 90, 100, 140 and 160 BPM, keeps 440 Hz, and every click lands within 1–3 ms of the
new grid. Two engine facts came out of it, both handled:
- In an OfflineAudioContext, port messages reach the worklet only after the render has finished. So
  the context is suspended at the first quantum, the messages are posted and allowed to land, and
  then it resumes.
- The output lags the source by a few milliseconds that depend on the ratio (−7 to +9 ms over
  90–160 BPM), and the engine fades in at its start. So the source gets 100 ms of silence in front
  (the fade happens in silence and the first transient survives). The lag is calibrated once per
  ratio with an impulse render and trimmed off.

*Behaviour.*
- Asking for a clip's warp starts its bake. Until it is ready the clip plays varispeed, so readiness
  never gates time.
- Pad hits stay varispeed always, because a pad's pitch is part of its sound.
- Live and export make the same substitution; the export waits for every audio clip's warp first.
- Warps are cached in memory (LRU, 48).

*Verified.*
- `warp.test.ts` (3).
- `scripts/clocklab/warpaccept.mjs`, real engine, a 120 BPM click + tone clip in a 100 BPM song:
  - the first pass plays varispeed (368 Hz) while baking;
  - after that it is warped at 441 Hz, every click within 2.9 ms of the 100 BPM grid;
  - the export is 441 Hz with clicks every 600 ± 2 ms, the first at 1.1 ms;
  - without the calibrated trim the export check fails.
- `exportaccept` now places WSOLA transients within ±12 samples (measured 3–6); before warping it
  was sample-exact.

Warps persist in the bake store's IndexedDB under `warp:<WARP_FORMAT>:<bakeKey>|<ratio>`. After the
in-memory copies are cleared, a warp comes back from the store in about 40 ms with no re-render.

**Built (2026-12-01): WARP MARKERS** (`warp.ts`, `WarpEditor.tsx`; Live 12 ch. 9.2). A marker pins
a moment of a clip's audio (seconds into the take) to a beat of its content (ticks). The map from
audio to grid is piecewise-linear: through the start, through each marker, then on at the clip's own
tempo. No markers means the straight line every clip played before. The markers are ONE field of the
clip, so they are an LWW setpoint: the room converges on one map, and copies carry it.
- Unbaked, a marker clip is still ONE voice. Its playbackRate steps at each marker on the audio
  clock, so every pinned moment lands on its beat from the first pass, with no seams.
- The key-locked bake stretches each straight piece at its own ratio. Each piece is fed the real
  audio before it, its calibrated lag is trimmed, and the pieces are laid end to end. Seam positions
  come from absolute ticks, so nothing accumulates. Pieces with equal ratios merge.
- The cross-fade between pieces ENDS a 5 ms guard before each marker. A marker sits on a transient,
  and the engine's lag wanders ±1–2 ms around its calibration. With the fade centred on the seam, a
  click on a marker came out at 0.45 instead of 0.95 (measured); with the guard it is whole.
- AUTO-WARP: the engine finds the take's transients (short-time energy rises, refined to the attack
  sample). The studio pins each one near a grid line onto that line, walking in time order under the
  map pinned so far, so drift that piles up over many beats still finds its beat. The result is
  written as plain markers, so every board hears the same map.
- The warp view: double-click an audio clip (or ✎). Double-click the waveform to pin the moment there,
  where it already plays, snapping to a transient within 6 px. Drag a marker to move its beat (1/16
  grid; Shift for off-grid); it never crosses a neighbour, and one drag is one undo. Double-click a
  marker to remove it. Each stretch shows its tempo. The arrangement draws marker clips piece by piece.

*Verified.*
- `warpmarkers.test.ts` (12): the map, normalisation, the rate steps, the bake plan, the stitch guard,
  onsets, the drifting-take walk, two boards converging and playing the bent map, the neighbour
  clamp, copies and undo. Mutations of the clamp and of the rate steps are caught.
- `scripts/clocklab/warpmarkaccept.mjs`, real engine: a "120 BPM" take drifting by up to 200 ms, in a
  100 BPM song. Auto-warp finds all 7 transients and pins all 7 beats. Every live click is within
  8.2 ms of the grid (the varispeed first pass drifts early by up to 8.2 ms; the baked passes are
  within 5.7 ms). Once baked it plays at 440 Hz, and the export's clicks are within 2.4 ms of the
  grid at 440 Hz. Without the incremental walk only 5 beats were found and clicks were up to 48 ms
  off; with a straight warp they were up to 248 ms off.
- `scripts/clocklab/warpeditaccept.mjs`, the real panel, 11 gestures: open, pin, snap-drag,
  Shift-drag, undo, the neighbour clamp, remove, clear, close.

**Built (2026-12-01): ARRANGEMENT TEMPO** (`tempo.ts`, `TempoRow.tsx`; Live 12's song tempo automated
on the master track). The song carries TEMPO POINTS, [tick, bpm] steps on bar lines, as ONE field of
the transport. The clock's tempo map (`songClock.ts`, already piecewise) is built from them, so every
board integrates the same curve and lands on the same beat with no message at a change.
- The LOOP BRACE: song time runs straight on while the position wraps, and the tempo follows the
  POSITION. The clock's map is the tempo curve UNROLLED through the passes, in song time; bars may
  now be fractional, since a brace need not sit on bar lines. It is bounded at 2048 points, after
  which the last tempo holds; a 1-bar brace with one change still runs about 1000 passes exactly.
- OVERRIDE, Live's Re-Enable Automation: a hand on the tempo, or a scene's tempo, overrides the
  points for the room (`tempoAutoOff`). The global Re-Enable (↺ on the tempo row) brings them back.
  Writing a point, overriding and re-enabling all re-anchor in the same op, so the playhead never
  jumps.
- VOICES across a tempo change are cut there. The piece after the cut is its own voice, further into
  its content, at the new rate and the new tempo's warp: hits() and the chase cut it the same way.
  This also fixes scene tempo, where a voice crossing the scene's bar used to keep the old rate. The
  cut costs a 4 ms edge fade at the change.
- The EXPORT renders the tempo changes. It uses the arrangement's map, never unrolled (the file is
  the arrangement from start to end), waits for each clip's warp at every tempo it plays at, and
  places automation breakpoints through the map.
- Tempo points are UNDOABLE, the one transport field that is: undo while playing re-anchors and
  leaves the manual tempo underneath alone. The hand's tempo, the loop and the launcher stay
  performance.
- The tempo row sits under the ruler. Double-click adds a change on that bar; the first one also pins
  today's tempo to bar 1, so nothing before it moves. Drag a point vertically for its tempo (3 px per
  BPM, Shift for fine) and sideways to another bar; one drag is one undo. The wheel changes it by 1;
  double-click removes it. The step line's height follows the tempo. The row owns its gestures, so it
  never seeks. The toolbar's tempo reading updates per frame as the playhead crosses a change.

*Verified.*
- `tempo.test.ts` (11): normalisation, steps, unrolling round a brace (including one off the bar
  lines), cuts and splits, a point written while playing (no jump, two boards agree, the map's
  times), override and Re-Enable, a scene overriding, a voice re-planned at the change, the loop
  following the position, the export's times, and undo while playing. Mutations of the re-anchor and
  of the split are caught.
- `scripts/clocklab/tempoaccept.mjs`, real engine: a 120 BPM click + 440 Hz tone across 6 bars, with
  120 for bars 1–2 and 90 from bar 3. Every live click is within 6.7 ms of the grid through the
  change; both tempos play at 440 Hz (warped per tempo); the export's clicks follow the map within
  3.6 ms at 440 Hz.
- `scripts/clocklab/tempoeditaccept.mjs`, the real panel, 9 checks: add (pinning bar 1), drag the
  tempo, drag the bar, undo, hand override and ↺ (with no seek), wheel, remove.
- Every other harness still passes.

**Built (2026-12-01): GROOVE** (`groove.ts`; Live 12 §14.1.1 Groove Pool, plus the MPC's swing
measure). A pure time-map applied at playback to pad clips; the recorded notes are never rewritten.
- QUANTIZE pulls each hit toward its base line.
- SWING (50–75%) moves every second base step later, stretching the time between piecewise.
- RANDOM nudges timing by up to ±½ a step. Its dice are seeded by (clip, hit, pass), so each loop
  pass breathes differently and every board hears the same performance.

It is a clip field, so it crosses the room. The controls are in the hit grid's bar.
`groove.test.ts` (6).

**Built (2026-12-01): scenes from the timeline and from what's playing.**
- `rangeToScene`, Live's "Consolidate Time to New Scene": on each track, the clip heard at the span's
  start becomes a new scene row, in phase.
- `captureScene`, Live's "Capture and Insert Scene": what the launcher is playing now becomes a new
  row.

**Built (2026-12-01): track volume AUTOMATION** (`automation.ts`; Live 12 ch. 21). Envelopes are
`[tick, level]` breakpoints with straight lines between them.
- Live's override: a hand on an automated fader sets `autoOff` for the room, until ↺ re-enables it.
  Drawing a point also re-enables.
- The envelope is in arrangement position, so it loops with the brace.
- Live playback: the engine rides each strip by appending the next window and ramping through its
  breakpoints at their exact times. It never cancels a ramp in progress, because Web Audio reverts a
  cancelled ramp to the event before it.
- The export renders the breakpoints exactly.
- UI: "A" in the header shows the envelope over the lane. Click to add a point, drag to move it,
  double-click to remove it.
- Verified: `automation.test.ts` (6). `autoaccept.mjs` puts 16 clicks under a 0.25→1.0 ramp, and
  live and export both match exactly.
- Harness lesson: count peaks per click onset, not per audio chunk. A click split across two chunks
  once looked like a gain error.

**Built (2026-12-01): scene TEMPO** (Live 12 §7.2.1). A scene can carry a tempo.
- `launchScene` puts a pending tempo point on the transport (`nextBar`, `nextBpm`) in the same op as
  the launch. The song clock's tempo map runs the new tempo from the bar the launch lands on, so every
  board changes on the same downbeat with no message at the bar.
- Voices and warps use the tempo in force at their own tick.
- A re-anchor settles the tempo in force and drops a pending change.
- Voice signatures use the tempo in force now, so a press restarts nothing.
- (The export now renders tempo changes; see ARRANGEMENT TEMPO below.)

**Built (2026-12-01): SESSION RECORD and PAN automation.**
- Session record (Live 12 ch. 17). An armed track's empty slots offer ●. The take starts on the next
  launch line, in song time. Stopping ends it on the next bar line, lays it in the slot as a whole-bar
  loop, and launches it with its phase origin where the take started, so it loops on with no gap
  (two boards tested).
- Pan automation uses the same machinery as volume. `AUTO` describes each parameter's field, override
  flag and range (gain 0–1.5, pan −1…+1). The pan knob overrides only the pan envelope. The engine
  rides the StereoPanner per parameter, and the export renders the pan breakpoints. "A" cycles
  Av → Ap → off.

### Then, and only then
Stage 2 of §7 — blocks own their source, plus materialization. That is the next
structural piece, and it is where the phone becomes real.

**Built (2026-11-30), `src/htl/studio/`, no UI yet:**
- `source.ts` — `SourceRef {videoId, start, end, stems?}`: what a block *owns*.
  `fromRegion()` pins a region pad's slice (incl. the legacy single-`stem` field).
  `normalizeSource()` gives one form per meaning (stem order, duplicates, all-four = full
  mix, µs rounding). `bakeKey()` is a SHA-256 content address over the source, the bake
  format and `ENGINE_VERSION` — an engine change invalidates every bake (§6 I6).
- `block.ts` — `Block {id, lane, startTick, lengthTicks, loopTicks?, source}`;
  `blockEvents()` expands loop repeats into scheduler events with stable per-(block, tick)
  ids, clips the last repeat to the block, and tiles windows exactly.
- `bake.ts` — `Baker`: warms sources **one track at a time** (acquire once, extract every
  region, release), so peak memory is one source plus bakes. `voice()` is **synchronous
  and returns null when not ready** — the timeline never waits (§6 I4). What this device
  cannot produce is *locally* `unavailable` (§6 I5). A `shared` live-deck slice is
  **copied** before it is kept, so a bake never pins memory the pager is freeing
  (971d5eb2's family). Memory is LRU-budgeted; evicted voices stay in the store.
- `bakeStore.ts` — the production store: audioCache's hardened stem store under `bake:`
  keys (no schema change; cannot collide with `${videoId}:${modelId}` stem keys).

**v1 limit, by design:** a bake is the raw extracted region; tempo is applied at play
time by `playbackRate`, the way region pads already tempo-sync (pitch moves with tempo).
Key-preserving warp is a later bake *format*, and `BAKE_FORMAT` in the key means turning
it on re-bakes cleanly instead of mixing old and new audio.

### What to resist
Building the arrangement UI first. It is the fun part and the part that will be rewritten
once the clock exists. Nothing above needs a timeline view, and three of the four steps
need no UI at all.

---

## 9. What not to copy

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

## 10. Where it runs

The MPC half is phone-native — a 4×4 pad grid plus transport fits a phone. **The
arrangement half is the first thing in htl that genuinely may not.** Suggested split:
perform and record takes on the phone; arrange and edit on desktop; the project is the
same object either way.

⚠ The pad layout constant lives in `Sampler.ts` *because* `useSampler.ts` and
`midi/controls.ts` must agree, and the file records that they drifted once and silently
mismapped every learned pad past the 8th. A bank/kit model changes it. **One change, two
consumers.**

---

## 11. Risks and open tensions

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
worklet or parameter range touched. I had wrongly cited them.* **Update 2026-11-30
(deckard, DM 20463):** COMP has since moved to `028e934` and **does** include one DSP
change — the GLUE+AUTO and OPTO program release now scales with the release setting
(identical at the defaults). So the in-flight work is again a small instance of this
risk, and the first concrete case for the versioning policy.

**Stems are a cache problem.** Only desktop Chromium with WebGPU separates; everyone else
downloads from R2. A forked arrangement whose stems aren't warm degrades — and a stem
chain with no stems reachable is **inert while the deck still sounds normal**
(`Fx.rebuild` feeds the sum the whole signal; `chainRouting` flags it as `chainIsDeaf`).
Stem-sliced blocks need an availability contract.

**Take storage.** Vocal takes are real audio and will dwarf the recipe. The global-pad
caps (`MAX_SAMPLE_BYTES` / `MAX_SAMPLE_MS`) and the 12 MB recipe cap are sized for
one-shots, not for a session of vocal passes. Needs measuring before it bites.

**Fixed: thread `cd162078`** (originally deckard's): Gate, Noise and Mod scheduled on
stale tempo/grid when their panel was closed (see §3.0). The deck now pushes from the
engine's sync tick. **Accepted in the real engine** (`scripts/clocklab/gateaccept.mjs`): a
+8% tempo change with no panel mounted moves the gate's measured period by 0.9255 (expected
0.9259). With the push disabled, the ratio is exactly 1.000, which reproduces the defect.
Still open in the same class: NoiseViz sets the deck KEY from its render loop.

---

## 12. Open questions for the operator

1. **Reshape the 24 pads into banked kits, or add a separate studio pad set?** I'd
   reshape — but it touches MIDI learn (§10).
2. **How much kit?** Choke groups + amp envelope are the minimum for believable drums.
   Filters and LFOs are real scope. Where's the line?
3. **Does the arrangement have to leave htl as a file?** Stage 9 is the licensing-exposed
   end. With vocals in the mix the answer may genuinely be yes — your voice is yours —
   which is a different conversation from exporting source music.

---

## 13. Version history, and what I got wrong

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
- **I cited the in-flight FX redesigns as DSP risk.** They were UI only at the time;
  COMP has since gained one DSP change (`028e934`, release scaling), noted under risks.

Unchanged since v1: the song clock is the keystone; third-party audio is referenced,
never shipped; don't widen `DeckId`; and performing and arranging must be the same act.

---

## 14. The answer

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
