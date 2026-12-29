# Control surfaces — MIDI, gamepad, keyboard

Four ways to drive the same deck. The design rule is that **they converge early**:
every surface decodes to a normalized event and enters the *same* action handlers
the on-screen buttons call. There is no second implementation of "play" anywhere.

```
MIDI ─────┐
gamepad ──┴──▶ onMidiEvent ──▶ handlersRef (App's HANDLERS) ──▶ deck
keyboard ────▶ App keydown ──▶ HANDLERS ───────────────────────▶ deck
touch/mouse ──▶ the UI ───────────────────────────────────────▶ deck
```

The dispatcher lives in `src/App/useMidiRouting.ts`; buttons and pads route through
`handlersRef`, the same `HANDLERS` table App's keydown handler uses (the 8 pads are
`hotcue1..8` on both). A feature that is reachable from a key is reachable from hardware
for free; one that is wired only in a component is not, and that asymmetry is the usual
cause of "the controller can't do X".

Two shared rules sit on that path (as of 2026-12-07):

- **Access.** Every deck reached from a surface goes through `decks.drive(id)` (`src/App/deckAccess.ts`,
  `drivePermission.ts`), so a session passenger or a stage DJ on the other deck gets `null` and the
  event drops. Board-wide moves (crossfader, SMART FADER) need full control.
- **The screen shows the hands.** A controller or key press holds the on-screen twin down
  (`data-hw="<deck>:<action>"`, `src/components/hwPress.ts`) and sends the press to the room, so a
  guest sees the host's CUE hit too. Knobs need nothing: they draw from their value.

## The MIDI layer

`src/htl/midi/`. The FLX4 profile has its own page ([ddj-flx4.md](./ddj-flx4.md), the
authoritative map).

| File | Owns |
|---|---|
| `MidiEngine.ts` | pure I/O: MIDIAccess, port enumeration, hot-plug, the per-device keep-alive handshake, MIDI-Learn capture, golden-capture recording; LED feedback incl. pad lamps (`drawPads`), channel level meters, the echo-lamp filter (FLX4 Smart CFX), the browse-press hold (`selectorHold`), the Debug "Pause app lights" switch |
| `decode.ts` | raw bytes → values: 7-bit notes, **14-bit CC pairs**, relative encoders (`centeredDelta`, `twosComplementDelta`, `wrappingStep`) |
| `types.ts` | `MidiBinding`, `DeviceProfile` (bindings, feedback, meter, echoLamp, initSysex), `MidiEvent` |
| `maps.ts` | saved, shareable named maps |
| `controls.ts` | the addressable control vocabulary (what a binding can point at) |
| `profiles/` | per-device maps (`ddj-flx4.ts`, `donner-starrypad.ts`); `matchProfile` picks one on connect by port-name substring; unmatched ports fall back to MIDI-Learn |
| `useMidi.ts` | the React hook App mounts |
| `fixtures/` | real-unit captures replayed in CI (FLX4 jog, Smart CFX lamp-lit) |

Every decoded control becomes a normalized `MidiEvent`. **The engine never touches
a deck** — it hands events out and the routing layer decides.

Two board shapes are supported. **Per-deck** (FLX4): every control is bound twice with
`deck: "A" | "B"`, and SHIFT is per deck. **Focus-model** (Starrypad, gamepad): one control
set, `deck` omitted, drives the focused deck; a `focus` control or the Tab key moves focus,
and a deckless shift (Starrypad RECORD) is a latch that follows focus. The Starrypad profile
binds the A/B focus buttons, 16 pads (1–8 mode-routed, 9–12 pad mode, 13–14 loop in/out, 15–16
jump), level/trim/stem knobs, relative tempo/pitch, HP/LP filter, two step encoders and PLAY; only
the focus bytes are marked verified in the profile.

Absolute knobs on a focus-model board use soft takeover (`src/App/pickup.ts`): no move until
the knob reaches the current value. The FLX4 tempo slider is the exception: absolute, it
snaps (see the FLX4 page).

Availability is narrower than people expect: **Web MIDI is Chromium desktop**.
Everything degrades to the keyboard and the UI. With a tested controller connected,
Settings ▸ MIDI folds the learn grid behind one button; the MIDI monitor is in Settings ▸ Debug ▸ Controller.

### The hardware trap worth knowing before you touch the FLX4

The "smart" lamps (SMART CFX / SMART FADER) **engage latching hardware features** when lit.
SMART CFX lit makes COLOR also send TRIM; SMART FADER changes crossfader behaviour. As of
2026-11-06 the SMART CFX lamp is lit on purpose for stem mode and the echo is filtered by
timing in `MidiEngine` (profile `echoLamp`); SMART FADER is still forced off (`0x00`, never
`0x7F`). The full map and its traps are in [ddj-flx4.md](./ddj-flx4.md).

## Gamepad

`src/htl/gamepad/` (`GamepadEngine.ts`, `useGamepad.ts`). An Xbox / standard-mapping pad becomes a
focus-model DJ surface by emitting the *same* `MidiEvent` stream into `onMidiEvent`, which is why it
inherits deck focus, the access gate, session sync and scratch without reimplementing any of them.
Share flips focus; Guide opens the library and switches the pad into **crate-dig mode** (D-pad / left
stick move the cursor, ←/→ list ↔ sources, A / B load to deck A / B) until the library closes. It adds
one thing of its own: predictive beat-rumble, fired ~100–150 ms ahead because Bluetooth haptics land
late. The full button map is the header comment in `GamepadEngine.ts`.

## Keyboard

One programmable map (`src/htl/state/keybinds.ts`): each action drives the **focused** deck, `Tab`
switches focus, and each action has a primary and a secondary key stored as `KeyboardEvent.code`.
Shift (held, or the on-screen latch) selects each action's shifted variant, the same modifier the UI
shows. `Esc` closes panels / opens Settings (`src/App/escapeKey.ts`); while the library is open, its
keys browse it (`libraryKeys.ts`); typing in a text field never reaches the board. Remappable in
Settings ▸ Controls.

## Profiles

Each Settings tab with something to save has one list of **named, shareable profiles**, and a profile holds
exactly what its tab shows (operator, 2026-12-29; `src/htl/state/settingsProfiles.ts`): Interface = looks
(`colorProfiles`), Turntable = feel (`feelProfiles`), Controls = keys (`keyProfiles`), MIDI = maps
(`midiMaps`). Audio has none: what is there belongs to one machine. Its old "setups" move to `feelProfiles`
in `migrateSettings`. The header control marks settings changed since the profile was saved, with Save and
Revert; loading or reverting first puts the changed settings aside on this device (`htl:unsaved:<list>`).
They all ride account sync ([sync.md](./sync.md)) — the same
LWW blob contract as the preset banks, and the same 256 KB per-user cap (the server answers 413). A
profile that embeds a full MIDI map is the one part of that blob with no fixed ceiling, so it is the
growth vector to watch.
