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
 deck B (rack/EQ/fader/xfade) ─┴─→ musicBus ─┐   master-routed pads, printed SMP sounds,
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
                                                       ├─→ cueOut ─→ MediaStreamDest ─→ <audio>.setSinkId ─→ 2nd device, or the controller's jack (3-4)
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

## Samplers — the kit pads (`useSampler.ts`, as of 2026-12-16)

| Voices | Pads | Source | Routes to | Storage / sync |
|---|---|---|---|---|
| 0–7 | *(dormant)* | — | — | Was GLBL, removed 2026-12-11; its clips moved to kit bank H. Kept so the flat index (and learned MIDI) does not shift |
| 8–15 | **Deck A SMP** — kit pads 1–8 of the bank on show | A track slice (grab), or an owned clip: a MIC / MASTER take or an imported file | The pad's **route**: deck A or B (`rack.inject`: master chain → fader → crossfader), `master`, or into a deck's named chain (`FxRack.chainInput`) | The **kit** (`engine.studio.kit`, part of the arrangement document): every edit is an op the room gets; every board bakes from its own copy (no audio on the wire). Clips live in D1 + R2 (`server/samples.ts`, pad `c:<id>`); the kit itself follows the account (`/api/kit`, `user_kit`) |
| 16–23 | **Deck B SMP** — kit pads 9–16 | Same | Same | Same |

**The SMP pads are the kit** (ruling 929a81ea). There are 8 kit banks (A–H, `kitBank.ts`, 16
pads each). Which bank is on show is this device's view, not room state. A grab takes the active
loop, or 4 beats from the playhead if there is no loop. It records the **stems you can hear** (a
subset, or the full mix) and the **deck's effects as they are now** (`SourceRef.fx`: the EQ and the
master-chain devices, as data). Both are printed into the audio at bake, on every device. A
printed sound with no route chosen plays on the master, so it does not pass through the deck's
effects a second time.

Per-pad: **mode** (`oneshot` · `gate` · `loop` · `bounce`), **gain**, **pitch**, **stems**, **route**.
**Right-click (or long-press) an SMP pad** for its sample editor (`SampleEditor.tsx`): the source
(DECK / MIC / MASTER / IMPORT), start/end and whole-slice move, pitch, fine, gain, fades, reverse,
tempo sync, stems, mode and route. Each change is a kit edit; a drag is one undo. A new sound on a
pad keeps its mode and route.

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
  *(As of 2026-12-16 nothing in the UI calls it: `grabBars` / `grabRing` lost their caller with
  the mixer record button. The ring still runs; whether a pad source gets a "grab the last N bars"
  choice is open.)*
- A **Take** = `{ decoded buffer, WAV blob }`. A capture is started from a pad's own source picker
  (`PadSource.tsx`: MIC or MASTER, ≤30 s) and lands on **that pad** as an owned clip (`assignClip`);
  the mixer's record button and the global pads it fed were removed 2026-12-11.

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

- **Master → PA:** `musicBus + master-routed pads + studioBus + mic → master → headroom → limiter → masterOut → ctx.destination`.
  `setSinkId(deviceId)` routes the whole context to a chosen device (Chromium/Edge: `AudioContext.setSinkId`).
- **Headphone CUE / PFL (2nd device):** deck **pre-fader** cueSends + mic monitor → `cueMaster`; a tap of
  `master` → `cueMasterSend`; both blend into `cueOut` → `MediaStreamDestination` → hidden `<audio>` →
  a second device. `setCueMix` (constant-power CUE↔MST), `setCueLevel` (headphone level). Pre-fader means
  you can cue a deck that's faded all the way out.
- **Main output, as in other DJ software** (operator, 2026-12-29; `planMain`, `AudioEngine.routeMain`): **Output
  device → Automatic** plays on a plugged-in DDJ-FLX4's RCAs (1-2), else on the system's output. Another
  output chosen by hand plays as well as the RCAs, like rekordbox's PC MASTER OUT, so the board's MIX knob
  has its MST side either way. That copy (`mainToo`) rides in the headphone stream, about 60 ms behind, and
  only on Linux: elsewhere the FLX4's channels are reached only when it is the main output, so a laptop
  chosen by hand there means no FLX4 sound. `default` chosen by hand gets no copy (it may be the FLX4).
  An output unplugged while playing: Chrome suspends the context, and `sinkGone` resumes it on the next one.
  ★ Moving a running context to another output can crash the tab (Chrome 150, Linux, under load). So the
  output in force is remembered (`lastMain`) and the next load opens on it: 60 loads, no crash. A move while
  the page is open (plugging, unplugging, the setting) pauses the sound around it, which crashed less often.
- **The controller's own headphone jack** (`cueJack.ts`, `AudioEngine.routeCue`): a DDJ-FLX4 is one device
  with four channels, speakers on 1-2 and headphones on 3-4. **Cue / Headphone → Automatic** (the default)
  finds it by name and sends `cueOut` to 3-4. Two routes: *native*, when the main output is the controller
  and the browser offers its four channels (`destination.maxChannelCount >= 4`), with no added delay;
  *stream*, on Linux, where Chrome reports 2 channels for every device but plays a 4-channel
  `MediaStream` as it is (measured 2026-12-22 on a virtual 4-channel device: no gaps in 14 s, right pitch,
  the cue a steady ~60 ms behind the speakers). A device not known to have four channels is never used: it would fold the
  cue into the speakers. Names are readable only after the one audio permission grant.
  The FLX4 blends inside the board: MIX, LEVEL and MASTER CUE act on the headphones after 1-2 and 3-4
  arrive, so on its jack the app sends the plain cue at full level and hides its own BLEND and LVL
  (`ownMixer`). MASTER CUE must be lit for the MST side to sound. On the *stream* route the board's
  master is therefore ~60 ms ahead of the cue inside the headphones too.
  ★ On Linux the sound server can move a playing headphone stream: once the system default has been the
  controller (or the cue device) and then something else, the cue follows the default and 3-4 fold into
  the speakers, with no event in the page. `freshenCue` opens a new stream as a cue starts and when the
  window gets focus while cueing. Chrome reuses a stopped stream for about 5 s, so the two overlap 400 ms
  and swaps are 7 s apart. A move while cueing is heard in the speakers until one of those.
  Not tried on a Mac or on Windows. From Chrome's source: on a Mac, 140 and 150 report only the speaker
  layout set in Audio MIDI Setup (quadraphonic would give four), and the current development source
  reports all of a device's channels; on Windows it is the channel count set for the device.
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
