// Wire protocol for the shared DJ session (the "room"). One Durable Object per
// SESSION (server/room.ts) fans these messages out between the session's participants.
// A session is keyed by a host account; the host's own devices join by default, and
// guests on OTHER accounts join via an invite code (the Worker resolves the code to
// the host's session before the upgrade — see worker/index.ts).
//
// Role model (the party primitive). DISCOVERY (signed-in devices seeing each other) is
// NOT a session — you must JOIN to establish sync. Once joined, two INDEPENDENT switches:
//   • controlling — 🎛️ this device may DRIVE the decks. SHARED: any number at once.
//   • listening   — 🔊 this device renders its OWN audio stream (hears the mix).
// They never affect each other. `joined` is explicit (join/leave). On join: listening ON
// (you joined to hear), controlling OFF (opt in to driving). One joined device is the
// invisible ANCHOR (playhead clock + snapshot authority); it's plumbing, not a role.
//
// The DO treats `snapshot` OPAQUELY — it only relays it — so this file stays
// dependency-free. The client casts snapshots back to SessionSnapshot.
// See docs/shared-session.md for the full design.

export type DeckId = "A" | "B";

// The reconstruction-engine version (D5). A listener rebuilds the host's mix locally from the
// recipe stream, so bit-exactness requires BOTH sides run the same engine semantics. BUMP this
// whenever a change alters deterministic reconstruction (DSP math, intent semantics, default
// values a `sync`/`key` leans on). Recordings (Epic G) stamp it so replay can pin or refuse;
// live joins compare it (a mismatch = "refresh to hear the set faithfully"). A stale cached
// bundle is the usual cause of divergence between a host and a listener.
export const ENGINE_VERSION = 1;

// Crowd reactions (F4) + hype (F2). A listener taps one of a FIXED set of emojis; the DO
// AGGREGATES them (never fans out each tap — a 500-person room would storm) into a periodic
// frame of per-emoji counts plus a decaying HYPE level (0..1) the DJ reads as crowd energy.
export const REACTIONS = ["🔥", "🙌", "🎶", "❤️", "😮", "💀"] as const;
export type Reaction = (typeof REACTIONS)[number];
export function isReaction(s: unknown): s is Reaction {
  return typeof s === "string" && (REACTIONS as readonly string[]).includes(s);
}

export interface Peer {
  id: string;
  name: string;
  kind: string; // device type (iPhone / Mac / Linux …) — for the roster icon, independent of name
  host: boolean; // a device on the SESSION-OWNER's account (vs an invited guest)?
  joined: boolean; // in the session (a participant/guest)?
  listening: boolean; // rendering its own audio stream?
  controlling: boolean; // allowed to drive the decks (shared — many at once)?
  anchor: boolean; // the playhead-clock / snapshot authority (invisible plumbing)?
  pending: boolean; // a GUEST who knocked (opened an invite) and is awaiting the host's approval
  decks: string; // which decks this device may DRIVE: "" | "A" | "B" | "AB" ("AB" = full; the host/granted hold both)
  stage: boolean; // STEPPED UP from the broadcast floor (drives one deck, never anchors; reverts to a listener on step-down)
  joinedAt: number; // epoch ms this device became a participant (0 until joined) — for "joined 3m ago"
  color: string; // this device's account accent (hex) — the room's "vibe" is the host's
  handle?: string; // the account's public @handle (absent for anon / no handle), to mark friends
}

// How a public-lobby LISTENER may get onto the decks (E6). The host picks the gate:
//   • request — raise a hand, the host approves (default; the controlled door)
//   • open    — grab any FREE deck instantly, no approval (first-come b2b)
//   • closed  — the crowd can't step up at all (host + private invitees only)
export type StageGate = "request" | "open" | "closed";

// One chat line (F5). `dev` is the sender's device id — non-secret (like every device id) and
// carried so the host can mute/ban straight from a message. Fanned out to everyone present.
export interface ChatMsg {
  id: string;
  dev: string;
  name: string;
  text: string;
}

// A song the crowd asks the DJ to play (F1). Free text — the DJ reads it and pulls the
// track themselves (maps onto the library/queue). Surfaced to PARTICIPANTS only.
export interface SongRequest {
  id: string;
  name: string; // who asked (display label)
  text: string; // the ask, e.g. "Rosé — APT"
  votes: number; // crowd upvotes (F3); the asker auto-votes, so this is ≥1. The list sorts by it.
}

// A broadcast LISTENER raising a hand to step up to the decks (the floor→stage request).
// Surfaced ONLY to participants (the host approves it); the anonymous crowd otherwise
// stays a count, never a roster row — so a request is the one time a listener gets named.
export interface StageReq {
  id: string;
  name: string;
  deck: DeckId;
}

export interface DeckTick {
  pos: number; // playhead position in seconds (the anchor's real clock)
  playing: boolean;
  // The anchor's EFFECTIVE playback rate (tempo · pitch-bend · sync-trim). Followers play +
  // extrapolate at THIS instead of computing their own — the host's bend (jog beat-match) and
  // sync-trim never cross as intents, so a follower's self-computed rate drifts and gets
  // yanked back every few seconds. Self-heals the rate every tick. Absent on older anchors → 1.
  rate?: number;
  // Compact AUTHORITATIVE per-stem mixer state from the anchor, piggybacked on the tick
  // only when it CHANGED or on a ~1 Hz heartbeat — so stem mute/gain self-heals a dropped
  // intent without re-sending it every tick. g = gains, m = mutes, both length-4 in the
  // fixed stem order [drums, bass, vocals, other]. Absent on most ticks.
  stems?: { g: number[]; m: boolean[] };
  // The videoId the anchor has loaded on THIS deck, stamped every tick (cheap — 11 chars). A
  // follower whose deck holds a DIFFERENT track (a `load` lost/failed on a flaky link) uses this
  // to DETECT the divergence and refuse to drive the wrong buffer — the "shared board, wrong song"
  // guard — then self-heals by reloading the anchor's track. null = deck empty; absent = an older
  // anchor that doesn't stamp (→ the follower can't detect and behaves as before). See
  // sessionFollow.decideTickResync.
  vid?: string | null;
  // WHEN `pos` was true, in room-server ms (ClockSync): the anchor's estimate of the server clock at
  // the moment it read the playhead. `pos` is then what the anchor was HEARING (its playhead minus
  // its own output + buffer latency), so a follower can compute where the host is audibly NOW and
  // correct in both directions (sessionFollow.decideTimedFollow). Absent = an older anchor, or one
  // whose clock has not synced yet → the follower uses the untimed rules.
  at?: number;
  // ★ The anchor's ACTIVE loop region on this deck (operator, 2026-11-11: session sync audit). A
  // follower folds the host's position into it (so a wrap is not read as a loop-length error) and
  // adopts it when its own loop differs — the self-heal for a lost loop intent. null = no active
  // loop; ABSENT = an older anchor that does not say (→ no folding, no heal). See sessionFollow
  // decideLoopHeal / foldIntoLoop.
  loop?: { s: number; e: number } | null;
}
export type TickDecks = Record<DeckId, DeckTick>;

// Every intent is an ABSOLUTE setpoint, never a delta or a bare toggle, so the
// shared state converges even when messages are reordered or dropped (last-write-
// wins per target). See the intent→engine table in docs/shared-session.md.
export type ControlParam =
  | "tempo"
  | "trim"
  | "level"
  | "eqLow"
  | "eqMid"
  | "eqHigh"
  | "eqLowFreq"
  | "eqMidFreq"
  | "eqHighFreq"
  | "eqMidQ"
  | "eqLowQ"
  | "eqHighQ"
  | "eqLowShape"
  | "eqMidShape"
  | "eqHighShape"
  | "eqHpFreq"
  | "eqHpQ"
  | "eqLpFreq"
  | "eqLpQ"
  | "eqMix"
  | "eqOut"
  | "filter"
  | "pitch";
export type ToggleParam = "fx" | "keylock" | "quantize" | "eqBypass";
export type StemName = "drums" | "bass" | "vocals" | "other";
// Sampler voice behaviour (mirrors SampleMode in the audio engine; inlined so this wire
// file stays import-free, exactly like StemName above).
export type SampleMode = "oneshot" | "gate" | "loop" | "bounce";

// One channel-strip effect AFTER the EQ (delay/reverb/chorus…) — see src/htl/audio/Fx.ts.
// The EQ is NOT here: it keeps its dedicated ControlParams above. Devices ride the wire
// opaquely as {kind, bypassed, params}; a receiver reconstructs the kinds it knows and
// ignores the rest (forward-compatible). `kind` is a string (not a closed union) on the
// wire so a newer client's effect doesn't break an older one — it just stores the slot.
export interface FxSlot {
  kind: string; // "delay" | "reverb" | "chorus" … (matches FxKind in the audio engine)
  bypassed: boolean;
  params: Record<string, number>;
}

/** ★ A STEM CHAIN, WHOLE. `FxSlot[]` has only ever described the MASTER chain — `fxSnapshot()`
 *  serialises `rack.list`, which is `master.devices` — so every stem chain a DJ built (its name,
 *  the stems it claims, the devices in it AND those devices' params) was outside the snapshot
 *  entirely and did not survive a refresh. Additive and optional: an older snapshot omits it and
 *  restores exactly as it did before. */
export interface FxChainSlot {
  name: string;
  stems: number; // lane bitmask — which stems this chain claims
  devices: FxSlot[]; // in signal order within the chain
}

// A track carried whole inside a queue-mutation intent, so the queue authority (the
// host running the auto-mixer) can enqueue a remote's pick with full metadata
// (thumbnail/bpm/key) and re-broadcast it 1:1 in the automix stream. Structurally a
// superset of TrackMeta's serializable fields — kept inline so this protocol file
// stays import-free (the Worker only pulls ClientMsg/ServerMsg/Peer from here).
export interface QueuedTrack {
  videoId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string | null;
  views: number | null;
  bpm?: number | null;
  key?: string | null;
  isrc?: string | null;
  provider?: string;
  providerId?: string | null;
}

/** A loop region on the wire (absolute seconds). */
export interface WireLoop {
  start: number;
  end: number;
  active: boolean;
  beats?: number;
}
/** A deck's whole loop state on the wire: the region (null = none) and any pending manual in-point. */
export interface WireLoopState {
  loop: WireLoop | null;
  inPoint: number | null;
}

export type Intent =
  | { kind: "crossfade"; value: number }
  | { kind: "tempoRange"; value: number } // global tempo-fader range (±%)
  // `follow` (optional): this tempo/pitch was PRODUCED by a SYNC/KEY lock on the sender, not moved
  // by a hand — a receiver whose same deck is the follower applies it without releasing the lock
  // (syncRoles.isRoleEcho; operator, 2026-11-11: session sync audit). Older peers ignore it.
  | { kind: "control"; deck: DeckId; param: ControlParam; value: number; follow?: boolean }
  | { kind: "toggle"; deck: DeckId; param: ToggleParam; value: boolean }
  | { kind: "stemGain"; deck: DeckId; stem: StemName; value: number }
  | { kind: "stem"; deck: DeckId; stem: StemName; on: boolean }
  | { kind: "sync"; slave: DeckId | null } // beat-sync: which deck follows (null = off); for the button
  | { kind: "key"; slave: DeckId | null } // key-match: which deck is shifted (null = off); for the button
  | { kind: "skip"; deck: DeckId; beats: number } // jog / beat-jump resolution (absolute)
  | { kind: "reqStems"; deck: DeckId; model: string } // a remote asks the audio host to separate stems + stream the view
  // ★ THE HOST'S ANSWER TO reqStems, and it exists because the requester previously had NO answer:
  // its only signal was a FIXED 20 s timeout, while handleStemRequest has six silent early returns
  // (not anchor, no track, no buffer, dsp model, unsupported model, already separating) that are
  // indistinguishable from each other AND from success-in-progress. A real separation is ~15 s on
  // WebGPU and longer on CPU, a long track, or with shift-TTA — so the timeout fired WHILE THE HOST
  // WAS SUCCEEDING and told the user the host could not do it, seconds before the stems arrived.
  // Elapsed time was standing in for the host's state: a proxy, failing toward a confident lie.
  // Under the host-only separation ruling this stops being cosmetic — it becomes the primary stem
  // UX for every device that is not the host.
  // `state` is the fact the requester needed: "separating" means hold and keep waiting (the
  // requester drives its own watchdog off this rather than a constant), "refused" carries WHY.
  // `pct` rides only on "separating", in coarse steps set by the HOST (see useStemViewSync) so the
  // frame count is bounded by construction rather than by how the separator happens to chunk work.
  // "loading" is the cold-host phase BEFORE separation: the model weights downloading. It has its own
  // state rather than a share of "separating" because its duration is set by the host's BANDWIDTH,
  // not its compute, and folding it in would need an invented split of the percentage.
  // "queued" = accepted, but waiting behind other GPU work (another separation, the auto-DJ's preloads,
  // a transition hold). A distinct state rather than "separating" with no pct, because otherwise the
  // requester cannot tell WAITING TO START from STARTED BUT FIRST STEP NOT DONE — two different facts
  // merged into one, which is exactly what stemsAck exists to stop. Queue time is set by OTHER work, so
  // a queued host must HEARTBEAT (it has no progress of its own to gate on); see STEM_ACK_HEARTBEAT_MS.
  | { kind: "stemsAck"; deck: DeckId; model: string; state: "queued" | "loading" | "separating" | "refused"; reason?: string; pct?: number }
  // Absolute loop region (fine-adjust / move). `beats` (the sender's own count, for the size
  // highlight) and `position` (where the move put the sender's head) are optional: older peers omit them.
  | { kind: "loopBounds"; deck: DeckId; start: number; end: number; active: boolean; beats?: number; position?: number }
  // `position` on play/pause = where the SENDER's head was when it started/stopped (a quantized start
  // lands on the beat first). A receiver that is not already playing seeks there before playing, so
  // both devices start from the same place rather than from wherever each one's needle sat.
  | { kind: "transport"; deck: DeckId; action: "play" | "pause" | "seek"; position?: number }
  // continuous scrub → platter physics. `slip` (optional, on "start"): the SENDER's slip setting, so
  // the receiver's release lands where the sender's does instead of by its own toggle (audit 2026-11-11).
  // `vel` (on end): the sender's measured release speed, × realtime, so the receiver releases the same
  // way (a backspin catches, a fling coasts) instead of guessing from network-bunched moves.
  | { kind: "jog"; deck: DeckId; phase: "start" | "move" | "end"; delta?: number; slip?: boolean; vel?: number }
  | { kind: "cue"; deck: DeckId; position: number } // set the cue point
  // ★ A LOOP INTENT CARRIES ITS RESULT (operator, 2026-11-11: session sync audit). `action` is the
  // gesture's name, which older peers still re-run at their own playhead; `state` is what the
  // sender's deck HOLDS after it (region or none, pending in-point), applied verbatim by a newer
  // receiver (no snap, no recompute), and `position` is where the gesture moved the sender's head
  // (reloop, roll, recall, a shrunk loop). A loop roll and a SHIFT clear go out as action "exit" plus
  // their state, because an action an older bundle does not know falls through to a beat loop there.
  | { kind: "loop"; deck: DeckId; action: "in" | "out" | "exit" | "reloop" | "beat"; beats?: number; state?: WireLoopState; position?: number }
  // ★ A HOT-CUE INTENT CARRIES ITS RESULT too: `cue` is the slot's cue time after the press (null =
  // empty, or a saved loop), `loop` the saved loop on it, `position` where the press moved the
  // sender's head (a jump, quantized or not, or a loop recall). Without them a press on an empty slot
  // set a cue at the RECEIVER's playhead, and a jump went to whatever the receiver had stored.
  | { kind: "hotcue"; deck: DeckId; slot: number; action: "press" | "save" | "clear"; cue?: number | null; loop?: WireLoop | null; position?: number }
  // A sampler pad fired in a session. SELF-CONTAINED so a guest reconstructs WITHOUT the
  // host's local pad store: a REGION pad (route A/B) carries its slice — the guest plays it
  // off its OWN decoded copy of that deck's track, so no audio crosses the wire — and `rate`
  // tempo-syncs the voice to the deck. A GLOBAL pad (route master) carries the server
  // `sampleId`; the guest fetches the clip's bytes (same-account today, cross-account once
  // session-scoped audio access lands). Triggers are DISCRETE — never coalesced (D1 digest).
  // Has no top-level `deck`, so canDriveIntent treats it as board-wide (host/granted only).
  | {
      kind: "sample";
      pad: number;
      route: "A" | "master" | "B";
      // trigger/release/stop = fire a voice; assign/clear/mode/gain/stem = pad CONFIG changes
      // (so a watcher/replay sees a region grabbed, a pad cleared, a mode/gain/stem badge change —
      // the audio itself always rides the self-contained trigger above).
      action: "trigger" | "release" | "stop" | "assign" | "clear" | "mode" | "gain" | "stem" | "pitch";
      region?: { start: number; end: number; mode: SampleMode; gain: number; rate?: number; stem?: StemName; stems?: StemName[] };
      sampleId?: string;
      name?: string;
      mode?: SampleMode;
      gain?: number;
      stem?: StemName; // legacy single-stem (read for back-compat)
      stems?: StemName[]; // for action:"stem" — the stem SUBSET a region pad chops (undefined/all = full mix)
      pitch?: number; // semitones — action:"pitch" config, and carried on a global trigger so the repitch syncs
      // A KIT pad (studio/arrangement.ts): its index, 0–127. The kit is song data every board already
      // holds, so the trigger carries only WHICH pad — each board sounds its own copy of the kit.
      kit?: number;
    }
  // Channel-strip effects (post-EQ). `slot` indexes the EFFECT list (0 = first effect
  // after the EQ), NOT the full rack. fxParam/fxBypass are the high-frequency live moves;
  // fxRack carries the whole effect list (add/remove/reorder + late-joiner catch-up).
  //
  // ★ `slot` IS NOT AN ADDRESS ANY MORE, and the same law that caught the fxPad chain id caught
  // this: an index only means something against the list it was computed from. Since stem chains
  // landed, `slot` indexes `chains.flatMap(devices)` — stem chains FIRST, master last — so a DJ
  // with one more chain than their phone sends "slot 5" for a reverb the phone resolves to a
  // different device, or to none at all. `chain` (the chain's NAME, the key that survives a trip —
  // ids are per-deck sequence numbers) plus `fx` (the device kind, unique within a chain) is the
  // real address. Both are OPTIONAL so an older peer's slot-only message still applies the old
  // way, and a newer peer fills in both.
  | { kind: "fxParam"; deck: DeckId; slot: number; param: string; value: number; chain?: string; fx?: string }
  | { kind: "fxBypass"; deck: DeckId; slot: number; value: boolean; chain?: string; fx?: string }
  // `rack` is the MASTER chain, as it always was; `chains` carries the stem chains, which had no
  // wire form at all — so adding a chain, renaming one, changing which stems it claims, or
  // recalling a chain preset broadcast a message that described only the master, and the far side
  // kept whatever it had. Optional for the same back-compat reason.
  | { kind: "fxRack"; deck: DeckId; rack: FxSlot[]; chains?: FxChainSlot[] }
  // BOARD-AGNOSTIC gesture. The protocol deliberately does NOT enumerate specific buttons
  // (pad modes, FX-pad throws, future performance controls) — the board owns the semantics via
  // a registry (src/htl/board/boardActions.ts), so new pads/effects sync + replay by REGISTERING
  // an apply fn, not by editing the protocol or applyIntent. `id` = a board-namespaced action key
  // ("padMode", "fxPad", …); `phase` covers momentary hold gestures (down/up); `arg` is an
  // optional scalar payload (a mode name, a pad slot). Deck-scoped (gated like any per-deck intent).
  | { kind: "board"; deck: DeckId; id: string; phase?: "down" | "up"; arg?: string | number }
  | { kind: "automix"; action: "toggle" | "skip" | "mixnow" | "hold" } // remote drives the auto-DJ
  // Queue is first-class, host-authoritative room state: a remote mutates it by intent,
  // the host (queue authority) applies it to its single canonical queue, and the automix
  // stream re-broadcasts the result so every device converges 1:1. `add`/`addNext` carry
  // the whole track; `remove` keys by videoId (stable); `move` uses indices into the
  // shared upcoming list (which is the host's queue verbatim, so they line up).
  | { kind: "queue"; action: "add" | "addNext"; track: QueuedTrack }
  | { kind: "queue"; action: "remove"; videoId: string }
  // Move is ID-BASED (not from-index): the sender's indices are computed against a stale
  // mirror, and the host's canonical queue shifts under it (radio refill / advance), so a
  // from-index would reorder the WRONG track. `videoId` pins the track; `to` is the target slot.
  | { kind: "queue"; action: "move"; videoId: string; to: number }
  | { kind: "load"; deck: DeckId; videoId: string; name?: string; artist?: string };

export type ClientMsg =
  | { t: "join" } // establish sync — become a participant (host: immediate; unapproved guest: knocks → pending)
  | { t: "leave" } // back to your own solo decks
  | { t: "control"; on: boolean } // 🎛️ my OWN drive switch — INDEPENDENT of audio (guests: host grants it)
  | { t: "listen"; on: boolean } // 🔊 my OWN sound switch — INDEPENDENT of control
  | { t: "grant"; to: string; on: boolean } // HOST grants/revokes another device's control
  | { t: "approve"; to: string } // HOST lets a knocking guest in (the handshake)
  | { t: "deny"; to: string } // HOST turns a knocking guest away (before they're in)
  | { t: "kick"; to: string } // HOST removes a guest who is already in
  // The floor→stage channel (E3–E6). A broadcast LISTENER raises a hand for a deck; the
  // same message with deck:null cancels a pending request OR steps a stage DJ back down.
  | { t: "stage"; deck: DeckId | null }
  | { t: "stage-approve"; to: string; deck: DeckId } // HOST brings a listener up onto a deck
  | { t: "stage-deny"; to: string } // HOST declines a request, or sends a stage DJ back to the floor
  | { t: "stageGate"; mode: StageGate } // HOST sets how the crowd reaches the decks (request/open/closed)
  | { t: "react"; emoji: string } // a listener/participant taps a reaction (F4) — server-aggregated, rate-limited
  | { t: "request"; text: string } // a listener asks the DJ for a song (F1) — rate-limited
  | { t: "request-vote"; id: string } // upvote a song request (F3) — idempotent, one per device per request
  | { t: "request-dismiss"; id: string } // HOST removes one song request
  | { t: "request-clear" } // HOST clears the whole request list
  | { t: "chat"; text: string } // send a chat line (F5) — rate-limited + slow-moded
  | { t: "chat-slow"; seconds: number } // HOST: slow-mode interval (<0 = chat off, 0 = normal, >0 = N-second gate)
  | { t: "chat-followers"; on: boolean } // HOST: followers-only chat (only the host's followers + host/stage may post)
  // HOST: let guests pass the session's invite link on. `code` is the host's own invite code (the
  // same one /api/room/invite hands the host), "" to stop. Arrivals by it still knock.
  | { t: "guest-invite"; code: string }
  // Flip Decks / Sound on ANOTHER device of my own account (operator, 2026-11-11). The room checks
  // the two sockets share an account and asks the target to switch itself (`self-set`), so every
  // rule a device's own switch obeys still applies.
  | { t: "device-set"; to: string; control?: boolean; listen?: boolean; leave?: boolean }
  | { t: "mute"; to: string; on: boolean } // HOST: mute/unmute a device's chat (L1)
  | { t: "ban"; to: string } // HOST: ban a device — evict + block re-entry for the session (L1)
  // `at` = the sender's room-clock ms when it performed the gesture (ClockSync), so a receiver can
  // carry a landed position across the transit time (applyIntent.carried). Optional: older senders.
  // `by` is only ever in a RECORDED set (SetCapture): which of the room's guests pressed it, numbered
  // from 1 in the order they first did. Absent = the host.
  | { t: "intent"; intent: Intent; at?: number; by?: number }
  | { t: "tick"; decks: TickDecks }
  | { t: "ping"; c: number } // clock sync: our send time (ms); the server answers `pong` at once
  | { t: "state"; snapshot: unknown }
  | { t: "automix"; state: unknown } // host streams the auto-DJ queue + status → guests (opaque)
  | { t: "stemview"; deck: DeckId; view: unknown } // per-deck stem waveform envelopes (opaque; for remote display)
  | { t: "lyrics"; deck: DeckId; videoId: string; lines: unknown; source: string } // host streams word-timed lyrics → guests
  | { t: "color"; color: string } // update this device's account accent (re-broadcast in presence)
  | { t: "settings"; settings: unknown; updatedAt: number } // ACCOUNT-PRIVATE: my colour/theme settings → my OTHER signed-in devices (host-only relay)
  | { t: "public"; on: boolean } // HOST opens/closes the room to anonymous read-only listeners (broadcast plane)
  | { t: "request-state" };

export type ServerMsg =
  // `listeners` = count of anonymous read-only (public) listeners, who are NOT in
  // `peers` (the roster stays the writers/guests; the crowd is just a number). `public`
  // = whether the room is open to anon listeners (the host's broadcast toggle).
  // `engineVersion` = the room's authoritative reconstruction-engine version (the anchor's;
  // D5). A client compares it to its local ENGINE_VERSION to detect a mix it can't faithfully
  // rebuild (stale bundle on either side).
  | { t: "welcome"; guestInvite?: string; you: string; anchorId: string | null; peers: Peer[]; listeners?: number; public?: boolean; pub?: boolean; stage?: StageReq[]; stageGate?: StageGate; requests?: SongRequest[]; chatSlow?: number; chatFollowers?: boolean; muted?: string[]; engineVersion?: number; hostColor?: string }
  // The live song-request list (F1), sent to PARTICIPANTS (the DJ acts on them).
  | { t: "requests"; list: SongRequest[] }
  // `stage` = the pending floor→stage hand-raises (listeners asking to play), sent to
  // PARTICIPANTS only (the host acts on them); the anonymous crowd gets the lite payload.
  // `stageGate`/`chatSlow` ride BOTH payloads — a listener needs them to step up / chat.
  | { t: "presence"; guestInvite?: string; peers: Peer[]; listeners?: number; public?: boolean; stage?: StageReq[]; stageGate?: StageGate; chatSlow?: number; chatFollowers?: boolean; muted?: string[]; engineVersion?: number; hostColor?: string }
  // Direct, per-socket feedback to a hand-raising LISTENER on the fate of its request — the
  // crowd's lite presence carries no stage data, so a decline is signalled here explicitly.
  | { t: "stage-self"; status: "declined" }
  // ★ "YOU HOLD THE BOARD NOW — SAY WHAT IS ON IT." Sent to a device at the moment it TAKES the
  // anchor slot. `state` is accepted only from the anchor, so a publish made a moment before that
  // slot arrived is discarded in silence and NOTHING ever asks for it again: the room then serves
  // every later joiner whatever the previous session left. Measured: a host's first ~4 s is a window
  // where a tuning-in listener adopts an empty board (thread d4a56d30). The ask costs nothing in the
  // publish sequence itself — the client answers with the snapshot it already holds.
  | { t: "republish" }
  // "Switch yourself": another device of this account asked (device-set). Applied like a local press.
  | { t: "self-set"; control?: boolean; listen?: boolean; leave?: boolean }
  // Chat (F5): a live line to everyone, the recent backlog on join, and a private "you were
  // muted/unmuted" signal to the affected device.
  | { t: "chat"; msg: ChatMsg }
  | { t: "chat-history"; list: ChatMsg[] }
  | { t: "muted"; on: boolean }
  // Aggregated reactions (F4) + hype level (F2), flushed to EVERYONE on a ~1 Hz timer:
  // `counts` = per-emoji taps in the window (drives the floating burst), `hype` = the
  // decaying crowd-energy level 0..1 (drives the meter).
  | { t: "reactions"; counts: Record<string, number>; hype: number }
  | { t: "role"; anchorId: string | null } // the anchor (clock) moved
  | { t: "intent"; from: string; seq: number; intent: Intent; at?: number }
  | { t: "tick"; decks: TickDecks }
  | { t: "pong"; c: number; s: number } // clock sync: the ping's send time echoed + the server clock (ms)
  | { t: "state"; snapshot: unknown }
  | { t: "automix"; state: unknown } // host's auto-DJ queue + status, relayed to remotes
  | { t: "stemview"; deck: DeckId; view: unknown } // host's per-deck stem envelopes, relayed to remotes
  | { t: "lyrics"; deck: DeckId; videoId: string; lines: unknown; source: string } // host's word-timed lyrics, relayed to remotes
  | { t: "settings"; settings: unknown; updatedAt: number } // a same-account device's colour/theme settings, relayed to the owner's OTHER devices
  | { t: "kicked"; reason?: string } // you were denied entry or removed — drop sync + show why
  // ★ The server has PROCESSED this socket's join (operator, 2026-11-11: session sync audit). A
  // reconnected socket starts un-joined and the room drops intents from it until the join lands,
  // so the client holds its outbound intents until this arrives. Older clients ignore it.
  | { t: "joined" }
  // ★ An intent this socket sent was REFUSED (not in the session, no deck permission, host-only),
  // to that socket only. It used to be dropped in silence. Older clients ignore it.
  | { t: "refused"; kind: string; reason: string }
  | { t: "error"; message: string };

// May a device holding `decks` (its drive permission, "" | "A" | "B" | "AB") drive this
// intent? A deck-scoped intent needs that deck; a deck-LESS move (crossfader, tempo range,
// sync/key, automix, queue — they touch the whole board) needs FULL control. This is the
// per-deck gate that lets a stepped-up listener push exactly one deck and nothing else,
// while the host/granted ("AB") drive everything exactly as before. Pure so it's testable.
export function canDriveIntent(decks: string, intent: Intent): boolean {
  if (!decks) return false;
  const deck = (intent as { deck?: unknown }).deck;
  if (deck === "A" || deck === "B") return decks.includes(deck);
  return decks.includes("A") && decks.includes("B"); // deck-less → must hold both
}

/** How long a stem requester tolerates silence from the host before reporting it gone quiet. */
export const STEM_ACK_STALL_MS = 60_000;
/** How often a host with no progress of its own (queued) must say it is still there. Derived from the
 *  stall limit rather than chosen beside it: the heartbeat and the watchdog are one invariant with two
 *  owners (host sends, requester waits), so they live together and cannot drift apart. */
export const STEM_ACK_HEARTBEAT_MS = Math.floor(STEM_ACK_STALL_MS / 4);

/** The stemsAck states, derived from the intent itself so receivers cannot hold a stale copy of the
 *  union. (A hand-copied union in two receivers broke the build the moment "queued" was added.) */
export type StemAckState = Extract<Intent, { kind: "stemsAck" }>["state"];
