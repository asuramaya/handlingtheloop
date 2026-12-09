# Audio I/O — samplers, recorders, mic, and outputs

The map of how sound gets *in* (mic, captures), gets *sliced* (sampler), and gets *out* (master/PA,
headphone cue, second device). Source of truth: `src/htl/audio/` (`AudioEngine`, `Sampler`,
`MicInput`, `micChain`, `Recorder`, `recorderFormat`, `ringRecorderWorklet`, `masterHeadroom`) +
`src/components/useSampler.ts` + `src/htl/state/kitBank.ts`. Current as of 2026-12-07.

## Signal flow

```
                         mic sidechain dips musicBus.gain
                                      │
 deck A (rack/EQ/fader/xfade) ─┐      ▼
 deck B (rack/EQ/fader/xfade) ─┴─→ musicBus ─┐   global pads, printed SMP sounds,
   ▲ SMP pads, scratch: rack.inject           │   studioBus, mic talkover (route "master")
   ▲ mic (route A/B):   rack.micIn            ▼        │
                                           master ◀────┘
                                              ├─→ masterMeter (pre-limiter)
                                              ▼
                     headroom (Settings trim, 0 … −12 dB, default 0)
                                              ▼
                 limiter: CompFx LIMIT worklet (−0.3 dB ceiling, 1.5 ms lookahead)
                 (native DynamicsCompressor −3 dB / 20:1 only until the worklets load)
                                              ▼
                     masterOut ─→ ctx.destination ─→ PA (setSinkId)
                        └─→ ring recorder, "master" capture (the as-heard mix)

 deck pre-fader cueSends ─┐
 mic monitor (PFL) ───────┴─→ cueMaster ─→ cuePflGain ─┐
                                                       ├─→ cueOut ─→ MediaStreamDest ─→ <audio>.setCueSinkId ─→ 2nd device
                          master ─→ cueMasterSend ─────┘   (level)
```

`cuePflGain` / `cueMasterSend` are the two sides of the **CUE↔MST** constant-power blend; `cueOut.gain`
is the headphone master level.

**The master limiter.** The native compressor it starts with (3 ms attack, no lookahead) is not a
limiter: short peaks pass. Once the worklets load, `installMasterLimiter` swaps in a `CompFx` in
LIMIT mode (`makeMasterLimiter`). Everything that captures the mix taps `masterOut`, the one node
that survives the swap. Before this, captures tapped `master`, which handed the ±1-clamping WAV
encoder samples over full scale. **Headroom** (`setMasterHeadroomDb`) sits between `master` and
the limiter. It defaults to 0 dB, so nobody's sound changes until they set it. 3 dB removes the
cross-deck pumping when two decks sum over the ceiling (fxlab `--master-duck`). **Per-deck
limiters** (`setPerDeckLimiter`, one `CompFx` on each `deck.output → xfade` edge) exist too. They
are off by default and are built only the first time someone turns them on.

## Samplers — 24 voices, 3 banks (`useSampler.ts`)

| Bank | Pads | Source | Routes to | Storage / sync |
|---|---|---|---|---|
| **Global (GLBL)** | 0–7 | Uploaded files **or** captured clips | **Master** (un-ducked, cuts through) | Account-stored (D1 + R2, `server/samples.ts`); syncs across your devices; guests fetch via the room-membership gate (#48) |
| **Deck A SMP** | 8–15 | Kit pads 1–8 of the bank on show | **Deck A** `rack.inject` (master chain → fader → crossfader), tempo-synced to the deck | The **kit** (`engine.studio.kit`, part of the arrangement document): a grab, clear or edit is an op the room gets; every board bakes the audio from its own copy of the track (no audio on the wire) |
| **Deck B SMP** | 16–23 | Kit pads 9–16 of the bank on show | **Deck B** `rack.inject` | Same |

**The SMP pads are the kit** (ruling 929a81ea). The old per-track region store moves into kit
bank A once per track and then forgets that track. There are 8 kit banks (A–H, `kitBank.ts`, 16
pads each). Which bank is on show is this device's view, not room state. A grab takes the active
loop, or 4 beats from the playhead if there is no loop. It records the **stems you can hear** (a
subset, or the full mix) and the **deck's effects as they are now** (`SourceRef.fx`: the EQ and the
master-chain devices, as data). Both are printed into the audio at bake, on every device. A
printed sound plays on the master, so it does not pass through the deck's effects a second time.

Per-pad: **mode** (`oneshot` · `gate` · `loop` · `bounce`), **gain**, **pitch** (semitone varispeed).
**Right-click an SMP pad ▸ Edit sample** (`SampleEditor.tsx`) for start/end, transpose, detune,
gain, fades, reverse, tempo sync/free and mode. It moved there from the retired song panel on
2026-12-05. Each change is a kit edit; a drag is one undo.

## Recorders — capture → Take → pad (`Recorder.ts`, `ringRecorderWorklet.ts`)

- **Recorder (tap):** `startCapture("deckA" | "deckB" | "mic" | "master")` points it at
  `deck.output`, the mic tap, or `masterOut` (post-limiter) — `setSource(node)` →
  `MediaStreamDestination` → `MediaRecorder` → `stop()` decodes to an AudioBuffer **and** re-encodes
  to **WAV** (WAV reloads everywhere). The capture format is the first **lossless** one the browser
  supports (`recorderFormat.ts`: webm/pcm, wav, flac). Where there is none (Safari/iOS) it uses the
  browser's default. A lossy take that decodes back above ±1 is scaled to fit
  (`takeGain.ts`, `lastFitGain`) rather than clipped. `start(maxSec=30)` auto-stops.
- **Master ring** ("grab what just happened"): `ringRecorderWorklet` holds a rolling **24 s** circular
  buffer on `masterOut`; a `grab` message dumps the last N seconds *retroactively*. The node is always
  pulled (its silent output stays wired toward the destination) so the ring stays fresh.
- A **Take** = `{ decoded buffer, WAV blob }`; captures land on the next free **global** pad.

## Mic — live input (`MicInput.ts`)

`getUserMedia → HPF (90 Hz) → level →` taps:
- **Talkover** → master, with an **audio-rate sidechain auto-duck** (mic envelope → `|x|` → LP 9 Hz →
  −depth → `musicBus.gain`; depth 0–1, default 0.6). Lands on **master** (PA, auto-duck on) or on
  deck **A** / **B** through that rack's own input, `rack.micIn` (no auto-duck there, or the mic
  would duck itself). The first time the mic points at a deck, that rack gets a **MIC** chain
  (`micChain.ts`, seeded once per device; deleting the chain turns this off), so the chain processes
  only the mic. Without a MIC chain the mic joins the channel where the injected voices do.
- **Monitor (PFL)** → the cue bus. It is taken **pre-level** (post-HPF), so you hear yourself in the
  'phones even with the talkover down.
- **Recorder tap** (post-level) → feed the Recorder to make a pad clip.
- **Sidechain key:** a COMP's `scSrc` can name the mic (2), as well as the other deck (1) or the
  sampler pads (3).

## Outputs — routing + devices (`AudioEngine.ts`)

- **Master → PA:** `musicBus + global pads + studioBus + mic → master → headroom → limiter → masterOut → ctx.destination`.
  `setSinkId(deviceId)` routes the whole context to a chosen device (Chromium/Edge: `AudioContext.setSinkId`).
- **Headphone CUE / PFL (2nd device):** deck **pre-fader** cueSends + mic monitor → `cueMaster`; a tap of
  `master` → `cueMasterSend`; both blend into `cueOut` → `MediaStreamDestination` → hidden `<audio>` →
  `setCueSinkId`. `setCueMix` (constant-power CUE↔MST), `setCueLevel` (headphone level). Pre-fader means
  you can cue a deck that's faded all the way out.
- **iOS background audio:** `enableBackgroundAudio()` — same MediaStream→`<audio>` bridge keeps sound
  alive when backgrounded.

## Platform asterisks

- **Stem-subset grabs** need stems on the deck; a phone plays stems separated elsewhere (see
  [stems.md](./stems.md)).
- **Output-device picking + the 2nd-device cue → Chromium/Edge** (`setSinkId`).
- **Mic → secure context** (HTTPS / localhost) + a user gesture for `getUserMedia`.
- **Lossless takes → where `MediaRecorder` offers one**; Safari/iOS takes are lossy (AAC) and may be
  level-fitted.

## Not built / known gaps

- **#58 live-blend region capture — mostly built (2026-12).** A grab records the audible stem subset
  and the deck's effects as data (`SourceRef.stems` / `SourceRef.fx`), and every board bakes them
  offline from its own copy of the track. So it syncs and works on every device; the old note had
  expected it to be session-only. Still missing: arbitrary per-stem *gains*. A grab records which
  stems are on, not how loud each is.
