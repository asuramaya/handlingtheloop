# The auto-mixer — a DJ that expects you to interrupt it

`src/htl/automix/` (~5.8k lines without tests, as of 2026-12-07). The gesture that shares its DSP is documented in
[smart-fader.md](./smart-fader.md); this is the machine.

## The premise

It is **not an autopilot with a human override bolted on**. It drives the same
engine and deck controls the UI buttons drive, and assumes you will jog, scratch,
load or grab the crossfader mid-transition. Two consequences run through the whole
design:

- **Every tick re-checks reality** (`reconcile`) rather than trusting its own plan.
- **The transition runs on wall-clock playing time, not the playhead** — so
  scratching a deck cannot scramble the fade.

Grab the fader mid-mix and it enters `manual` and stands back until one deck is
left. That is a first-class phase, not an error path.

## The machine

```
idle → armed → preload → cueing → mixing → settle → (armed) …
                                     ↘ manual  (you took the fader)
```

`preload` is eager on purpose: the next track loads *and separates* shortly after
the current one lands (`LAND_S`, 10 s after a settle), because a stem separation
cannot be started at the mix point and finish in time. `warmStems` separates the
track after next as well. From `PRE_QUIET_S` (75 s) before the mix point no new
separation may start, and from the cue to settle `holdGpu()` keeps the GPU quiet
once the incoming's own stems are in, so the separator never competes with the
transition for the compositor.

## The parts

| File | Owns |
|---|---|
| `autoMixer.ts` | the state machine and the transition execution |
| `selector.ts` | **which track plays next** — scoring, artist cooldown, the energy arc |
| `mixability.ts` | `pickTransition` / `resolveStyle` — whether and how two tracks can meet |
| `mixPoints.ts` | **where** the mix happens, from the track's section names and letters |
| `mashup.ts` | the stem swap's four-phrase choreography (`mashupGains`) and where the incoming starts (`chooseEntry`) |
| `doubleDrop.ts` | whether a pair qualifies for a double drop, and its 16-bar shape |
| `queue.ts` | the mix queue + the candidate pool (host-authoritative in a session) |
| `poolEnrich.ts` | which pool candidates get asked for analysis on a fill |
| `autoMixAuthority.ts` | `canArmAutoMix`: who may arm AUTO in a session |
| `smartFader.ts` | the hand-driven version, same DSP |
| `usePrefetch.ts` | background analysis of queued tracks |
| `types.ts` | `AutoMixPhase`, `MixMode`, `TransitionPlan`, `TransitionEntry`, `QueueSource`, `RadioContext`, `EnergyArc` |

Test files per module, because the decisions are pure and the execution is not.

### `selector.ts` vs `mixability.ts`

These answer different questions, and conflating them was a real bug for a long time:

- `mixability(a, b)` — *if these two play back to back, how well do they MEET?*
  Drives the transition planner and the UI badge. It deliberately returns a
  **neutral 0.5** for an unknown key or tempo, because an unanalysed track should
  not be punished when you are only describing a transition.
- `scoreCandidate()` — *given everything about this moment, SHOULD this be next?*

The old code used the first for the second and inherited that neutral as a bug:
fresh radio candidates essentially never carry analysis, so the term was a
constant across the whole pool, the harmonic contribution cancelled out, and
ranking silently collapsed to raw provider order. In the selector, unknown is its
own state — it contributes nothing *and* forfeits the analysed bonus.

## Where the next track comes from

**Radio is the default.** "Playlist" is what you opt into by choosing one; an
empty load falls back to radio, because a fixed, empty, never-refilling source is
a state AUTO cannot do anything with.

Two **stable** seeds — the vibe `anchor` (the track the user last chose by hand,
decaying with age) and what is currently playing — feed a standing **pool** of
~60 scored candidates (refilled below 20). The visible queue draws from the pool
one track at a time when it runs short, and keeps ten ahead (`RADIO_MIN_AHEAD`,
as of 2026-12-07) whether AUTO is on or not, because the DJ performs from it. Each
row carries its `QueueSource` (`user` / `radio` / `playlist`); a reseed replaces
only the radio rows, never one the user or a playlist put there.

This replaced a scheme that seeded from a 3-wide sliding window over recent plays
and rebuilt the entire upcoming tail every song. That window moved by one each
track, so two of three seeds were always unchanged and the candidate pools
overlapped about two thirds — and results were merged by *summing* relatedness
across seeds, which explicitly promoted whatever the radios had in common. It
amplified its own repetition by design.

Server side, `/api/recommend` runs three tiers, best first (see
`server/recommend.ts`): TIDAL track radio → **YouTube Music radio** (`RDAMVM`) →
the YouTube watch-next spine. The music-radio tier is new and carries most of the
load: measured against the same seed it returns ~33 candidates to watch-next's
~6, and it is a *sequence* rather than a click-optimising surface.

## What it decides

- **Tempo** — folded by octave (`foldTempoOctave`) before comparison, so a 140 and
  a 70 are a match, not a mismatch. This directly inherits the beatgrid's
  half/double-tempo confusion; see [analysis.md](./analysis.md).
- **Key** — Camelot adjacency.
- **Where** — phrase-anchored mix points from the analysis, with a first-sound /
  last-sound trim so it does not fade into silence, and `END_GUARD` (4 s) so it
  never starts a mix that cannot finish.
- **Whether to beat-match at all** — `tempoLockable`: the folded tempos must sit
  within the Beat-match range (Settings ▸ Controls, default ±10 %, up to "Any
  pair"). A pair that cannot lock never gets an overlapping gesture; it gets the
  `UNLOCKED_STYLES` (tempo bridge, echo, wash, spin, drop swap, cut on the one).
- **Where** (structure, as of 2026-12-07) — `mixPoints.ts` reads the section
  **names** first (analysis v9+): the mix-out is the *end of the last Chorus*,
  else the start of the Outro; the mix-in lands the end of the incoming's Intro at
  the end of the blend. On a grid without names it falls back to the A/B/C/D
  letters: the most-repeated letter is the hook and the mix-out prefers the end of
  its last repeat; the first letter that recurs is where the track really starts.
  An exit behind the playhead is never kept (`notBefore`), so a DJ who searched
  past the planned one gets a fresh one.
- **How long** — whole phrases only (4/8/16/32 bars, `BLEND_STEPS`), banded by
  tempo (`bandBars`: ≤8 under 100 BPM, ≤16 under 118 and from 155), with the bass
  swap on a 4-bar line (`phraseSwapBar`). `blendBarsFor` measures the music *after*
  the exit and prefers a length whose end lands on a section seam.
- **How** — one of twelve gestures (`resolveStyle`), plus an orthogonal
  `loopExtend` that holds the outgoing on a 4-bar loop when the incoming needs more
  runway. Availability is a runtime question, and the picker declines to repeat the
  previous gesture when it has a comparable alternative. When both decks are
  separated, the pair can lock, there is a grid and mixability is ≥ 0.38, the
  answer is always `stemswap` (the mashup) and it is not rotated away for variety.
  The energy arc and the pair's energy step reorder the rest (`shapeDelta`).
- **How the incoming arrives** — a separate axis, `TransitionEntry` (`open`,
  `sweep`, `sweepWide`, `underLoop`, `dropIn`, `riseIn`; `resolveEntry`). Each
  style keeps its historical entry unless the set's shape asks otherwise: a
  collapsing exit on a build drops the incoming in; a long gesture over a falling
  step swells it in.

| Gesture | What it does | Needs |
|---|---|---|
| `blend` | EQ3 crossfade, bass swap | — |
| `filter` | one-knob HP/LP sweep | — |
| `cut` | quick change | — |
| `stemswap` | the mashup: four phrases on bar lines (new drums under, new melody joins, the swap on the one with the old vocal over the new bed, vocal handover) | **both decks separated** + lockable |
| `echoOut` | tempo-synced delay throw, frozen on the tail | FX rack |
| `washOut` | reverb swell, dry pulled out under it | FX rack |
| `gateChop` | synced gate, depth ramping, 1/8 → 1/16 | FX rack + grid |
| `loopChop` | loop halves 1 bar → ½ → 1 beat under a climbing filter | grid |
| `dropSwap` | outgoing collapses, hard cut to the incoming's body | grid + body section |
| `spinOut` | spinback into the incoming's "1" | grid |
| `tempoBridge` | catch the outgoing in a loop, glide it to the incoming's tempo over 4 bars, roll and breathe, drop the incoming on its body section (`BRIDGE`, 8 bars) | grid, a pair **not** lockable but within `BRIDGE_MAX` (30 %) |
| `doubleDrop` | the incoming's build under the outgoing's last hook, both drops on the same downbeat, 8 bars together (`doubleDrop.ts`, 16 bars) | planned ahead: lockable, keys ≤1 Camelot step, both energies ≥0.6, not on Subtle, never twice running |

The mashup's acapella hold (the old vocal alone over the new bed) is taken only
when the keys are *known* to agree; unknown is not permission.

★ **Only `stemswap` needs stems.** Separation is optional and often late, so the
gestures that carry the character run off the channel FX and the loop engine —
both of which every deck always has. A track that never gets separated still gets
an interesting transition.

★ **The FX bank is free.** Every deck permanently carries delay, reverb, saturator,
crush, mod, gate and noise (`Deck.PERMANENT_KINDS`), each dormant: bypassed, wet
pruned, zero CPU. The auto-mixer never adds a device — it borrows one, and returns
it with every param and its bypass exactly as found. An earlier version gated
`echoOut` on the user happening to keep a delay on the channel, which was simply
wrong about the rack and made the best-sounding transitions the rarest ones.
- **How loud** — the track playing when AUTO is pressed sets the reference (its
  loudness × its trim, so pressing AUTO never changes what you hear), and every
  later track is trimmed to it (`gainTrim`, ±6 dB). The fixed −17 dBFS reference
  is only the fallback when nothing is playing (since 2026-11-25). AUTO never
  fights a hand on the knob and hands every channel back at unity when switched
  off.

## The stem race

Whether the incoming track is separated **by mix time** is a genuine race, and
resolving it once at `startMix` was wrong in both directions. `raceStems()` runs
every mixing tick:

- **Upgrade** `blend → stemswap` when separation lands mid-blend — but only
  *before the bass swap begins* and inside the mashup's first phrase. After the
  swap the low end is already part-way across on the EQ path and switching would
  jump it; after the first phrase the mashup has already taken the outgoing's
  melody down, so joining would drop it in one tick.
- **Degrade** `stemswap → blend` the instant either deck loses stems (mobile drops
  buffers under memory pressure). Stem gains are handed back immediately — a
  half-applied stem mix left in place means two low ends at once.

A 32-bar blend at 128 bpm is 60 seconds, which is easily long enough for a
separation to finish inside it. At the mix point the mixer waits up to
`STEM_WAIT_MAX` (8 s) for the incoming's stems, then starts on the next downbeat
either way.

## What AUTO borrows, and gives back

The auto-mixer drives the user's decks, so everything it builds for a transition
is torn down on **every** exit path (settle, cancel, hand-off to manual, disable):

| Borrowed | Given back |
|---|---|
| channel trim | restored to unity — unless the user moved it, which wins permanently |
| any device from the permanent FX bank | every param and its bypass state |
| a stem, routed into the deck's own `AUTO` chain | the stem released, and returned to whoever held it |
| a beat loop (`loopExtend`, the drop-swap roll) | `exitLoop` — a deck left looping never ends |

### The AUTO chain is yours

The per-stem effect is **not** the auto-mixer's. It lives in a real, persistent
chain named `AUTO` in each deck's rack, which you edit exactly like any other —
put a reverb in it, or a delay, or three things, and dial them however you like.
Between transitions it claims **no stems**, so it is silent and reads as `deaf`
in the strip. AUTO's entire involvement is to route the target stem into it for
the length of a mix and release it at settle.

That dissolves a tension that took two attempts to get right. An earlier design
had AUTO stamp a throwaway chain from a recipe in Settings, which raised the
question of whether the user could edit the live instance — and neither answer
was good: editing something destroyed in twenty seconds is futile, and making the
edit stick would mean AUTO arbitrating every param against its own ramps
mid-blend. Both disappear once the chain simply *persists*. **AUTO never writes a
device param**, so whatever you have dialled is what plays, editing it
mid-transition is coherent, and there is nothing to reconcile. Only the stem claim
is transient.

It is seeded once, the first time AUTO runs on a device, with a reverb as a
starting point. Delete it and it stays deleted — that is how you turn the tail
off, and a mixer that kept putting it back would be arguing with you.

★ Anything claiming a stem must go through `setChainStems`, **not** `addChain`'s
mask argument: only the former enforces one-owner-per-stem, and two chains holding
the same bit makes the rack play that stem twice.

## What is NOT on a dial

Settings ▸ Controls ▸ **Auto-DJ performance** (`subtle` / `standard` / `showy`)
governs *flourish only* — a treble lift as the incoming takes the lead, a hot cue
parked on its drop, a gate stutter, a spinback. The structural work (beatmatch,
bass swap, gain staging, mix points) is never optional. It is a taste control, not
a quality one.

## In a shared session

**Only the host arms AUTO** (operator ruling 2026-09-23; `canArmAutoMix`): any seat
not on the session owner's account is refused, even a guest holding both decks. A
host's own second device still can. Solo rigs are unaffected.

The queue is **host-authoritative**. Remotes do not mutate it; they send
`{kind:"queue"}` intents and the host applies them, which is what lets the queue
survive an anchor handover. Adds, removes and moves are all id-based rather than
index-based — an index means something different on each device the moment anyone
edits.
