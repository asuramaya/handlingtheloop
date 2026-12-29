# Channel-strip FX rack + Sampler

Two per-deck performance subsystems added on top of the audio engine. Both are
client-side only (no extra server load beyond the sampler's optional file storage) and
sync across a shared session through the existing intent/snapshot protocol.
Current-state sections were checked against the code on 2026-12-07. The dated measurement
sections (fxlab) are left as measured.

## FX rack — an Ableton-style channel-strip

Each deck owns an ordered **device chain** (`FxRack`, `src/htl/audio/Fx.ts`) spliced into
its signal path. As of 2026-12-07 the channel fader sits **inside** the master chain, right
after the EQ:

```
source → rack.input → [EQ] → preFader → fader → [devices after the EQ] → rack.output → trim → CUT → output → crossfader
                                  └─→ cueTrim → cueSend (headphone PFL, heard with the fader down)
```

Devices after the fader keep ringing when the fader closes. With no EQ in the chain the fader
goes at its head. `CUT` (FX2) has its own gain between trim and output, so the cue still hears
a cut deck.

### The devices (as of 2026-12-07)

Nine kinds (`FxKind` still lists a vestigial `"chorus"`; no factory builds it — chorus is a MOD
mode). Panels are in `src/components/<Name>Panel.tsx` + `<Name>Viz.tsx`.

| Kind | File | What it is | Worklet |
|---|---|---|---|
| `eq` | `Eq3.ts` | 5-node parametric (HP · LOW · MID · HIGH · LP), the channel EQ | — |
| `delay` | `DelayFx.ts` | stereo dub delay, H-Delay × Delay Eternity | — |
| `reverb` | `ReverbFx.ts` | Jot FDN tank in native peripherals | `reverbWorklet` |
| `saturator` | `SaturatorFx.ts` | multiband (LR4) waveshaper; TAPE style has hysteresis | `tapeWorklet` (TAPE only) |
| `crush` | `CrushFx.ts` | bit/sample-rate crush + resonant DAC filter | `crushWorklet` |
| `mod` | `ModFx.ts` | chorus / flanger / phaser / barber off one LFO + envelope | `modDelayWorklet` (chorus/flanger) |
| `gate` | `GateFx.ts` | tempo-synced trance gate | — |
| `noise` | `NoiseFx.ts` | a generator: swept noise riser added on top (send-style) | — |
| `comp` | `CompFx.ts` | GLUE / FET / OPTO / LIMIT, sidechain from INT · other deck · MIC · SMP pads (`scSrc` 0–3) | `compWorklet` |

The comp in LIMIT mode is also the master brickwall (see [audio-io.md](./audio-io.md)). The
deck **pushes** tempo, bar grid and key into Gate, Noise and Mod (2026-11-30); the panels no
longer pull them. A rack is restored only once its worklets exist. A device whose module failed
to load runs as a pass-through and is rebuilt when the module arrives (`rebuildDegraded`).

- **`FxDevice`** is the contract every device implements: `input`/`output` gain nodes, a
  `bypass`, a generic string-addressed param bus (`setParam`/`getParam`/`snapshotParams`),
  `reset()`, and an optional `dispose()`. The single seam that session-sync, automix, and
  MIDI all address.
- **`BaseFxDevice`** is the base for every device except the EQ: a dry
  pass-through in parallel with the subclass's wet graph, summed at `output`, with a `mix`
  param and click-free bypass.
- **`FxRack`** wires `chainIn → dev0 → … → output` and re-wires on add/remove/reorder
  (gain-node splices are glitch-free). A permanent inner `chainIn` keeps the deck's
  pre-rack spectrum tap alive across rebuilds.

**Every device is a first-class citizen — the EQ included.** `Eq3` implements `FxDevice`;
it's a single persistent instance (`deck.eq`) that can be pulled out of / pushed back into
the chain but is never destroyed, so the `eq*` proxies / colour filter / automix / MIDI
always have a live target. The EQ's *params* ride the existing `eq*` ControlParams; only
its *presence + position* ride the FX sync.

### UI — the tabbed strip (`FxStrip.tsx`)

A row of chains, each folding open to its device tabs, over one full-size device panel (so
the EQ curve keeps its height). Under the panel is a shared **foot** that acts on the selected
device: **↺** reset (the device's params, not its mix or on/off), the **MIX** fader (wet/dry,
in the same place for every device), and **⏻** power (bypass; SHIFT = hard kill, no ring-out —
the button fades with the tail while it rings out). Add a device from the `+` picker, **drag a
tab to reorder**. **Right-click a tab** for its preset menu, which also holds **⇄ copy to the
other deck** (bringing the chain with it if the other deck lacks it) and **✕ remove**. A
chain's own right-click menu has the same verbs for the whole chain. Device bodies are
height-anchored to a shared `--fx-body-h` (on `.eq-pro`) so every tab and both decks stay
aligned.

**On the controller** (FLX4 BEAT FX section, `FxStripCtl` + `fxBoardMenu.ts`): BEAT ◀▶ moves
the selected tab, SHIFT+BEAT ◀▶ reorders it, and FX SELECT opens the **same** preset menu and
add picker the mouse opens. A menu opens on PRESS. Landing on a preset auditions it; backing
out restores the device. SHIFT+FX SELECT arms a remove that a second press within 2 s
confirms.

### EQ — the parametric curve (`EqCurve.tsx` + `Eq3.ts`)

Five nodes dragged in 2D over a live spectrum (HP-cut · LOW shelf · MID bell · HIGH shelf ·
LP-cut). **Every control is on the curve** (2026-11-29). The band-edit subrow that used to sit
under it (SHAPE · FREQ · GAIN · Q) is gone, and the curve takes its height.

- **Drag a node:** X = frequency, Y = gain (a cut's Y is its resonance). Past the graph's floor
  the drag keeps going to the full cut (−40 dB). SHIFT = fine.
- **Wheel over a node:** its width (Q), no modifier.
- **Shape:** each node draws its response in miniature (bell, shelves, notch, cuts). A tap on
  the node that is **already selected** steps LOW/MID/HIGH through **bell / lo-shelf / hi-shelf
  / notch** (a first tap only selects). It swaps the biquad `type`, so the curve
  (`getFrequencyResponse`) follows for free.
- **Width:** a selected bell or notch shows two slim handles on the curve at its band edges;
  drag outward to widen. Shelves show none (Web Audio ignores Q there).
- **Keys** on a focused node: ←/→ a semitone, ↑/↓ 0.5 dB, `[` / `]` width, Enter/Space steps
  the shape. Double-click / right-click resets the band.
- The dB scale is one smooth warp (plain to −6 dB, then compressing), with no separate kill
  strip, and a notch's node sits at the tip of its own dip.
- Shapes ride the `eq*Shape` / `eqLowQ` / `eqHighQ` ControlParams (the same per-EQ sync path as
  the rest of the band params — see Session sync below), so they persist + sync 1:1.
- Not built: **SLOPE** for the HP/LP cuts (12/24/48 dB-oct) — it needs cascaded biquads +
  curve-math changes, not just a `type` swap.
- The curve takes the watch-only lock from `FxStrip` and refuses every gesture under it.

### Delay (`DelayFx.ts` + `DelayPanel.tsx` + `DelayViz.tsx`)

A stereo dub/DJ delay modelled on the Waves H-Delay (character) and Arturia Delay Eternity
(architecture): two delay lines with band-pass'd feedback, **Mono / Ping-Pong** topologies,
**Repitch / Digital / Fade** time-change modes, **Freeze** (infinite hold), filtered
feedback (resonant HP + LP), analog **DRIVE** (a worklet-free waveshaper),
**modulation** (LFO → delay time), **ducking** (pure-Web-Audio sidechain), and **WIDTH**
(L/R time offset for organic stereo). There is no LoFi/bitcrush stage in the delay.

**The viz is the control surface** (2026-07, `DelayViz.tsx`); there is no knob grid. Grab an
echo tap: sideways sets TIME (SYNC snaps to the note grid), up/down sets FEEDBACK. The bar
below the axis is the right channel, and dragging it sideways sets WIDTH. The two gutter lanes
are DUCK (left) and DRIVE (right). The filter ribbon sets HP/LP, and dragging the band's body
sweeps both, which is why the LINK button is gone (the `link` param survives for old
presets). The LFO wobble (depth × rate) is one gesture on the viz too. What remains as chips
in `DelayPanel.tsx` is SYNC, RPT/DIG/FADE, MONO/PING and ❄ FREEZE.

`DelayViz` is **three layers sharing one viewport** (imperative canvas) so the otherwise-
invisible character params can be seen:

1. **HP/LP filter** — a full-height bandpass *hill* backdrop (the echoes' tone window on a
   log-freq scale; flattens to full width when the cuts are parked open).
2. **DEPTH/RATE** — a **live scrolling LFO sine** (amplitude ∝ depth, wavelength ∝ rate, phase
   advances via `performance.now()` so it actually moves); the taps slide with it.
3. **Echo taps** — the predictive timeline: dry hit at t=0, taps decaying by `feedback^n` over a
   beat grid, ping-pong split L-up/R-down, **WIDTH** as an L/R x-split, **DUCK** as a sidechain
   dip recovering over ~½ beat, **DRIVE** as a warm glow, **Freeze** holds every tap.

It only runs an animation loop while the LFO is active (`depth>0 && rate>0`); otherwise it's a
single static draw (no idle rAF), and the canvas re-allocates only on real resize.

### Session sync (`protocol.ts` + `src/htl/room/fxWire.ts`)

Additive, no server change (the room relays intents generically and stores the snapshot
opaquely). Every emit site builds its intent through `fxWire.ts` (`fxParamIntent`,
`fxBypassIntent`, `fxRackIntent`), so sender and receiver cannot drift:

- `{ kind: "fxParam", deck, slot, param, value, chain?, fx? }` — a live knob move.
- `{ kind: "fxBypass", deck, slot, value, chain?, fx? }` — device bypass.
- `{ kind: "fxRack", deck, rack: FxSlot[], chains?: FxChainSlot[] }` — add/remove/reorder,
  chain edits and chain-preset recalls, + late-joiner catch-up. `rack` is the master chain;
  `chains` carries the stem chains.
- ★ `slot` is **not** an address any more. It indexes `chains.flatMap(devices)`, which
  differs between two boards the moment their chains do. `chain` (the chain's NAME) + `fx`
  (the device kind, unique within a chain) is the real address; `slot` stays for older
  peers.
- `DeckSnapshot.fx?: FxSlot[]` — the master chain (order + presence + per-effect params;
  the EQ slot carries empty params). `applyFxSnapshot(undefined)` is a no-op so an older
  snapshot can't wipe a guest's EQ.

## Pad FX — the FX and FX2 banks (`fxPads.ts`, `movePads.ts`)

- **FX** pads are the **focused chain's devices in order** (`Deck.padChain`, else the
  master): slot *i* is device *i*, so moving a device moves its pad. Each kind has a throw
  (ECHO, VERB, SAT, CRUSH, MOD, EQ curve throw, GATE, NOISE). A device with no throw (COMP,
  a stem chain's EQ) gets a generic pad whose throw is its bypass. A plain press is live
  while held; SHIFT+press latches.
- **FX2** is not a chain: LOCK (key lock) · BPM ± (next tempo range) · KEY ± (next key range) · GAIN
  (match gain) on top (2026-12-24), and the four stems on pads 5–8 (DRUMS · BASS · VOCAL · INST: tap toggles,
  SHIFT solos). Pads 1–4 run the same board actions as the keys Z, S, D and R (`FxPadDef.action`) and send
  those intents, never a pad press. FREEZE · SPIN · BRAKE · CUT held 1–4 until then: sets recorded before
  still play them, since `@moves:N` on the wire keeps its old meaning (`MOVE_PADS`).

## Printing effects into a sample (`SourceRef.fx`, 2026-12-02)

A grab onto an SMP pad records the deck's EQ and master-chain devices **as data**
(`Deck.fxPrint()` → `FxPrint { chain: {kind, params}[] }`, `src/htl/studio/source.ts`), and
the bake renders them into the audio offline, on every device. Turning the deck's knobs
afterwards does not change the pad. A printed sound plays on the master, so it is not
processed by the deck's effects a second time. See [audio-io.md](./audio-io.md).

## Sampler — the kit pads (as of 2026-12-16)

`Sampler.ts` (voice engine, and the one place the **pad layout** is written down) +
`useSampler.ts` (state) + the pad grid inside `DeckControls.tsx`. Pads are one **flat index**:

| Index | Bank | What a pad holds |
| --- | --- | --- |
| 0–7 | *(dormant — was GLBL)* | nothing: GLBL was removed 2026-12-11; the voices stay in the layout so learned MIDI indices do not shift |
| 8–15 | **SMP**, deck A | kit pads 1–8 of the bank on show |
| 16–23 | **SMP**, deck B | kit pads 9–16 of the bank on show |

- **SMP pads are the kit** (ruling 929a81ea). A press plays a kit pad (`engine.studio.kit`, 8 banks
  of 16, `kitBank.ts`). Every pad edit is a kit op the room gets; every board bakes the audio from
  its own copy of the source (no audio on the wire).
- **What a pad holds** — a reference, either a **slice of a track** (a grab: the active loop, else 4
  beats from the playhead, carrying the stems you could hear and the deck's printed effects), or an
  **owned clip** (`c:<id>` in `/api/samples`, ≤30 s, ≤12 MB): a MIC or MASTER take, or an IMPORTed
  file (or one dropped on the pad). The source picker is `PadSource.tsx`; a new sound keeps the pad's
  mode and route (`padKeeps`).
- **Where a pad sounds** — `BoardPad.route` (`KitRoute`): `A` / `B` (that deck's `rack.inject`, so
  the master chain, EQ and fader shape it), `master` (past both decks), or **into a named chain**
  (`"A:<chain>"`, stored by name; `FxRack.chainInput` connects it to that chain's head, and a name the
  deck no longer has falls back to the channel). A printed sound plays on the master by default so
  it is not processed twice.
- **The pad's menu is its sample editor** (`SampleEditor.tsx`, right-click / long-press): the
  waveform with start/end and whole-slice move, Pitch · Fine · Gain · Fade in · Fade out, Rev and
  Sync, the stems as dots, the play mode, and the route as a dropdown from the name row. Waveforms
  come from `src/htl/studio/samplePeek.ts` (any slice, baked on demand, batched per draw).
- **GLBL is gone** (2026-12-11, PR #25): its clips moved onto kit bank H (`migrateGlobals`; the
  server turns a row's pad `g<n>` into `c:<id>` via `PATCH /api/samples/:id`), and the mixer's record
  button went with it (recording is the pad source's MIC / MASTER).
- **The kit follows the account** (PR #24): `GET/PUT /api/kit` (`server/kit.ts`, table `user_kit`,
  migration 0042) stores the kit fields, merged per pad; a fresh device adopts them.

Per-pad mode (oneshot/gate/loop/bounce) + gain + pitch; one voice per pad (retrigger
replaces). MIDI: `sampler0..23` learnable actions, **the same flat index** (0–7 now play nothing) — `controls.ts`
derives its count and labels from `Sampler.ts` so the two cannot drift (they did once:
a 12-global learn list against an 8-global sampler mapped every learned pad past the
eighth onto the wrong one, and named four pads that do not exist).

---

## Stem chains — the rack is a partition, not one line

*(2026-08 onward. The single ordered chain above is now the MASTER chain; a deck can
own several.)*

A **chain** claims a subset of the four separated stems and processes only those.
Stems are a **partition**: a stem has exactly one owner, so taking it takes it from
whoever held it, nothing is heard twice, and the chains sum back to the track. One
chain over all stems *is* the flat rack that shipped before chains, which is why
every slot-indexed caller kept working — `rack.list` is the master's devices, and
`rack.allDevices` is everything in signal order.

- `FxChain { id, name, stems, devices }`; `FxAddr { chain, kind }` replaces "slot N"
  wherever a chain matters. Kinds are unique **within** a chain, free **across** them.
- Chain order is arrangement only — chains are parallel, so reordering the row moves
  nothing in the graph.
- **Persistence**: `DeckSnapshot.fx` is the MASTER chain alone; the stem chains ride
  `DeckSnapshot.fxChains` (`FxChainSlot[]`). That field was missing until 2026-09-01,
  which meant a refresh silently returned you to one chain — worth knowing if you see
  an old bug report.
- Chain **ids are not restored** across a reload: they are per-deck sequence numbers
  that mean nothing afterwards. The NAME is what a DJ recognises and what is preserved.
- **Reserved chains** (as of 2026-12-07) are keyed by name and pinned to the right of the
  row, in fixed order: `AUTO` (seeded the first time AUTO runs a transition), `MIC`
  (seeded the first time the mic points at this deck; fed through `rack.micIn`, claims no
  stems), then the master. The user's chains sit to the left and reorder freely. Deleting
  a seeded chain turns that seeding off.
- A stem chain on a deck without stems shows **WAIT** (`chainWaitingForStems`) instead of
  silently doing nothing.
- `rack.inject` (the scratch voice and the SMP pads) always reaches the channel sum,
  whatever the stem taps do.

## Preset banks — an arrangement, not a list

`src/htl/audio/fxPresets.ts` is the bank engine, and it serves **all ten banks**: the
nine devices *and* chains (`CHAIN_KIND`), because the engine only ever reads a leaf's
`name` and does not care what kind of body hangs off it.

```
FxRow   = FxLeaf | FxGroup          a top-level row: a preset, or a named section
FxLeaf  = FxBody | FxRef            a preset you own, or a REFERENCE to a shipped one
FxBody  = FxPreset | ChainPreset    {name, params} or {name, stems, kinds}
FxBank  = { rows: FxRow[], gone: string[] }        `gone` = tombstones, by name
```

★ **No built-in presets since 2026-12-16** (operator: "keep the preset system but remove built in
presets"). `FACTORY_PRESETS` and `FACTORY_CHAINS` are empty, so rules 1–4 below now only
matter for a bank stored before then: its refs drop on load, its own rows and sections stay.
A saved effect preset carries `stems` (the chain bits of the chain it was saved from; the
master saves untagged), and `presetFitsStems` filters both menus by the chain's stems:
untagged presets and the master show everything, otherwise they must share a stem. Rows are
hidden at render, never removed, so every drag path still addresses the stored arrangement.

Four rules, and they were the whole design while built-ins shipped:

1. **References, not copies.** An untouched factory preset is stored as `{ref: name}`,
   so its params still live in code and can be improved in a later release without
   going stale in a bank someone organised a year ago.
2. **Tombstones, not holes.** Deleting a shipped preset records the name in `gone`.
   That is also what distinguishes "I deleted everything" from a bank written before
   references existed — a legacy bank has rows, no refs and no tombstones.
3. **Freshness appends.** Any factory preset neither present nor suppressed is appended
   under a synthetic `NEW` section, so a release that adds presets still reaches you.
4. **Editing materialises.** Changing a referenced preset turns it into a row you own,
   with the shipped one still behind it — which is what `revert` returns to.

★ **Every mutation edits the RESOLVED list** (`ensureArrangement` → `resolveFxRows`),
never the stored rows. They differ by that synthetic `NEW` section, and while the
mutations edited the stored list, every index from `NEW` onward addressed a different
list than the one on screen — a drop into it hit `rows[undefined]` and returned
silently, which reads as "this preset is locked". If you add a mutation, take its rows
from `ensureArrangement`.

**Account sync** is two one-way legs, deliberately: the working copy stays in
localStorage (the menus and the hardware preset browse read it synchronously and
cannot await), every write announces itself into `settings.fxBanks`, and the inbound
direction writes the account's banks back down. That inbound hydrate must depend on
`settings.fxBanks` — the blob always arrives *after* mount — and is dirty-checked so
the outbound leg's own state update cannot loop it.

**The bank was a map of the device** (until the built-ins were removed, 2026-12-16;
`fxBank.test.ts` now tests the arrangement on a seeded saved bank). It held every shipped bank to four
invariants, discovered by iterating `FACTORY_PRESETS`: sections of 2–4 with every preset inside one; one identical key set
across the bank (an omitted param INHERITS, so a partial preset is nondeterministic,
not smaller); no key shipped at a single value; and no two presets identical under two
names. Writing these found four devices' worth of controls that had shipped and been
demonstrated by nothing.


---

## Measuring a bank (fxlab)

```bash
node scripts/fxlab/fxlab.mjs --kind eq --bank --signal pink --seconds 2
```

**Pink, not white.** White noise is flat per-Hz, so half its energy sits in the top
two octaves — under white, killing the bass looks free and killing the highs looks
catastrophic, which is the opposite of what happens to music. Pink is equal energy
per octave, roughly what a mixed track looks like, so a level delta against it
means something.

**Read the `input` line first.** fxlab reports its own stimulus now; if it says
`NO INPUT`, nothing below it is a measurement. That assertion exists because an
estimator with nothing to estimate estimates noise, confidently, to four decimals.

### The EQ bank, measured 2026-09-01

Output RMS relative to the stimulus, pink, 2 s:

| | Δ | | Δ |
|---|---|---|---|
| Air Lift | **+1.0 dB** | Mid Scoop | −2.5 dB |
| Tilt Warm | +0.5 | High Kill | −2.8 |
| Sub Drop | −0.9 | Deep Notch | −2.9 |
| Mud Cut | −1.0 | Split Low | −3.0 |
| Rumble Guard | −1.5 | Riser | −3.1 |
| Tame Harsh | −1.5 | Telephone | −3.3 |
| De-Cymbal | −1.3 | Vocal Focus | −3.4 |
| Kick Notch | −1.8 | Sub Bump | −3.5 |
| Tilt Bright | −2.2 | Split High | −3.9 |
| Bass Kill | −2.4 | Radio | **−4.5 dB** |

A 5.5 dB spread. Most of it is honest — RADIO and TELEPHONE band-limit hard,
SPLIT HIGH removes the lows on purpose, and a KILL *should* read quieter (the
band is gone; compensating back to unity would make a bass kill louder in the
mids than the track it replaced).

**Two worth an ear, not a formula:**

- **SUB BUMP** reads −3.5 dB on pink despite being a +12 dB low bell. Pink has
  little sub energy, so the boost has little to grab and only its `out: -3` trim
  shows. On real material with actual sub content it will be much louder. This is
  the case where the measurement and the intent disagree and **the intent is
  probably right** — do not "fix" it from this number alone.
- **TILT WARM (+0.5) vs TILT BRIGHT (−2.2)** are meant to be mirror images and are
  2.7 dB apart, because a low shelf at 250 Hz covers more octaves of pink than a
  high shelf at 4 kHz does. Making them symmetric is a real (small) improvement.

> These numbers are a **floor, not a verdict**. They say no preset is broken or
> wildly out of line. They cannot say whether one sounds good, and the whole bank
> is still un-ear-tested — see ROADMAP.

## Preset-bank coverage (fxlab --coverage, 2026-09-22; historical: the factory banks were removed 2026-12-16)

`node scripts/fxlab/fxlab.mjs --coverage` audits all nine factory banks: 134 presets, 130 params.
It answers two questions a listening test cannot.

**Never moved** — a capability of the effect no preset demonstrates. Exactly one across the whole
rack: COMP's `scSrc`, and it was a live defect rather than a gap. `scExt` opens the worklet's
external-detector gate; `scSrc` is what makes AudioEngine patch the other deck (or the mic) *into*
that detector. The two DUCK presets shipped with `scExt:1` and no `scSrc`, so the gate opened onto
an input nothing was connected to. Measured: an open gate with no source renders **bit-for-bit
identical to bypass** (burst, 4 s — peak 1.383, rms 0.0942 both ways), against −29.1 dB rms with
the detector on its own audio. Both DUCK presets were pass-throughs. Every comp preset now states
its source, and `fxBank.test.ts` pins gate ⇔ source.

Note for anyone reading `compWorklet.ts:98`: the `scIn.length` guard there cannot fire **in this
graph**, and the reason is ours, not Chromium's. `CompFx` creates `sidechain` as a GainNode and
connects it to input 1 *unconditionally* (`CompFx.ts:81`), so the edge always exists whether or not
AudioEngine has patched a source into that gain. `inputs[1].length` answers "is there an edge",
which is always yes, and never the question it is standing in for — "is a source patched in". An
unpatched detector therefore arrives as **silence**, not as absence.

(Measured by Metron with the answer encoded in the output signal, since port messages never reach a
processor offline: 1.0 when `inputs[1]` is empty, 0.5 when a channel is present. Disconnected read
1.0 — so the platform is honest and reports an empty array, exactly as the spec says. My first
write-up here blamed Chromium; it was our own parked node.)

The transferable rule, narrowed: `inputs[i].length` is a fact about the **graph**, never about the
signal, and one permanently-connected intermediate node makes it constant. A conditional edge can
be tested this way; an edge with a gain parked on it cannot. And where the app already knows the
answer — `scSrc` — asking the audio graph instead is the mistake, whichever way it answers.

**Leaks** — params some presets set and others omit. `applyPreset` does not reset the device first,
so an omitted param is inherited from whatever was loaded before, and the bank would sound
different depending on the order you browsed it. Currently **zero** in all nine banks; the rule is
pinned per-bank in `fxBank.test.ts` so it stays that way without a Chromium.
