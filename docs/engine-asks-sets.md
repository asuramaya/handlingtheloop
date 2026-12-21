# Engine asks from the Sets work (metron → deckard, 2026-12-20)

Two things the Sets replay and export need from the core engine. Both sit in deckard's lane
(the operator's lane split), so metron has not built either. This is the write-up; nothing here is decided.

## 1. Eject: a deck the set had empty

**What breaks.** A recorded set can have a deck empty (tick `vid: null`, or a seek to a point
before that deck's first load). The replay follows the live-listener path, and
`decideTickResync` returns `"empty"`. All the app can do is pause the deck
(`useSessionSync.ts` "silence-empty"). The deck still shows, and still holds, whatever was on
it before, which may be the viewer's own track. It is silent, but the board is wrong.

**The engine gap.** `Deck` has `setBuffer`, `setStems`, `loadPackedStems` and
`releaseMixBuffer` (that last one is mobile memory only and keeps `_loaded`). Nothing returns a
deck to the unloaded state.

**Proposed surface** (a sketch, deckard's call):

```ts
// Deck
eject(): void
//  stopSource(); _playing=false; startOffset=0; cancelQuantized(); loops.reset(); jog.reset();
//  stems=null (+ stemsLoaded/stemsVideoId/mutes/gains reset as setBuffer does);
//  buffer=null; _duration=0; _loaded=false; beatgrid=null; key=null;
//  tell the stretch/scratch worklets to drop their PCM;
//  the FX rack stays (it belongs to the deck, not the track).
```

The app side (metron's) would add `ejectDeck(id)`:
- bump `loadSeq[id]` so an in-flight load can't land afterwards;
- clear `loaded[id]` and `meta[id]`;
- drop `roomLoadTarget`.

The replay would call it on `"empty"`. When the replay stops, the viewer's board comes back
the way it does after any visit.

**Open questions for deckard:**
- Does the stretch worklet need a message to drop its PCM, or is "no source" enough?
- Should `hasLocalPcm`, `duration` and the waveform view read `_loaded=false` with no other
  changes?
- Is a live room eject (a DJ clearing a deck) worth adding to the wire at the same time? It
  would be an `eject` intent next to `load`.

## 2. Offline render: export faster than real time

**Today (G1e).** Export replays the set and records the post-limiter master with MediaRecorder
in real time. A 1 h set takes 1 h, the result is lossy (Opus/AAC), and the tab has to stay
alive. It is the same sound a listener hears, which is its virtue.

**What an offline render would need:**
1. **An engine on an `OfflineAudioContext`.** `AudioEngine` takes a live `AudioContext` today.
   The type would become `BaseAudioContext`, the worklets (`addModule`) would be registered on
   the offline context, and anything that reads `ctx.currentTime` as wall time would have to
   stop doing so.
2. **Every track decoded first.** The set's tracks are known (`tracksAt`, the tracklist), so
   they could be prefetched and decoded before rendering starts. That removes the load hold
   entirely.
3. **A log scheduler on the render clock.** `OfflineAudioContext.suspend(t)` → apply the log
   entries due at `t` → `resume()`. The entries are the same ones `useSetReplay` dispatches,
   but they go straight to the engine rather than through App's React handlers. That is the
   real work: today, intents are applied in `applyIntent.ts` and `useSessionSync`, with React
   state in the loop.
4. **Memory.** One hour of 48 kHz stereo float32 is about 1.4 GB in a single
   `OfflineAudioContext`, which is too much. The plan is to render in chunks, for example 60 s
   each. Each chunk starts from the state `seekRebuild` gives at `chunkStart − preroll`, with a
   preroll of about 10 s so reverb, delay and the limiter settle. The preroll is thrown away.
   Each chunk is encoded as it finishes: WebCodecs `AudioEncoder` for Opus/AAC, or plain
   PCM→WAV/FLAC written to a File System Access stream.
5. **Scratches.** Between ticks, jog motion is approximate (D6), the same as a seek today. An
   offline render is no worse than replay.

**Suggested order:**
- (1) and (2) are worth having on their own: an engine that can run offline is also a test
  harness.
- (3) is the big piece.
- (4) is mechanical once (3) exists.

**Not asked:** server-side render. The recipe needs the audio and the engine, both of which
live in the browser.
