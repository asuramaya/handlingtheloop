# People — accounts, the follow graph, friend jams, Activity

How the social layer works as of 2026-12-07, from the code. The plan, epic letters and history
are in [social-layer.md](./social-layer.md) (its ★ CURRENT STATE block is the shipped/open
checklist; this page does not repeat it). The room itself (control bus, knock/approve, stage,
crowd) is in [shared-session.md](./shared-session.md) and [rooms-server.md](./rooms-server.md);
sign-in and connections are in [accounts.md](./accounts.md).

| Layer | Where |
|---|---|
| Routes (`/api/u/*`, `/api/follow*`, `/api/users/*`, `/api/me/*`, `/api/invite`, `/api/report`, `/api/rooms/*`) | `server/accounts.ts` |
| Room upgrade (`room=` / `jam=` / `join=`), `/internal/notify`, `/internal/presence` | `worker/index.ts` |
| Graph, search, suggestions, person cards | `server/db/social.ts` |
| Handles, profile fields, tombstones | `server/db/identity.ts`, `server/security.ts` |
| Bell feed + read cursor | `server/db/notifications.ts` |
| Presence + invite grants | `server/db/presence.ts` |
| Live directory | `server/db/rooms.ts` (`liveRooms`) |
| Account deletion cascade | `server/db/account.ts` (`purgeAccount`) |
| Client API | `src/htl/account/index.ts` |
| Pure client rules | `src/htl/account/discoverRank.ts`, `activityGroups.ts`, `peopleView.ts`, `peopleCache.ts` |
| UI | `src/components/PeopleScreen.tsx` (the dock), `DiscoverScreen.tsx`, `PublicProfileScreen.tsx`, `ProfileScreen.tsx` (`AccountSettings`), `src/components/social/` |

Tables: `follows`, `blocks` (0013), `notifications`, `notif_seen` (0019), `presence`,
`session_invites` (0020), `follow_requests` + `users.private` / `hide_presence` / `status` +
`reports.target_user` (0021), `reserved_handles` (0022). Every one is also created at runtime
(`ensureGraphTables`, `ensureIdentityColumns`, `ensurePresenceTables`, notifications' `ensure`),
so a local DB that predates a migration still works.

## Handles

| Rule | Value | Where |
|---|---|---|
| Charset / length | `[A-Za-z0-9_]`, 3–20 | `validateHandle`, `HANDLE_MIN/MAX` |
| Uniqueness key | NFKC + lowercase fold (`handle_folded`, unique index); display case is kept | `foldHandle` |
| Blocked names | `RESERVED_HANDLES` (route names, impersonation targets, a profanity seed) + `handleHasSlur` (substring for unambiguous slurs, token match for the rest) | `server/security.ts` |
| Rename cooldown | 7 days between renames; the first claim is free | `HANDLE_RENAME_COOLDOWN_MS`, `setUserHandle` |
| Hold after release | 30 days (`RESERVED_HANDLE_HOLD_MS`) | `reserved_handles` |

A handle enters `reserved_handles` two ways: renaming away from it (`setUserHandle` →
`reserveHandle`, with `prev_user` = you, so you may take it back during the hold) and account
deletion (`purgeAccount` step 3, `prev_user` = the deleted id, so nobody can). `isHandleReserved`
is checked by both `/api/handle/check` (sign-in gated, to bound enumeration) and `setUserHandle`;
claiming a handle clears its row. The DB unique index is the real race guard: a lost race reads
as `taken`.

## Profile visibility

`GET /api/u/:handle` is public. What a viewer gets depends on the relationship, resolved once:

| Field | Anonymous / stranger | Mutual (friend) or self | Blocked either way |
|---|---|---|---|
| handle, display name, avatar, bio, member since, counts | yes | yes | 404 |
| `live`, `liveListeners` | yes (a broadcast is public) | yes | 404 |
| `online` | always `false` | presence | 404 |
| `topTracks` | `[]` | yes | 404 |

Display name and avatar never fall back to the Google-mirrored name/picture. Profile text
(`PUT /api/me/profile`) is cleaned, clamped (name 48, bio 300) and run through `textIsUnsafe`
(fails open). Avatars are upload-only (`POST /api/me/avatar`): magic-byte sniffed, ≤ 2 MB,
`imageIsUnsafe`-gated, stored at R2 `avatars/<uid>`, served same-origin through the edge cache by
`/api/avatar/<uid>?v=<ts>`. Sharing a profile is `/@handle`; `worker/index.ts` (`ogMetaFor`)
injects a live or static OG card for it.

## Follows, mutuals, private accounts

| Call | Effect |
|---|---|
| `POST /api/follow {handle}` | `followUser`: refuses self and blocks either way; public target → edge in `follows` + `follow` notification (only on a new edge); private target → row in `follow_requests` + `follow_request` notification, returns `state: "requested"` |
| `POST /api/unfollow` | drops the edge |
| `GET /api/me/follow-requests` | the inbox: up to 100, newest first, plus a count |
| `POST /api/follow/approve` | moves the request into `follows`, notifies the requester (`follow_accepted`) |
| `POST /api/follow/deny` | deletes the request, silently |
| `POST /api/follow/withdraw {handle}` | the requester cancels their own pending request |
| `GET /api/followers?h=` / `/api/following?h=` | 50 per page (`?offset=`), newest edge first, blocks hidden; a blockee gets 404; a private account's lists answer 403 to anyone but itself and its followers |

A **friend** is a mutual follow (`relationship().mutual`). Friendship gates presence, top songs,
`jam=`, and invites. Every follow write and every block write shares a per-account velocity cap
(`RL_WRITE`, key `grw:<id>`); unfollow and unblock are exempt.

**Private account** (`users.private`, the "Private account" toggle in People ▸ ⚙): new followers
need approval; the account is left out of search unless the viewer already follows it, and never
appears in suggestions or the popular fallback; its sets (`/api/u/:h/sets`) and graph lists are
follower-only. Existing followers are kept when the switch is turned on. Turning it off does not
approve pending requests.

> **Fixed 2026-12-07.** Until then the last two gates never fired: `userByHandle`
> (`server/db/identity.ts`) selected neither `private` nor `status`, so a private account's sets
> and follower/following lists were public and its profile said "Follow" with no 🔒 note. It now
> selects `private`, `hide_presence` and `status` (`server/db/identity.sqlite.test.ts`).

Every list row is a `PersonCard`: identity plus `online`, `live`, `following`, `followsYou`,
`isSelf`, filled by `enrich()` in four bulk queries per page. `online` is only set when the
viewer and the row are mutuals.

## Blocking and reporting

`POST /api/block` records the block and removes the follow edge in both directions. A block in
either direction then hides: the profile (404) and its graph lists, follow, search results,
suggestions, follower/following rows, the live directory, the bell's live rooms, friends online,
invites, `jam=`, `room=` public listen (403 `unavailable`), and @mention notifications
(`/internal/notify` checks `blockedEither`). `/api/unblock` removes the block only; follows are not
restored.

`POST /api/report` takes `kind` = `room` | `chat` | `user`, from anyone (anonymous reporters are
keyed `anon:<ip>`), at most 20 per reporter per hour. A `handle` field is resolved to
`reports.target_user` so a moderator can go from the report to the account. In the client
(since 2026-12-09, operator decision) three places report: a chat line (`ChatPanel`, kind
`chat`), a person's profile beside Block (kind `user`, with their handle), and the header of a
public room you are tuned in to (kind `room`, with the host's handle as both `room` and
`handle`). The last two use `ReportButton` (`src/components/social/ReportButton.tsx`): one tap
asks inline, the second sends.

Moderation status (`users.status`, set from the admin Worker): `currentUser()` in
`server/accounts.ts` treats `suspended` / `banned` as signed out, so none of the routes above
work for them. Suspending or banning also deletes the R2 avatar. Since 2026-12-07 the Worker's
own `sessionUser` (`worker/shared.ts`: room upgrade, playlist sync, catalogue writes) applies the
same rule; before, a suspended account could still open its own room, use `jam=`, and show online.

A block clears any pending follow request in either direction, and `approveFollowRequest`
refuses across a block (both since 2026-12-07; before, the request stayed in the inbox and
approving it re-made the follow the block had removed).

## Search and suggestions

| | `GET /api/users/search?q=` | `GET /api/users/suggested` |
|---|---|---|
| Input | ≥ 2 chars, cut to 40, LIKE-escaped | none |
| Match / source | handle or display name substring; handle-prefix hits first, then by handle | signed in: friends-of-friends you do not follow, by how many of your follows lead to them, topped up with the most-followed accounts; signed out: most-followed only |
| Excludes | self, blocks either way, private accounts you do not follow | self, people you follow, blocks, private accounts |
| Page | 20 (`?offset=`); within a page mutuals first, then people who follow you | 12 |
| Errors | any D1 error → empty list, never a 5xx | — |

Both, and the follower/following lists, are per-IP rate-limited (`RL_SEARCH`). In the client,
`PersonSearch` shows search results while the box has text and, while it is empty, the People
tab's sections followed by "People you may know" (skipping handles already shown above).

## Presence

`presence` holds one row per user, written on transitions only, with no heartbeat:

- **Online.** Any authenticated WebSocket upgrade (own rig, a jam, a signed-in listen):
  `worker/index.ts` → `setPresenceOnline` (sets `updated_at`).
- **Offline.** When an account's last socket in a room DO closes, the DO queues it and sets an
  alarm `PRESENCE_GRACE_MS` (20 s) out. If the account has not come back by then, the DO posts
  `/internal/presence` (guarded by `INTERNAL_SECRET`, falling back to `TOKEN_ENC_KEY`, compared in
  constant time). `setPresenceOffline` only applies if `updated_at <= closedAt`, so a reconnect
  anywhere else wins.
- **Safety net.** A row is only counted while `updated_at` is under 24 h old (`PRESENCE_TTL_MS`).
  This clears a row whose offline post never arrived.

Reads are friends-only and blocks-excluded: `GET /api/me/friends-online` (`friendsOnline`, ≤ 100,
live first then by handle, `live` from a `rooms` row seen in the last 90 s), the profile's
`online`, and `PersonCard.online`. "Hide my activity" (`users.hide_presence`) removes you from all
of these. The client polls friends-online every 30 s while signed in (`App.tsx`, one poll shared
by Discover and People).

## Rooms by handle: `room=` and `jam=`

These are query parameters on the room WebSocket (`/api/room`, built in `src/htl/room/client.ts`
`open()`), not page URLs. `useRoom` keeps `tuneIn(handle)` and `jam(handle)` mutually exclusive.

| Param | Meaning | Gate (`worker/index.ts`) | Lands as |
|---|---|---|---|
| `room=@h` | public listen | none, anonymous allowed; signed-in blocks either way → 403 | read-only `pub` listener, admitted only if the host has opened the room; your own handle is a host connection |
| `jam=@h` | participate in a friend's session | signed in + mutual + no block, else 403 | a knock the host approves, or straight in if an invite grant was consumed |
| `join=<code>` | invite link | valid code | guest knock (see shared-session.md) |

The Worker removes any client-supplied `host`, `pub`, `fol`, `acct`, `hdl` and `invited` and sets
them itself from the session: `fol` (this account follows the host, which drives followers-only
chat), `acct` (server-only, used to attribute @mentions), `hdl` (your public handle on the
roster, used to colour rows by relationship).

**Going public.** The host's client posts `/api/rooms/announce` (needs a handle) on go-public and
about every 30 s while public; `/api/rooms/close` ends it. The listener count comes from the
host's DO (`/internal/count`) and is never self-reported. A room drops out of the directory 90 s
after its last announce.

## Push invites

`POST /api/invite {toHandle}`: signed in, mutual, no block, `RL_WRITE`-capped. It upserts a
`session_invites (host, guest)` grant and sends an `invite` notification. When the guest taps
Join (Activity, or `FriendRow`), the client opens `jam=@host`; on that upgrade the Worker
calls `consumeSessionInvite`, which deletes the grant and returns true if it is under an hour
old. `invited=1` then admits the guest, and the DO adds them to `approved`, so later reconnects
do not knock again (`server/room.ts`; deny, kick and ban clear it). An expired grant still gets
deleted, and the guest knocks.

Invite entry points: `FriendRow` (Discover's Friends online, People's Online now),
`PersonRow` for a mutual, and `InviteFriends` in the Session panel's Room tab (fetches once on
mount, no poll).

## Notifications

Two halves in one `GET /api/me/notifications` payload:

- **`events`**, the durable feed: `notifications` rows, newest 30, each with its actor
  resolved to a current card at read time and a `followsBack` flag. Kinds written today are
  `follow`, `follow_request`, `follow_accepted`, `invite` (from `social.ts` and `accounts.ts`),
  and `mention` (from the room DO through `/internal/notify`: at most 3 handles per chat line, no
  self-mentions, blocks either way skipped). `addNotification` drops a repeat with the same
  (recipient, actor, kind) within 6 h. Notifications never fail the action that caused them.
- **`rooms`**: followed hosts who are live now, computed on read (`liveFollowedRooms`). Nothing
  is stored for these.

The read cursor is `notif_seen.seen_at`, stored on the server so it is shared across devices.
Unread = events with `createdAt > seenAt` plus rooms with `startedAt > seenAt`. The poll lives in
`useNotifications` (30 s, signed in only), outside the panel, so the badge keeps counting while
the panel is closed. Opening the dock does not mark anything seen. `POST .../seen` is sent only
once the **Activity** tab is actually showing.

### Activity groups

`groupActivity` (`src/htl/account/activityGroups.ts`) builds the Activity tab:

1. **Needs you.** Kinds in `ACTIONABLE` (`invite`, `follow_request`, `stage_request`, `knock`),
   newest first. They are never rolled up or grouped by day.
2. **By day.** Every other kind goes under its local-midnight day (Today / Yesterday / date). A
   kind in `ROLLUP` (only `follow`) with at least `ROLLUP_MIN` (3) events in one day collapses
   into one expandable "N people followed you" line. Mentions are never rolled up.

Unknown kinds are treated as informational, so a new kind cannot jump to the top. `knock` and
`stage_request` are written by the room (since 2026-12-09, operator decision) **only while no
device of the host's account is connected**: with the room open, its own "Waiting on you" list
already shows them. The room DO posts to `/internal/notify` with the host's account id
(`toUserId`, from the Worker's `rid`) and the guest's account as actor (none for an anonymous
guest, shown as "Someone"). Bounded in the room: once per device per kind per 10 minutes, and at
most 5 per 10 minutes for the whole room. There is no Web Push: they reach the bell and the
Activity tab's "Needs you" only. `follow_accepted` was missing from `ActivityFeed`'s `VERB` map, so its row printed the
raw kind name (fixed 2026-12-07: "accepted your follow request"). Row actions:
`invite` → Join (`jam=`), `follow` → Follow back. `follow_request` rows carry no buttons:
approve and deny are in the Requests section of the People tab (`FollowRequests`).

## Discover ranking (the Live tab)

`GET /api/rooms/live?sort=busy|recent` (public). Signed in, each room carries a `rel` computed by
two LEFT JOINs on `follows`: 2 = mutual, 1 = you follow them, 0 = stranger. Blocks are filtered
in the same query.

| Sort | Server order | Pages |
|---|---|---|
| `busy` (default, "Busiest") | `rel`, then listeners, `started_at`, `host_id` | no: capped at 100 with `truncated` set; listeners change on every heartbeat |
| `recent` ("Newest") | `started_at`, `host_id` | yes: base64url keyset cursor over a key that does not change while live |

On the client, `rankRooms` (`discoverRank.ts`) gives every row a reason and sorts by it:

| Reason | Label | Rule | Weight |
|---|---|---|---|
| `friend` | Friend | `rel === 2` | 3 |
| `following` | You follow | `rel === 1` | 2 |
| `fresh` | Just started | started < 15 min ago (`FRESH_MS`) **and** ≤ 25 listeners (`FRESH_MAX_LISTENERS`) | 1 |
| `popular` | Popular | everything else | 0 |

Ties break on listeners, then handle, so rows hold still across the 30 s poll. `rankRooms` sorts
under "Busiest" only. Under "Newest" the rows keep the server's newest-first order and still carry
their reason labels (until 2026-12-08 they were re-sorted by reason too, so the button changed
which rooms were fetched but not the order shown). `filterRooms` is
the free-text box (handle, name, title, genre, now-playing). The Live tab shows, in order: Friends
online (capped at 5, expandable), On air (capped at 12, expandable), and published Sets.

## The People dock

`PeopleScreen.tsx` is opened by the chin's People button (`chin-people` in `App.tsx`). That button
replaced the old Profile, Discover and bell buttons. It shows a badge for unread activity
(capped at "9+") or, when nothing is unread, a dot for friends online. The dock has three bands:
a fixed top (title, your avatar, tabs), one scrolling body, and a footer with one action for the
current tab.

| Tab | Body | Footer |
|---|---|---|
| **Live** | `DiscoverScreen` (above) | ● Go live (starts the session and opens it to the public; without a handle it goes to claiming one) / ● Live · N listening → Session |
| **People** | `PeopleGraph` inside `PersonSearch`: Requests, Online now, Friends, Following (one-way), Followers (not followed back), then People you may know; each graph side loads 50 at a time with Load more | ⇪ Share profile |
| **Activity** | `ActivityFeed` (above) | — |
| **⚙** | `AccountSettings`: handle, display name and photo, privacy switches, connections, delete | Sign out |

Your own profile is not a tab: your avatar pushes it (`ME_PAGE`) and its footer has Share and
Edit profile. Tapping any row pushes that person's `PublicProfileScreen`. The stack is only one
level deep. On a profile: Listen live / Join live when they are live; ✋ Knock to jam when you are
mutuals and they are online and not live; Follow / Follow back / Request / Requested ✕; Block /
Unblock.

View state (`PeopleView`: pane, pushed person, per-pane queries, open roll-up, scroll offsets) is
owned by App so it survives tab switches and closing the dock. Scroll positions are kept in a ref
and written back only when you leave a pane. Paged follower/following rows stay in
`peopleCache.ts` for the whole session (no TTL), and are cleared when the signed-in identity
changes. A follow anywhere fires `GRAPH_CHANGED`, which re-reads page one behind the cached rows.

Session stays its own chin button: it shows who is on the decks right now and is not something you
browse.

## Account deletion

`POST /api/me/delete {confirm}`: `confirm` must equal your handle, case-insensitive (or `DELETE`
without one). `purgeAccount` deletes, explicitly because D1 does not enforce the FK cascades:
connections, sessions, sync, settings, library, stats, samples, sounds, follows, blocks and
follow requests in both directions, rooms, sets, reports you filed (reports about you are kept),
notifications to or from you, the read cursor, presence, and invite grants in both directions. It holds the handle for 30
days, deletes the user row, and returns R2 keys (avatar, set logs, samples) for the route to
delete. Usage-ledger rows are kept with `listener = 'deleted'`; lyrics keep their content with
`contributor = NULL`; bug reports keep their diagnostics with `account_id = NULL`. The
`follow_requests`, `user_sounds` and `bug_reports` lines were added on 2026-12-07
(`577bcb4`); `server/db/account.sqlite.test.ts` runs the purge over every migration.
