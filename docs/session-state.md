# Session state: the board and what's yours

Draft for the operator to check before anything is built (2026-12-21). It came out of the
sampler question on 2026-12-21 and the rulings recorded in osiris (adda9e37: everyone plays their
own pads; cf0c1e1a: the kit bugs this fixes).

## The rule

You bring your pads; you borrow the board.

- **The board** is everything that makes the room's sound and timeline. In a room you're on the
  room's board, the host's, and anyone with control edits it, as decks work today. It's loaded
  whole from one snapshot and never merged with your own.
- **Yours** is everything personal: your pads, clips, presets, library and settings. A room never
  replaces or merges it. Others only ever see references to it.

- **Instant save and resume (operator, 2026-12-21).** Joining a room or opening a set saves your
  board at once, and leaving or closing brings it back by itself, with nothing to manage. The
  state returns instantly. The audio reloads from this device's copy, unless the parked tracks
  are still in memory (desktop), in which case it's instant too.

There is one snapshot type and one way to load and restore it, used for joining a room, opening a
set replay, a host checkpoint and the boot restore.

## Inventory

"Visit" means joining someone's room or opening a set replay; both work the same way.

| Piece | Lives today | Side | Join / open a set | Leave / close | Host checkpoint | Replay seek |
|---|---|---|---|---|---|---|
| Deck track, position, play state | session snapshot | board | room's loaded | yours restored | saved | nearest snapshot + actions |
| Tempo, key shift, key-lock, quantize, skip size | session snapshot | board | room's | restored | saved | same |
| Trim, fader, EQ (all bands), filter | session snapshot | board | room's | restored | saved | same |
| FX master chain and stem chains | session snapshot | board | room's | restored | saved | same |
| Cue point, hot cues, hot loops, loop, loop-in | session snapshot | board | room's | restored | saved | same |
| Beat grid of a loaded track | session snapshot (`grid`) | board | room's | restored | saved | same |
| Beat-grid fixes you saved per track | settings (`gridEdits`) | yours | parked, not overwritten; the board's grid applies while visiting | untouched | not included | not used |
| Stem levels and mutes | session snapshot | board | room's | restored | saved | same |
| Pad mode of each deck (CUE/LOOP/SMP/FX) | session snapshot | board | room's | restored | saved | same |
| Crossfader, sync and key roles | session snapshot | board | room's | restored | saved | same |
| Tempo-fader range | settings, also in snapshot | board | room's while visiting | yours restored | saved | same |
| Waveform zoom | session snapshot | yours (view only) | kept | kept | not included | not used |
| Song arrangement and take loops | session snapshot (`song`, `takes`) | board | room's, **replaced, not merged** | yours restored | saved | same |
| Pad matrix (8 banks × 16) | inside the song document; account `/api/kit` | **yours** | never touched; your pad list goes to the room for preloading | untouched | not included | not used |
| Which bank you view | `htl:kitBank` | yours | kept | kept | not included | the set owner's bank on show |
| Uploaded clips | account `/api/samples` | yours | never touched | untouched | not included | fetched by id |
| Old region and clip pads | `htl:samplerRegions`, `htl:samplerGlobalMeta`, `pads` in snapshot | yours | stop being mirrored | untouched | not included | old sets only |
| FX and chain presets | `htl:chainpresets`, account | yours | kept | kept | not included | not used |
| Library, search, history | local and account | yours | kept | kept | not included | not used |
| Theme, colours, accent | settings (account-private) | yours | kept | kept | not included | not used |
| Auto-DJ queue | host's, streamed | board (host-run) | room's shown | yours back | saved | recorded |
| Lyrics, stem waveforms | streamed display data | display only | room's shown | yours back | not included | not recorded |

## What changes from today

1. **Song and takes are replaced on join, not merged.** Today a follower merges the room's song
   into its own (newest change wins), and going home doesn't restore it. After this, the song
   is parked with the rest of the board and restored on leave.
2. **The pad matrix moves out of the song document** into its own account-owned store, using the
   same op format `/api/kit` already stores, so the account copy carries over unchanged. This
   closes osiris thread c6ad5089: the song document becomes board state only.
3. **Saving is off during any visit**, replay included. Today saving is off only while visiting a
   room, so a replay saves into your account. Confirmed 2026-12-21: a set's mid-set pad change
   was written into the viewer's account kit.
4. **Replay loads the set's board whole** (song and chains included) over your parked board,
   instead of running on top of your live board behind per-field guards. Those guards go:
   `replayOwnsDecks`, the skips of song, pads and takes during replay, and the deep-link boot
   guard.
5. **Host checkpoints.** The host's board stays the room's board and the session's work is kept.
   It's saved as a checkpoint when a session starts and each time the host grants someone
   control. The host can restore "the board before this session" (or before a grant) in one
   labelled action, with a confirmation since it replaces the board. A checkpoint uses the
   same snapshot format as everything else. Keep the last few per session; the number is still
   to decide.

## Pads in a room

- **A press carries its sound reference, not a slot number:** the pad's slice (track id, start,
  end, stems), its layers, mode, pitch, gain, route and printed effects, or a clip id. No audio
  crosses the room connection. Every board fetches the track or clip itself, as decks do. Older
  boards still get the slot number as well, for the changeover.
- **Pad list on join:** each person with control sends their pad references once, a few KB. Other
  boards use it only to fetch tracks and stems and to bake printed effects ahead of time. It's
  never stored and never merged into anyone's pads.
- **Voices belong to the presser.** A retrigger, gate release or loop stop only affects that
  person's sounds, so two people's slot 5 never cut each other off.
- **Routing is the host's setup (operator, 2026-12-21).** The host's board loads at join, chains
  included, and every press resolves against it. A route into a chain by name ("A:VOX") uses the
  room's chain of that name. If the room has none, the pad plays through that deck's channel:
  the host's EQ, master chain and fader. Nothing of a guest's own chains is brought along. To
  carry your exact sound into any room, print the effects into the pad.
- **Full load required (operator, 2026-12-21).** A board plays a pad only once it has fully
  loaded it: track, stems and baked print. A press that arrives earlier is silent on that board,
  never a stand-in like the raw full mix. Preloading from the join-time pad list keeps this rare.
- **Display:**
  - Your pad grid shows and lights only your pads.
  - A remote press shows briefly in the deck's existing status line as "Sam · Vox chop".
  - Copying someone's pad happens in the Session panel, under their row. The copy goes to your
    first empty slot in the bank on show, or onto a slot you pick (replacing it, with undo).

## Replay

- A set is the recorded board plus the recorded actions. Presses now carry their sound, so a set
  with four people playing replays exactly as heard, and needs nobody's pad matrix.
- The replay grid shows the set owner's pads and lights their presses. Other people's presses
  show in the status line.
- **Seeking** already loads the last recorded snapshot before the target and replays the actions
  from it (`replayLog.seekRebuild`). The host publishes a snapshot on every change burst and on an
  8 s heartbeat, so they're close together. Still to check: a solo broadcast with no guests
  publishes at the same rate.
- **Old sets** carry slot-number presses and the owner's pads inside the recorded song. For those
  sets only, replay reads the stored pads to resolve a press, and never saves them anywhere.
- **Uploaded clips in a published set:** the server lets the set's viewers fetch the clips the set
  references. Today only the owner or a member of the live room can.

## Tests that come with it

- **Two boards, join and leave:**
  - the guest's own board (song, chains, markers, pads) comes back byte-for-byte after leaving;
  - nothing of the room's is in the guest's saved state or account kit.
- **Two boards, presses:**
  - a guest's pad sounds the same on the host's board;
  - two people's slot 5 play together without cutting each other off;
  - a missing chain falls back;
  - a stems-not-ready press is silent there.
- **Replay:**
  - the set's pads play the set's sounds;
  - the viewer's pads and account kit are unchanged afterwards;
  - a seek lands on the right board;
  - an old set still resolves its presses.
- **Host checkpoint:** a guest changes chains and markers; restoring gives back the board from
  the session's start exactly.
- **Real-engine runs** of each, per the multiplayer rule.

## Open for the operator

Settled 2026-12-21: routing is the host's setup with the deck-channel fallback; full load is
required; leaving or closing saves and resumes instantly.

1. The host's restore point: one automatic "board before this session", saved at session start
   and replaced at the next one, or none at all?
2. Anything in the inventory on the wrong side?
