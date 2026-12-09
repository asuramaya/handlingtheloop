# The room server — DjRoom and RelayRoom

The client half of shared sessions is [shared-session.md](./shared-session.md); the
sync planes are compared in [sync.md](./sync.md). **This is the server** — two
Durable Object classes in `server/room.ts` (2.1k lines as of 2026-12-07) and
`server/relayRoom.ts`.

## Why a Durable Object at all

One DO per session, addressed by `idFromName("home:" + hostAccountId)` — the Worker
resolves the host from the session cookie, an invite code, or an `@handle` before
forwarding (`handleRoom` in `worker/index.ts`). Everything follows
from one property: **a DO is single-threaded, so intents are totally ordered.**
There is no distributed consensus to get wrong; the room simply *is* the order in
which things arrived. It also **never sees audio or credentials** — only control
intents, track ids and opaque snapshots.

It uses the **WebSocket Hibernation API**, so an idle room costs nothing: sockets
survive eviction and the DO wakes on the next frame. That is why per-socket state
lives in a serialized `Attachment` rather than in instance fields — an evicted DO
loses its heap, not its attachments.

## The split, and why

| File | Holds |
|---|---|
| `roomState.ts` | the **pure** model — `Attachment`, roles, the pub allowlist, the welcome/presence payload shapes. Testable with no DO |
| `roomCrowd.ts` | Reactions, Requests, Chat — crowd features, separable |
| `room.ts` | the stateful plumbing: socket lifecycle, membership transitions, the anchor, fan-out, persistence |
| `relayRoom.ts` | `RelayRoom` — the crowd-shard tier |

If you are adding a rule about *who may do what*, it belongs in `roomState.ts`
where it can be tested. `room.ts` should stay plumbing.

## Two switches, not roles

Each device independently sets **controlling** (🎛️ may drive — shared, many at
once) and **listening** (🔊 renders its own audio). `joined = controlling ||
listening`; both off is solo. One joined device is the **anchor** — the playhead
clock and snapshot authority. The anchor is invisible plumbing, *not* a role
anyone picks, and `canDriveIntent` (in the shared protocol module, so client and
server agree by construction) decides what a given peer may send.

## What the crowd receives

Writers get every intent at once. The anonymous crowd gets a curated stream: `jog`,
`reqStems` and `stemsAck` are dropped (`LISTENER_DROP_KINDS`); `control`, `crossfade`,
`stemGain` and `fxParam` sweeps are coalesced to ~20 Hz, last value per control
(`COALESCE_KINDS`, `DIGEST_FLUSH_MS` = 50); discrete intents pass straight through.
Lyrics are coalesced at 400 ms. The crowd gets a lite `presence` with no roster.

## Liveness

- **Silent anchor:** the anchor ticks 4/s; silent for `ANCHOR_SILENT_MS` (4 s) while
  others are connected, it is treated as closed.
- **Host handover grace:** a host anchor's slot is held `HOST_HANDOVER_GRACE_MS` (4 s)
  across a blip or a same-device socket replacement; a guest anchor hands over at once.
- **Abandoned broadcast:** `ANCHOR_GRACE_MS` (8 s), then `endBroadcast("The host left.")`.
- **Replaced socket:** a second socket with the same device id closes the first with 4004.

## Scaling: the relay tier

**Dormant by default (as of 2026-12-07):** sharding happens only when `RELAY_SHARDS` > 0
and the `RELAY` binding exists; `wrangler.jsonc` binds `RELAY` but sets no
`RELAY_SHARDS`, so every listener lands on the `DjRoom` itself, capped at
`MAX_LISTENERS` = 500 (an over-cap listener gets `kicked` + close 4003).

A single DO tops out around **~500 sockets** for fan-out. Past that, the master
pushes crowd frames to `RelayRoom` shards (`RELAY_SHARDS`), each of which fans out
to its own slice — validated at N=1000. A late joiner on a shard needs to rebuild
"now", so each shard caches the last frame per kind (`cacheKindOf`: welcome /
state / automix / stemview / lyrics / live). `cacheKindOf` reads a **total**
`Record<ServerMsg["t"], CacheKind>` since 2026-09-01 (`9c45175`), so a new `ServerMsg`
type does not compile until it is given a cache kind; a genuinely ephemeral one says
`"live"` explicitly. The old silent `default: "live"` is gone.

## The write quota, which caused a real outage

Cloudflare's free tier caps **daily DO writes**, and a naive "persist on every
change" blew it — sessions appeared to hang. The fixes are load-bearing:

- persists are throttled (`PERSIST_MIN_MS` = 10 s) **per key** — stem views and lyrics
  are keyed per deck, so deck B's write no longer collides with deck A's — with the
  in-memory copy live between writes and, since 2026-11-11, a trailing write so the
  last value in a window lands (`throttledPersist`);
- a record too big to persist (snapshot, stem view, lyrics) is logged with its
  measured size rather than dropped in silence;
- stem envelopes are large and best-effort — the relay does not trust the client's
  self-throttle;
- the client poll that backs the socket was widened 5 s → 30 s.

**Treat every `storage.put` in this file as a budgeted resource.** If you add one
to a per-frame path, throttle it.

## Presence offline — the alarm

(Still the DO's only alarm as of 2026-12-07; the public directory has no server-side
keepalive — see shared-session.md § Directory "live now".)

The DO's one storage alarm. When an account's last socket drops,
`schedulePresenceOffline` queues it and arms an alarm `PRESENCE_GRACE_MS` out
(coalescing: it only arms if none is pending). On fire, the alarm re-checks for a
live socket — so a quick reconnect cancels the offline — and bridges the rest to
the Worker, which owns D1. The Worker's write is **LWW-guarded on the close
timestamp**, so an account that reconnected on a *different* DO cannot be stomped
offline.

> **Found while documenting, and fixed (2026-09-01):** `alarm()` used to delete
> `presenceOff` *before* the `if (!notifySecret || !origin) return` guard, so a
> config change between scheduling and firing would have dropped the queue
> silently. It was unreachable — `schedulePresenceOffline` bails on the same
> condition before ever writing the key — but the only thing keeping it safe was a
> check in a different method. The guard runs first now. **Delete after you know
> you can act.**

## Internal endpoints on the DO

Reached only through a Worker stub (the public `/api/room` forward keeps its own
path): `/internal/count` (the authoritative listener count the directory announce
reads — never the host client's figure) and `/internal/ismember?acct=` (lets the
Worker authorise a guest fetching the host's sample clip).

## Where to read

`fetch` (internal endpoints, then the upgrade) → `webSocketMessage` (the message
switch, the bulk of the file) → `webSocketClose` → `alarm`. The message switch is where a new intent kind
lands; add it to `protocol.ts` first so `canDriveIntent` covers it.
