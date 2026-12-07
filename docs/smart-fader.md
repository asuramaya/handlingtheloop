# Smart Fader

Our take on the Pioneer DDJ-FLX4 **Smart Fader** — a crossfader-*driven* auto-transition. Where
the [AutoMixer](../src/htl/automix/autoMixer.ts) runs a transition on a wall-clock timer, Smart
Fader makes the **crossfader position itself** the transition progress: arm it, then physically
throw the fader from the live deck to the other and the blend rides your hand.

Code: `src/htl/automix/smartFader.ts` (the `SmartFader` controller), wired in `App.tsx`.

## What it does

On **arm** (`SmartFader.arm(cf)`, always succeeds as of 2026-12-07):
- Picks the **live** deck = the side the fader currently favours (centre → whichever is playing).
- Decides whether this throw is **locked** (`tempoLockable`: the folded tempos within the
  Beat-match range, Settings ▸ Controls, default ±10 %, shared with AUTO). A locked throw makes the
  **incoming** a SYNC slave of the live deck and pins key-lock off on both decks so the tempo morph
  reads as a turntable-style pitch glide. An unlocked throw (too far apart, or no grid) is still a
  smart one: bass swap and the incoming starting under the fader, both decks at their own tempo,
  nothing synced. (Before 2026-11-04 a pair with no grid refused to arm, and any pair got a morph of
  up to 40 %.)
- Never starts playback. The incoming starts rolling on the first real fader move, so the throw can
  be set up while paused.

On every **fader move** (`onCrossfade(cf)`), with progress `p` (0 = on live … 1 = on incoming):
- **Tempo morph** (locked throws only) — only the **live (master)** deck's tempo is moved to
  `lerp(liveStartBpm, incBpm, p)`; the incoming is a **SYNC slave** and follows. The target is the
  incoming's natural BPM **folded into the live deck's octave**, re-read on every move (a grid that
  settles after arm, or a different track loaded, does not leave the morph chasing a stale tempo).
  The pair stays beat-locked while the common tempo migrates from the live track's *current* BPM
  (so arming never snaps a deck the DJ had pitched). This is the genre-bridge trick.
- **Bass swap** — the live LOW EQ cuts to the incoming's across the middle of the throw
  (`BASS_LO=0.30 … BASS_HI=0.70`) so the two basslines never stack.
- **Crossfade** — the equal-power curve just follows the fader.

**Pitch glide is deliberate.** Key-lock is dropped while armed, so the tempo morph pitches the
decks like a turntable — the genre bridge *sounds* like one. That continuous, sub-semitone pitch
shift is **surfaced** in each deck's key badge (`Deck.liveKey` / `livePitchSemis`): the Camelot key
tracks the nearest semitone and a `±N¢` cents read-out shows the live drift (the integer `pitch`
field can't). Disarm restores each deck's original key-lock.

At `p≈1` the throw completes — the incoming is released explicitly to its own natural tempo (0 %
shift) — and Smart Fader **re-arms in the reverse direction** (stays in Smart mode) so the strip
keeps its blend look and the next throw blends back. Toggle the button to exit; that returns both
decks to neutral tempo and EQ and restores each deck's own key-lock.

If something else moves the crossfader while armed (AUTO's transition, a session peer),
`noteExternalCrossfade` marks the direction stale and the next throw re-reads which deck is live.

**In a session** every move the throw makes goes out as the ordinary intent it already had (tempo,
low EQ, SYNC state, play, key-lock), and arming/disarming crosses as a `smartFader` board action, so
the far side hears the same morph and bass swap and shows the same strip (session sync audit,
2026-11-11).

## Controls

- **DDJ-FLX4 SMART FADER** (unshifted, `0x96/0x01`) → arm / disarm Smart Fader.
- **DDJ-FLX4 SHIFT + SMART FADER** (`0x96/0x09`) → enable / disable the crossfader entirely.
- **Gamepad R3** (right-stick click) → arm / disarm.
- **Keyboard** `T` (default binding) → arm / disarm; SHIFT+`T` → enable / disable the crossfader.
- **On screen**: tap the crossfader handle to switch fader ↔ smart; right-click or long-press the
  bar to disable the fader.

The FLX's *hardware* Smart Fader feature is still forced **off**, so the button drives our software
version. (As of 2026-12-07 the neighbouring SMART CFX button, `0x96/0x00`, is no longer forced off:
it toggles the HI/MID/LOW knobs between EQ and stem volume and its lamp is lit in stem mode; the
hardware echo that comes with the lamp is filtered out by `MidiEngine`'s echo-lamp filter.) See
[ddj-flx4.md](./ddj-flx4.md).

On-screen: while armed the whole crossfader strip becomes a breathing **A↔B blend gradient** (the
deck accent colours) to read as "blendy"; dragging it scrubs the transition just like the hardware
fader. Each deck's key badge highlights and shows live cents while the pitch glides.

## Why it was cheap to build

Every DSP move already existed and was proven by the AutoMixer: `setTempo` (WSOLA-glided, no
artifacts), `setEqLow` (the low-shelf, `EQ_KILL=-26`), the equal-power crossfade curve, SYNC
phase-lock, and beatgrid BPM. Smart Fader is a new **driver** for them, not new DSP.

## Tuning / v2 ideas

Still open as of 2026-12-07 (none of these is in `smartFader.ts`):

- **Echo tail** on the outgoing deck near the end of the throw (needs an FxRack delay throw) — the
  one Pioneer flourish not yet built.
- **Eased BPM curve** instead of linear `lerp` (e.g. hold the live tempo longer, then ramp).
- **Bass-swap window** position/width (`BASS_LO`/`BASS_HI`).
- **Key-match option** — pitch the incoming to the live deck's key on arm (the AutoMixer's
  `toggleKey` path) so the blend is harmonic, not just beat-locked.
- Phrase-aware arming (snap the transition length to the incoming track's phrasing, reusing
  `mixability.ts`).
