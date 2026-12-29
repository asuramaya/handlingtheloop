# Session state: the board and what's yours

Agreed with the operator on 2026-12-21 (osiris decision fd825510), for review before anything is
built. It came out of the sampler question that day: a replay played the viewer's pads instead of
the set's, and wrote the set's pad changes into the viewer's account (osiris thread cf0c1e1a).

## The rule

In a room you're on the host's board, all of it, pads included. You get your own back the moment
you leave.

- **The board** is everything that makes the room's sound and timeline: decks, markers, chains,
  mixer, song and the pad matrix. In a room it's the host's, and anyone with control edits it,
  as decks work today. It's loaded whole from one snapshot and never merged with yours.
- **Yours** is everything personal that isn't the room's sound: library, presets, theme,
  settings, the beat-grid fixes you've saved per track, and your own uploaded clips. A room never
  replaces or merges it.
- **Instant save and resume (operator, 2026-12-21).** Joining a room or opening a set saves your
  board at once, and leaving or closing brings it back by itself, with nothing to manage. The
  state returns instantly. The audio reloads from this device's copy, unless the parked tracks
  are still in memory (desktop), in which case it's instant too.
- **No saving while visiting.** Nothing you see in a room or a replay is saved into your board or
  your account.

There is one snapshot type and one way to load and restore it, used for joining a room, opening a
set replay, the host's restore point and the boot restore.

## Inventory

"Visit" means joining someone's room or opening a set replay; both work the same way.

| Piece | Lives today | Side | Join / open a set | Leave / close | Host restore point | Replay seek |
|---|---|---|---|---|---|---|
| Deck track, position, play state | session snapshot | board | room's loaded | yours restored | saved | nearest snapshot + actions |
| Tempo, key shift, key-lock, quantize, skip size | session snapshot | board | room's | restored | saved | same |
| Trim, fader, EQ (all bands), filter | session snapshot | board | room's | restored | saved | same |
| FX master chain and stem chains | session snapshot | board | room's | restored | saved | same |
| Cue point, hot cues, hot loops, loop, loop-in | session snapshot | board | room's | restored | saved | same |
| Beat grid of a loaded track | session snapshot (`grid`) | board | room's | restored | saved | same |
| Stem levels and mutes | session snapshot | board | room's | restored | saved | same |
| Pad mode of each deck (CUE/LOOP/SMP/FX) | session snapshot | board | room's | restored | saved | same |
| Crossfader, sync and key roles | session snapshot | board | room's | restored | saved | same |
| Tempo-fader range | settings, also in snapshot | board | room's while visiting | yours restored | saved | same |
| Song arrangement and take loops | session snapshot (`song`, `takes`) | board | room's, **replaced, not merged** | yours restored | saved | same |
| **Pad matrix (8 banks × 16)** | inside the song document; account `/api/kit` | **board** | room's, replaced | yours restored | saved | same |
| Uploaded clips the board's pads use | account `/api/samples` | the pad's owner | fetched by id | dropped from memory | referenced | fetched by id |
| Old region and clip pads | `htl:samplerRegions`, `htl:samplerGlobalMeta`, `pads` in snapshot | board (old format) | room's shown | yours restored | saved | old sets only |
| Auto-DJ queue | host's, streamed | board (host-run) | room's shown | yours back | saved | recorded |
| Which bank you view | `htl:kitBank` | yours (view only) | kept | kept | not included | the set owner's bank on show |
| Waveform zoom | session snapshot | yours (view only) | kept | kept | not included | not used |
| Beat-grid fixes you saved per track | settings (`gridEdits`) | yours | parked, not overwritten; the board's grid applies while visiting | untouched | not included | not used |
| Your own uploaded clips | account `/api/samples` | yours | untouched | untouched | not included | not used |
| FX and chain presets | `htl:chainpresets`, account | yours | kept | kept | not included | not used |
| Library, search, history | local and account | yours | kept | kept | not included | not used |
| Theme, colours, accent | settings (account-private) | yours | kept | kept | not included | not used |
| Lyrics, stem waveforms | streamed display data | display only | room's shown | yours back | not included | not recorded |

## What changes from today

1. **The whole board is replaced on join, pads and song included, and restored on leave.** Today
   the song and the pad matrix are merged with yours (newest change wins), and going home
   doesn't restore them. Merging goes away entirely.
2. **Saving is off during any visit**, replay included. Today saving is off only while visiting a
   room, so a replay saves into your account. Confirmed 2026-12-21: a set's mid-set pad change
   was written into the viewer's account kit.
3. **Replay loads the set's board whole** over your parked board: decks, chains, song and pads.
   Today it runs on top of your live board behind per-field guards. Those guards go:
   `replayOwnsDecks`, the skips of song, pads and takes during replay, and the deep-link boot
   guard.
4. **Your own pads stay on your account untouched while you visit.** The account copy
   (`/api/kit`) is written only from your own board, never from a visited one.
5. **A host restore point**, below.

## Pads in a room

- Everyone in the room plays the host's pads, so a press can stay "pad N", as it is today. Every
  board has the same pads, so the slot means the same sound everywhere.
- A press lights the same pad on every board, the way a press already looks. No extra indicator.
- Routing needs no special case: the host's pads were set up against the host's chains. A route
  into a chain the board no longer has plays through that deck's channel (today's fallback).
- **Full load required (operator, 2026-12-21).** A board plays a pad only once it has fully
  loaded it: track, stems and baked print. A press that arrives earlier is silent on that board,
  never a stand-in like the raw full mix.
- Guests with control edit the host's pads like any other part of the board. Those edits are the
  host's, saved to the host's account, and covered by the host's restore point.
- Each person still gets their own voices, so two people hitting the same pad don't cut each
  other off. Today a pad's voice is its slot.
- **Each person picks their own bank (operator, 2026-12-21)**, as today, so two people can play
  different banks at once.
- **Keep a pad (operator, 2026-12-21).** While visiting a room or watching a set, a pad's menu can
  copy it into your own pads. Copying shows your own pad grid there and then, and you pick the
  slot (switching bank first if you like). Only your set-aside pads change; the room's board
  doesn't. You find the pad there when you get back. This is the only write to your own state
  allowed during a visit.
- **Move a pad (operator, 2026-12-21).** Pick Move in a pad's menu, then tap the slot to put it
  on, switching bank first if needed. An occupied slot swaps the two. It works the same on phone
  and desk, and never fires a pad by accident, because pads play the moment they're touched. It's
  an ordinary board edit, so in a room it's for people with control, and it syncs.

## The host's restore point

- **One automatic point:** "the board before this session", pads included. It's saved the moment
  the host first gives someone control in a session (operator, 2026-12-21). Listeners and a solo
  broadcast never trigger it, because nobody else can change anything. Nothing to manage.
- **It's kept on the host's device** like the board, so it survives a reload, a closed tab and
  the end of the session. It's replaced only when the next point is taken.
- **Restore is on the item, and appears only when that item changed since the point:**

  | Where | Restores |
  |---|---|
  | A pad's menu | that pad |
  | A bank's menu | that bank's 16 pads |
  | A chain's menu | that chain |
  | A deck's FX menu | that deck's whole rack |
  | A deck's cue menu | that deck's cues and loops |
  | The Session panel | the whole board |

- **The whole board includes (operator, 2026-12-25)** the pad take loops, the SYNC and KEY roles, the
  tempo range and a deck's loop. A take loop comes back playing, never recording. The range, the roles and a
  loop on a running deck wait until it is stopped, like the faders and the crossfader. Roles come off
  first and go back last, so they can't overwrite the restored tempo and key.
- **A restore is a new edit, not a rewind.** It syncs to the room and is recorded in the set like
  any other change, so it never loses anything. Changing your mind is just another edit.
- **Host only.** Guests with control can edit but not restore.
- Later, if wanted: restore one person's changes. Pad changes already carry their author; chains
  would need the same.

## Replay

- A set is the recorded board, pads included, plus the recorded actions. Opening one parks your
  board and loads the set's, so every press plays the set's sound, including in sets recorded
  before this change.
- **Seeking** already loads the last recorded snapshot before the target and replays the actions
  from it (`replayLog.seekRebuild`). The host publishes a snapshot on every change burst and on an
  8 s heartbeat, so they're close together. Still to check: a solo broadcast with no guests
  publishes at the same rate.
- **Touching the board during a replay is allowed (operator, 2026-12-21)**: play along with it.
  The next recorded move or a seek may override your change, and closing the replay discards
  everything.
  **What you change is the sound, not the time (2026-12-22, after the operator found that touching the
  board on a phone broke the set):** where a deck is, whether it plays, its loop, its tempo and SYNC
  belong to the set, and go back at its next tick (about a second). Faders, EQ, FX and pads stay yours
  until the set moves them. A deck holding your own track is yours whole.
- **Opening a set while you're in a live room** asks you to leave the room first, or to end your
  session if you're hosting (operator, 2026-12-21). Then the replay runs, and closing it brings
  your own board back.
- **Uploaded clips in a published set:** the server lets the set's viewers fetch the clips the
  set's pads use. Today only the owner or a member of the live room can.

## Tests that come with it

- **Two boards, join and leave:**
  - the guest's whole board, pads included, comes back exactly after leaving;
  - nothing of the room's is in the guest's saved state or account kit.
- **Two boards, pads:**
  - a guest's press of a host pad sounds and lights the same on both boards;
  - two people on one pad don't cut each other off;
  - a stems-not-ready press is silent there.
- **Replay:**
  - a set's pads play the set's sounds, old sets too;
  - the viewer's pads and account kit are unchanged afterwards;
  - a seek lands on the right board.
- **Keep and move:**
  - a pad copied during a visit is in the chosen slot of your own pads after leaving, and the
    room's board is unchanged;
  - Move onto an occupied slot swaps the two, on both boards.
- **Host restore:**
  - a guest changes a pad and a chain, and restoring each from its own menu brings back exactly
    the old one on both boards;
  - an unchanged item shows no restore action.
- **Real-engine runs** of each, per the multiplayer rule.

## Settled with the operator, 2026-12-21

- Tempo-fader range: the host's while visiting.
- Pad bank: each person picks their own.
- Replay: you can touch the board, and it's discarded on close.
- A replay from inside a room: leave the room first, with a confirmation.
- Keep a pad: copy into your own pads, picking the slot there and then.
- Move a pad: Move in the pad's menu, then tap the target; an occupied slot swaps.
- Restore point: taken at the first control grant, and kept on the device until the next one.
- An invited guest who presses Leave session goes home with their own board back, as being
  removed already did. Before, they stayed in the host's room as a spectator with no way home.

## Build status

- **PR A (board-visit):**
  - one save-and-restore path for rooms and replays;
  - the song and pads replaced, never merged;
  - no saving during any visit;
  - replay loads the set's song and take loops;
  - an invited guest's leave goes home.
- **A's follow-up (replay-touch):**
  - the board stays open during a replay. What you touch stays yours until the set moves that same
    control, or you seek. A track you load stays until the set changes that deck. Recording a set to
    a file still locks the board, because a touch would be in the file;
  - a deck's play, pause and position always follow the set;
  - AUTO is switched off when a set opens;
  - a seek rebuilds the set's exact board, EQ, cues, chains and faders included;
  - opening a set from a live room asks to leave it first.
- **PR B (room-pads):**
  - each person's presses are their own voices. The light, a stop, a release and note repeat all name
    the KIT pad, so they are right whichever bank each board shows;
  - a loop pad is one switch for the room: a tap on a lit one stops it, whoever started it. Otherwise
    a guest who left with a loop running would leave it on for good;
  - a pad sounds only from its finished bake, every layer of it. A pad cut from the stems of a track
    no deck holds is finished from that track's saved or shared stems, and nothing is separated for it;
  - Move, and Keep. Keep's grid stays open after a tap: another slot moves the pad there, the same
    slot takes it back, and whatever a slot held returns;
  - keeping someone's uploaded clip copies it into your own library (signed out: onto this device);
  - `?set=<id>` serves a clip to a published set's viewers, only if that set's recording names it;
  - a guest's pad presses are recorded into the host's set, numbered, without the guest's id.
  - `?room=<handle>` serves a clip to people listening to a live public broadcast without having joined
    it, only while the room is public and only if the board on air names the clip (2026-12-25).
- **PR C (restore-point):**
  - the point is taken when the roster first shows a guest with control (the Decks button, the stage, or a
    grant from another of the host's devices), and once per session. A session ends when the host has left
    and no guest is still in it, so a reload or stepping out and back keeps the same point;
  - every menu's Restore is a row of its own, there only while there is something to put back. A cleared
    pad offers it too. The FX button's menu holds nothing else, so it opens only then;
  - a deleted chain has no menu, so it comes back with the deck's FX. AUTO's and the mic's own chains are
    never counted as changes or taken away;
  - the whole board asks first, and what is playing keeps playing: a running deck keeps its track and
    faders, and gets its FX and cues back. The crossfader waits until both decks are stopped;
  - new on the wire: `eject` (a deck emptied), and the order of the chain row, which had never crossed.
  - Not restored with the whole board: take loops, the SYNC/KEY roles, the tempo-fader range, and a loop
    that was running.
