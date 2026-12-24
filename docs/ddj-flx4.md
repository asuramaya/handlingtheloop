# DDJ-FLX4 mapping (HTL)

MIDI map for the Pioneer/AlphaTheta DDJ-FLX4 as wired in `src/htl/midi/profiles/ddj-flx4.ts`
(as of 2026-12-07). The profile is the source of truth; this page describes it.

Evidence levels used below:

- **HW** — read off the unit's MIDI monitor. The first pass (2026-06-23) did most of the base map;
  later captures are dated where the profile records them. The community Mixxx map was wrong about
  several numbers (the two "analog" level knobs transmit; the rotary selector is 2's-complement;
  PAD FX1 is `0x10`, not `0x40`), so trust the monitor, not the Mixxx XML.
- **code** — bound in the profile but not captured on this unit (taken from the Mixxx / DDJ-400
  family maps or inferred). Confirm in the MIDI monitor (Settings ▸ Debug ▸ Controller) before relying on it.

The FLX is class-compliant but stays half-asleep until it gets the Pioneer SysEx handshake,
repeated every 200 ms (`FLX4_HANDSHAKE` / `keepAliveMs`). Replay fixtures from the real unit live in
`src/htl/midi/fixtures/` (jog 2026-11-02, Smart CFX lamp-lit 2026-11-06).

## Status bytes

| Section | Note status | CC status |
|---|---|---|
| Deck A | `0x90` | `0xB0` |
| Deck B | `0x91` | `0xB1` |
| Deck A pads (SHIFT: `0x98`, code) | `0x97` | — |
| Deck B pads (SHIFT: `0x9A`, code) | `0x99` | — |
| Mixer / global | — | `0xB6` |
| Browse + LOAD + SMART + headphone CUE | `0x96` | `0xB6` |
| BEAT FX | `0x94` (`0x95` for the 1·2 switch pos 2 and the lamp-lit ON/OFF) | `0xB4` (mirror `0xB5`, ignored) |

Pioneer SHIFT sends its OWN distinct notes for many controls (not a software flag). Bind the
shifted note with `shift: true` so it hits the shifted branch. A binding with a fixed `shift`
(`true` or `false`) keeps it even while the deck's SHIFT is held (`shiftFixed` in the event;
`MidiEngine.dispatchNote`, `useMidiRouting`). A deck-addressed button only ever reads its own deck's
SHIFT, never the keyboard/focus shift.

## Transport / loop (per-deck note)

| Control | Note | Plain | SHIFT | Evidence |
|---|---|---|---|---|
| PLAY | `0x0B` / SHIFT `0x0E` | play/pause (quantized with grid lock) | reset channel | HW |
| CUE | `0x0C` / SHIFT `0x48` | rekordbox CUE (press + release, `cueButton.ts`) | jump to start | HW |
| SYNC | `0x58` / SHIFT `0x60` and `0x5C` | SYNC (master/slave role) | KEY (key-match) | `0x58` HW; which shifted note this unit sends is unsettled, both are bound |
| SHIFT | `0x3F` | per-deck modifier | — | HW |
| LOOP IN | `0x10` / SHIFT `0x4C` | pick up the IN edge for jog/arrows (inside a loop) | put IN at the playhead | HW |
| LOOP OUT | `0x11` / SHIFT `0x4E` | pick up the OUT edge | put OUT at the playhead | HW |
| RELOOP/EXIT | `0x4D` / SHIFT `0x50` | exit, or reloop | clear the loop | HW |
| CUE/LOOP CALL ◀ ▶ | `0x51` / `0x53` | jump back/forward by the deck's jump size (moves the loop while one runs) | see below | HW |
| SHIFT + ◀ / ▶ | `0x3E` / `0x3D` | jump size down / up, on release; both together = grid lock (the keyboard's G / SHIFT+G) | — | HW (2026-11-10) |
| Channel CUE (PFL) | `0x54` | headphone pre-listen toggle, local only (never sent to a session) | — | code |

Key lock is deliberately unmapped (operator, 2026-11-10). The single headphone/master CUE button
(`0x96 0x63`, SHIFT `0x96 0x78`, HW) is unbound and reserved by the operator. In the board itself it puts
the main mix (USB 1-2) on the MST side of the headphones; the MIX and LEVEL knobs work there too, so on
the FLX4's own jack the app leaves both to the board (audio/cueJack.ts).

## Jog

Jog CCs (deck CC status): top turn vinyl ON `0x22` → scratch · top turn vinyl OFF `0x23` → bend ·
outer ring `0x21` → bend · SHIFT + top turn `0x29` → fast search · touch note `0x36`.

The hardware VINYL button picks the CC; the app latches vinyl mode from whichever of `0x22`/`0x23`
arrives and only lets a touch grab the platter in vinyl mode. Measured on the unit (decision
8283a6e8, `src/App/jogSpinFollow.ts`): `0x21` mostly arrives in the 0.4–0.9 s after a hand leaves
the platter, i.e. it is the record still spinning; while that free-spin follow is live it drives the
deck like a scratch. Outside it the ring is a graded bend while playing and an audible search while
paused. In GRID EDIT the jog nudges the grid instead.

## Performance pads — the hardware bank switches the pad mode

Every bank emits its own block of 8 notes on the pad status, and each block is tagged with its bank
(`PAD_BANKS` / `padBanks()`). All blocks fire the generic `hotcue1..8`, but a press from a block of a
different family first switches the deck's pad mode to that bank, so the bank you are physically in
is what the pads do. A base block only names the family, so a live shifted peer (CUE2/FX2/ROLL)
survives a plain pad hit in the same family. (This replaces the 2026-06-23 rule "pads follow HTL's
pad mode, not the hardware bank", which left the pads stuck on CUE after a bank change.)

| Hardware bank | Pad block | HTL mode | Evidence |
|---|---|---|---|
| HOT CUE | `0x00–07` | CUE — hot cues 1–8 | HW |
| PAD FX1 | `0x10–17` | FX — the focused chain's effects | HW |
| BEAT JUMP | `0x20–27` | LOOP — beat loops 1/16 … 8 | HW |
| SAMPLER | `0x30–37` | SMP — this deck's kit pads | HW |
| KEYBOARD (SHIFT+HOT CUE) | `0x40–47` | CUE2 — hot cues 9–16 | code |
| PAD FX2 (SHIFT+PAD FX) | `0x50–57` | FX2 — key / tempo, stems | code |
| BEAT LOOP (SHIFT+BEAT JUMP) | `0x60–67` | ROLL | code |
| KEY SHIFT (SHIFT+SAMPLER) | `0x70–77` | SMP — the same kit pads (GLBL was removed 2026-12-11; `Deck.setPadMode("global")` lands on SMP) | code |

SHIFT + pad arrives on the next status (`0x98` / `0x9A`, same notes) and is bound with shift forced
on (code). The shifted blocks were bound 2026-11-09 after "fx2 pads dont work"; if this unit
actually shares blocks with the base banks, those bindings simply never fire.

What a pad does per mode (the same `HANDLERS` the keyboard's 1–8 use):

- **CUE / CUE2** — set or recall a hot cue; SHIFT clears. On a paused deck a firm hit (velocity ≥ 40)
  on an existing cue plays; a soft tap only jumps. Only the cue banks launch playback.
- **LOOP** — beat loop of that size; press again to exit. **ROLL** — held loop, slips back on release.
- **FX** — the focused chain's effect is on while held; SHIFT + press toggles its latch.
  **FX2** — key lock · tempo range · key range · match gain on 1–4, the four stems on 5–8, each a tap. Pads
  1–4 are lamps: LOCK is lit while the key is locked, the others always.
- **SMP** — deck A plays kit pads 1–8 of the bank on show, deck B 9–16. Empty pad: grab the deck's
  loop into it. Full pad: play. SHIFT + full pad: clear it.
  The sample editor (source, start/end, pitch, gain, fades, reverse, sync, stems, mode, route) is the
  on-screen SMP pad's right-click menu, not on the board.

### Bank buttons (deck note status)

HOT CUE `0x1B`→CUE · PAD FX1 `0x1E`→FX · BEAT JUMP `0x20`→LOOP · SAMPLER `0x22`→SMP (HW).
SHIFTed (HW, notes climb by 2): `0x69`→CUE2 · `0x6B`→FX2 · `0x6D`→ROLL · `0x6F`→SMP (was GLBL).

### Pad and bank lamps

Pad lamps are on/off only (probed live 2026-11-10). One rule in every bank (`MidiEngine.drawPads`):
dark = nothing on the pad · lit = something there (a set cue, a loaded slot, an effect, a playable
move, the loop size that is looping) · blinking = sounding now · a press shows at once (a dark pad
lights while held, a lit one blinks). Lamps go to the live bank's own notes (`padLampBase`, and
`padLampBaseAlt` for the shifted peers as well as the base block, since which one the firmware
shows is unconfirmed). Cue pads stay lit under SHIFT.

Bank-button lamps (`feedback.padModes`, same notes as the inputs) are lit for the live family; in a
shifted peer the button blinks, driving both the base and the shifted lamp (`padModesAlt`). The blink
is dim ↔ bright at `padModeDim 0x20`, a first guess (code).

## Faders / knobs (14-bit; LSB = MSB + `0x20`)

Deck CC: tempo `0x00` · level `0x13` · trim `0x04` · eqHi `0x07` · eqMid `0x0B` · eqLow `0x0F`.
Mixer `0xB6`: CFX/COLOR deck A `0x17`, deck B `0x18` · crossfader `0x1F` · MASTER LEVEL `0x08` (HW,
drives master volume).

TRIM (`0xB0/0xB1 0x04`) and COLOR (`0xB6 0x17/0x18`) are separate knobs on distinct CCs (HW).

- **Tempo slider is absolute** (2026-11-06): position = tempo, centre = 0 %, ends = ±tempo range.
  After SYNC, the screen or the auto-mixer moved the tempo, the first slider move snaps to the
  slider. A SYNC follower ignores its slider. **SHIFT + slider = key**, also absolute: centre groove
  = 0 semitones, ends = ±KEY range; the tempo does not move.
- **Stem mode** (SMART CFX on, deck has stems): HI→drums, MID→bass, LOW→vocals, CFX→other
  (0 % / unity at centre / 150 %). Without stems the knobs stay EQ/filter.

## Left column (mixer `0xB6`, 14-bit, HW)

MIC LEVEL `0x05` → `micLevel` · 🎧 MIX (CUE↔MST) `0x0C` → `cueMix` · 🎧 LEVEL `0x0D` → `cueLevel`.
The Mixxx map claimed mic/phones level were analog; they transmit. `cueMix`/`cueLevel` only matter
with a 2nd (cue) output device set. The on-screen cells follow the knobs.

## Browse section (`0x96` / `0xB6`)

- Rotate `0xB6/0x40` — **2's-complement relative** (`0x01`=+1, `0x7F`=−1), not centred on `0x40` like
  the jog (`twosComplementDelta`), or it leaps ±63 rows per detent. Opens the library if shut.
- PRESS `0x96/0x41` → toggle the cursor between the track list and the source list. HOLD ≥ 500 ms
  (`SELECTOR_HOLD_MS`) → close the library; it reopens on the side you left.
- LOAD A `0x46` / LOAD B `0x47` → load the cursor row. SHIFT + LOAD (`0x58`/`0x59`, code; a plain LOAD
  with SHIFT held does the same) → open the library on the track that deck holds.

The browse cursor row is only drawn while a real controller is connected (the OS "Midi Through"
port does not count).

## SMART buttons (`0x96`)

SMART CFX `0x00` → `eqStemToggle` (EQ/filter ↔ stem volumes). SMART FADER `0x01` →
`smartFaderToggle` (arm/disarm HTL's Smart Fader, [smart-fader.md](./smart-fader.md)).
SHIFT + SMART FADER `0x09` (code) → `xfaderToggle` (crossfader on/off + recentre).

### The Smart CFX lamp and the COLOR→TRIM echo

Lighting the SMART CFX lamp engages Pioneer's hardware Smart CFX, which makes COLOR also send that
deck's TRIM CC (and an unbound `0xB4/0xB5 0x03`). Since 2026-11-06 the lamp IS lit for stem mode,
and `MidiEngine` filters the echo by arrival time (`echoLamp`, `windowMs: 12`). Capture, deck A: 95/95
echoes landed within 6 ms of a COLOR message; 0/794 real TRIM messages had one within 15 ms. Deck B
is assumed to mirror A. The filter is always armed (the board keeps its own Smart CFX state), and
while the hardware Smart CFX is engaged the TRIM CC is ignored outright, because the firmware
recomputes it from COLOR (2026-11-10). The lamp is re-asserted for 900 ms after any SMART CFX press.

The SMART FADER hardware feature is still forced off: the app only ever sends `0x96 0x01 0x00`.

## BEAT FX section (`0x94`)

Targets the FOCUSED deck. The **1·2 switch** moves focus: pos 1 `0x94/0x10` → A, pos 2 `0x95/0x11` → B
(at 1&2 both fire; last wins, true "both" deferred). The rack is fixed-membership (EQ + the pad-FX
chains); FX SELECT drives the same menus the mouse opens (`fxBoardMenu.ts`).

| Control | Note / CC | Plain | SHIFTED (own note, `shift:true`) |
|---|---|---|---|
| FX SELECT | `0x63` / SHIFT `0x64` | open the selected effect's preset menu (or the ＋ picker); with it open, go in / choose | with a menu open: back; else remove the selected effect (second press) |
| BEAT ◀ | `0x4A` / SHIFT `0x66` | select previous effect tab; in a menu, move the highlight | step the focused chain back (`chainPrev`); in a menu, back one window |
| BEAT ▶ | `0x4B` / SHIFT `0x6B` | select next tab (stops on ＋ after the last); in a menu, move | step the focused chain forward (`chainNext`) |
| ON/OFF | `0x47` on `0x94` and `0x95` | bypass/engage the selected effect | SHIFT `0x43` (both channels): RELEASE FX vinyl brake |
| LEVEL/DEPTH | `0xB4/0x02` 14-bit | selected effect wet/dry (`mix`) | — |

ON/OFF is bound on both channels because the firmware sends the press on `0x95` while its lamp is
in the lit state (HW). Shifted notes were HW-captured 2026-06-23; their meanings changed since
(chain step 2026-11-06, release brake per the DDJ-400 convention).

### ON/OFF LED — UNCONFIRMED

The feedback push (every 150 ms, diffed) drives `0x94/0x47` from the focused deck's selected
effect: `0x7F` active, `0x00` bypassed. `0x7F` was seen to **blink** on 2026-06-23, and the FLX may own
this lamp in firmware. **OWED: prober sweep of `94 47 00/01/02/7F` → off/solid/blink.**

## Lamps and meters (as of 2026-12-07)

Per-deck feedback (same notes as the inputs): PLAY, CUE (lit while stopped), SYNC (master deck
only), RELOOP, LOOP IN / OUT, channel CUE (PFL), pads, bank buttons. Channel level meters: CC `0x02`
on `0xB0/0xB1`, 0–127, from each deck's post-fader peak (code — the message rekordbox/Mixxx use).
Settings ▸ Debug ▸ Controller ▸ "Pause app lights" stops all app lamp writes so a hand-poked value stays put.

## Open items

- SMART CFX/FADER `0x00`/`0x01` orientation not confirmed (swap if reversed).
- SHIFT + SYNC: `0x60` vs `0x5C` — both bound until a capture settles it.
- Shifted pad blocks `0x40–0x70`, SHIFT+pad status `0x98/0x9A`, SHIFT+LOAD `0x58/0x59`, SHIFT+SMART
  FADER `0x09`: code only.
- Bank-button lamp acceptance, the `0x20` dim level, which pad block a shifted layer lights.
- True "1·2·**1&2**/both" deck targeting deferred.
