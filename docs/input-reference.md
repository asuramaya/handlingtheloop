# Input reference: keyboard and gamepad

Every keyboard action and every gamepad control, derived from the code as of 2026-12-07.
Architecture (how all surfaces reach the same `HANDLERS` table, focus, access gate) is in
[control-surfaces.md](./control-surfaces.md); the DDJ-FLX4 map is in [ddj-flx4.md](./ddj-flx4.md).

## Keyboard

Sources: `KEY_ACTIONS` in `src/htl/state/keybinds.ts` (the map), `HANDLERS` and `onKey` /
`onKeyRelease` in `src/App.tsx` (what each action does), `src/App/libraryKeys.ts`,
`src/App/escapeKey.ts`.

### Rules

- **Focused deck.** Every action except `focusToggle` and `micToggle` drives the focused deck,
  through `decks.drive(id)`. A listener who has stepped up can key only their own deck. A
  watch-only participant (`lockedRef`) gets no deck keys.
- **Two bindings per action.** `primary` and `secondary`, stored as `KeyboardEvent.code`, so
  they do not depend on keyboard layout. Every secondary is blank by default. User bindings are
  merged over the defaults (`mergeBindings`). If two actions share a code, the one later in
  `KEY_ACTIONS` wins (`bindingIndex`); Settings ▸ Controls flags the clash (`bindingConflicts`).
  Remapping is in `KeyHelp.tsx`. Keymaps save as named profiles (`keyProfiles`).
- **SHIFT.** Held Shift, or the on-screen SHIFT latch, picks the action's shifted variant
  (`s = shift || e.shiftKey`). Shifted variants cannot be bound on their own key.
- **Modifiers.** Any Ctrl, Meta or Alt combination is ignored. Alt pressed alone toggles the
  Library dock.
- **Text fields.** A focused `textarea`, contenteditable or text `input` (checked on both
  `activeElement` and `e.target`) gets every key. In a text field, Esc blurs it. Sliders,
  checkboxes and buttons do not block board keys.
- **Auto-repeat.** A held key repeats its action, except CUE, which ignores repeats.
- **Key-up.** Only CUE (ends a hold on the mark, on both decks) and pads 1–8 (releases a held FX
  pad, on both decks) act on release. Every other action fires on key-down.
- **Docks stay live.** Settings, People, Session and Library leave the deck keys working.

### Global

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `focusToggle` | `Tab` | Switch the focused deck A ↔ B | — |
| `micToggle` | `` ` `` (Backquote) | Microphone talkover on / off (room-wide, not per deck) | — |
| — | `Alt` (alone) | Open / close the Library dock (hard-coded) | — |
| — | `Esc` | Close the most recently opened panel; with none open, open Settings. A dialog, menu, ⓘ bubble, key rebind or text field that handles Esc first takes precedence (hard-coded) | — |

### Transport

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `play` | `Space` | Play / pause (quantized start when grid lock is on) | Reset channel (tempo, pitch, EQ, filter, level, stems) |
| `cue` | `C` | CUE, rekordbox rules (`cueButton.ts`): playing → back to the cue point and pause; paused away from it → set the cue point; paused on it → play while held, return on release | Jump to track start |

### Mix

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `sync` | `F` | Beat sync (`pressSync`) | Reset tempo to 0 |
| `keyMatch` | `A` | Key match (`pressKey`) | Reset pitch to 0 |
| `keylock` | `Z` | Key lock on / off (couple / decouple tempo and pitch) | — (same as plain) |
| `tempoRange` | `S` | Cycle tempo range | nothing |
| `pitchRange` | `D` | Cycle pitch range | nothing |
| `matchGain` | `R` | Match gain (sets trim) | — (same as plain) |
| `grid` | `G` | Grid lock (snap magnet), both decks | Step the jump (skip) size (`nextSkip`) |
| `smartFader` | `T` | Arm / disarm Smart Fader (and force the FLX4's hardware Smart Fader off) | Enable / disable the crossfader and recentre it (needs full board control) |

### Grid edit

None of these change anything until grid edit is open; outside it they only show
"GRID · tap the BPM to edit the grid" (`gridEditRef` in `App.tsx`). Grid edit needs a beatgrid.

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `gridReset` | `\` | Open / close grid edit (works outside it) | Back to the analysed grid |
| `gridShift` | `X` | Lines half a beat later | Lines half a beat earlier |
| `gridEarlier` | `;` | Nudge lines earlier (`GRID_NUDGE_MS`, 5 ms) | Bar's 1 back a beat |
| `gridLater` | `'` | Nudge lines later (5 ms) | Bar's 1 forward a beat |

### Pitch

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `pitchDown` | `-` | Key down a semitone | Nudge tempo down (`TEMPO_NUDGE` 0.5) |
| `pitchUp` | `=` | Key up a semitone | Nudge tempo up (0.5) |

### Loops

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `loopIn` | `Q` | Pick up the loop-in edge so the jog / arrows can move it (`pressIn`) | Put loop-in at the playhead: inside a loop it moves the start, outside one it sets the in point (`loopIn`) |
| `loopOut` | `W` | Pick up the loop-out edge (`pressOut`) | Put loop-out at the playhead (`loopOut`) |
| `loopExit` | `E` | Exit the active loop, or reloop if none is active | Clear the loop |

### Pads and pad modes

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `padModeCue` | `U` | Pad mode: Hot Cue (cues 1–8) | Hot Cue 2 (cues 9–16) |
| `padModeFx` | `I` | Pad mode: FX | FX2 |
| `padModeLoop` | `O` | Pad mode: Loop | Roll |
| `padModeSampler` | `P` | Pad mode: Sampler (this deck's kit pads) | the same (GLBL was removed 2026-12-11; the Settings label still says "Global") |
| `chainPrev` | `,` | Previous FX chain (re-aims the FX pads); with an FX board menu open, back one level | — |
| `chainNext` | `.` | Next FX chain; does nothing while an FX board menu is open | — |
| `hotcue1`…`hotcue8` | `1`…`8` | Pad *n*, by the deck's pad mode (table below) | by pad mode (table below) |
| `beatLoop0`…`beatLoop7` | unbound | Beat loop 1/16, 1/8, 1/4, 1/2, 1, 2, 4, 8 (MIDI / rebindable). Same size again exits; another size resizes | — |

What pad keys `1`–`8` do in each mode (`HANDLERS.hotcueN`):

| Pad mode | Press | SHIFT + press |
|---|---|---|
| `cue` / `cue2` | Hot cue *n* (or 8+*n*): empty → store it here; set → jump there and play, from pause too. Grid lock quantizes the jump only when Settings `gridLockCues` allows (`quantizedHotCue`) | With a loop active and the slot empty: save the loop there. Otherwise clear the slot |
| `loop` / `roll` | Beat loop of size `LOOP_BEATS[n-1]` (1/16 … 8); same size again exits | same |
| `fx` | FX pad *n* (`fxPadPress`): on while held | Toggle the latch |
| `fx2` | 1 key lock, 2 tempo range, 3 key range, 4 match gain, 5–8 stem in / out | 5–8: solo the stem |
| `sampler` | Deck kit pad. Empty → capture the deck's loop into it; full → play | Clear the pad |
| `global` | *(retired 2026-12-11)* a deck left in `global` mode is read as `sampler` | — |

### Stems

All four do nothing until stem controls are ready (`deck.stemControlsReady`).

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `muteDrums` | `V` | Mute / unmute drums | Solo drums (same key again un-solos) |
| `muteBass` | `B` | Mute / unmute bass | Solo bass |
| `muteVocals` | `N` | Mute / unmute vocals | Solo vocals |
| `muteInst` | `M` | Mute / unmute instruments (`other`) | Solo instruments |

### Jog

The four arrows go through `jogBy` → `jogMode` (`src/components/jogMode.ts`):

1. A loop edge picked up (`deck.adjusting`) → step that edge.
2. Otherwise SHIFT held, or a loop active → move the whole loop.
3. Otherwise → beat-jump the playhead.

| Action id | Default | Does | SHIFT |
|---|---|---|---|
| `jogBackBeat` | `←` | Back 1 beat | Move loop back 1 beat |
| `jogFwdBeat` | `→` | Forward 1 beat | Move loop forward 1 beat |
| `jogBack` | `↓` | Back by the skip size | Move loop back by the skip size |
| `jogFwd` | `↑` | Forward by the skip size | Move loop forward by the skip size |
| `phraseBack` | `[` | Jump back a phrase | — (same as plain) |
| `phraseFwd` | `]` | Jump forward a phrase | — (same as plain) |
| `spinback` | `H` | Spinback, then catch and play | Stronger, longer spin (strength 20) |
| `releaseBrake` | `J` | Vinyl brake to a stop | — (same as plain) |
| `slip` | `K` | Slip mode on / off. This is a setting (`settings.slip`) and applies to both decks | — (same as plain) |
| `censor` | `L` | Censor: play backward; press again to slip-snap forward | Sustained reverse until the next press |

### While the Library is open

`libraryKeyAction` runs before the bindings and takes over these keys by fixed code. They cannot
be rebound, and they win over any action bound to the same code.

| Key | Does |
|---|---|
| `↓` / `↑` | Move the row cursor down / up |
| `←` / `→` | Cursor onto the sources (playlists) / onto the tracks |
| `Enter`, `NumpadEnter` | Load the highlighted track onto the focused deck |
| `Shift+Enter` | Load onto the other deck |

## Gamepad

Source: `src/htl/gamepad/GamepadEngine.ts` (the `PRESS` table and the `handle*` methods),
mounted by `useGamepad` in `App.tsx`. The pad produces `MidiEvent`s for `onMidiEvent`
(`src/App/useMidiRouting.ts`), so it uses the same focus, access gate and room sync as MIDI. It
is a focus-model surface: one control set drives the focused deck. The engine uses the first pad
with `mapping === "standard"` and falls back to the first connected pad. It polls once per
animation frame.

### DJ mode (Library closed)

Button indices follow the W3C standard mapping (Xbox names).

| Control | Index | Event | Does |
|---|---|---|---|
| A | 0 | `play` | Play / pause |
| B | 1 | `loopExit` | Loop exit / reloop |
| X | 2 | `loopIn` | Loop in |
| Y | 3 | `loopOut` | Loop out |
| LB | 4 | `grid` | Grid lock (as `G`) |
| RB | 5 | `shift` (deckless, held) | SHIFT while held; it applies to the pad's buttons as the focus-model shift |
| LT | 6 | `filterLp` fader | Low-pass amount = trigger depth; release → 0 |
| RT | 7 | `filterHp` fader | High-pass amount = trigger depth; release → 0 |
| View | 8 | `sync` | Beat sync |
| Menu | 9 | `keyMatch` | Key match |
| L3 | 10 | `cue` | CUE (hold previews from the mark, release returns) |
| R3 | 11 | `smartFaderToggle` | Arm / disarm Smart Fader |
| D-pad ↑ | 12 | `jogFwd` | Forward by the skip size |
| D-pad ↓ | 13 | `jogBack` | Back by the skip size |
| D-pad ← | 14 | `jogBackBeat` | Back 1 beat |
| D-pad → | 15 | `jogFwdBeat` | Forward 1 beat |
| Guide | 16 | `library` | Open / close the Library (enters crate-dig mode) |
| Share | 17 | `focus` | Switch the focused deck |
| Left stick ↔ | axis 0 | `jogTouch` + `jogTurn` (scratch) | Moving it grabs the focused deck's platter and scratches (5 ticks/frame at full tilt); centring it lets go. If focus changes mid-scratch, the old platter is released |
| Left stick ↕ | axis 1 | `zoom` | Zoom the focused waveform; up = in, one step about every 6 frames |
| Right stick ↔ | axis 2 | `crossfader` fader | Moves the crossfader at 0.015/frame; it stays put when you let go |
| Right stick ↕ | axis 3 | `level` knob | Focused channel volume at 0.012/frame, up = louder; it stays put |

Stick deadzone is 0.18 (with the range rescaled past it); triggers engage above 0.06.
Buttons fire on the press edge. Combined with RB they take the shifted action, for example
RB + A = reset channel and RB + L3 = jump to start.

**Beat rumble.** While playing, the pad pulses on every beat of the focused deck, or of the other
deck if only that one is playing. Downbeats are stronger (110 ms, 0.8 / 0.5) than other beats
(70 ms, 0.35 / 0.2). Each pulse fires `RUMBLE_LEAD_MS` (130 ms) of real time early, scaled by
the deck's rate, so that the late Bluetooth buzz lands on the beat. It uses `nextBeat` on the
tracked grid. Rumble needs `vibrationActuator.playEffect`.

### Crate-dig mode (Library open)

Whenever the Library dock is open, however it was opened (Guide, `Alt`, the chin), the DJ map
is suspended and the pad drives the library. A scratch that was in progress is released when it
opens. Rumble stops.

| Control | Does |
|---|---|
| D-pad ↑ / ↓ | Row cursor up / down (one soft rumble tick per step) |
| Left stick ↕ | Scroll quickly, one step about every 5 frames (~12/s) |
| D-pad ← or → | Switch between list and sources (`selector`; either direction toggles) |
| A | Load the highlighted track onto deck A |
| B | Load the highlighted track onto deck B |
| Guide | Close the Library and return to DJ mode |

Everything else does nothing in this mode.

### Gamepad notes

- Guide is index 16 and Share is index 17 (`SHARE = [17]`). On a pad that reports its centre
  button as 16, that button opens the Library, and there is no focus switch.
- Settings ▸ MIDI ▸ Gamepad ▸ *Use a gamepad* turns the pad off (`settings.gamepadEnabled`, on by
  default; since 2026-12-08 — before, any connected pad always drove the decks). Turning it off
  releases any button it was holding.
- Since 2026-12-08 every mapped button sends its release too (`pressed: false`), as a MIDI
  note-off would, so CUE from L3 ends its preview on key-up. A button still held when the library
  opens, or when the pad disconnects, is released then. Before, the pad sent presses only, and an
  L3 preview played on until another transport action stopped it.
