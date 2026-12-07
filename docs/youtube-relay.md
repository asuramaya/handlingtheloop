# Residential YouTube-fetch relay (FortiGate + cloudflared)

Built 2026-06-22. **Status (as of 2026-12-07):** the Worker hook, rate limit and Access
service-token support are in the code (`af64585`, `77ddf61`, `8669b6f`, `6eadc86`);
whether the relay, tunnel and Access app are up is production state this doc cannot
check — use the diagnostic under **Operate**. Solves the "every uncached song intermittently fails" problem: YouTube
bot-walls Cloudflare's datacenter egress (`LOGIN_REQUIRED` / `player 403`), but only
*intermittently* and *per-IP*. A residential IP isn't flagged. So cold loads the datacenter
can't get after retries are re-routed through a relay on a home FortiGate's residential line.

## Why this shape (see the memories for the full reasoning)

- A browser **can't** be the fetcher (CORS double-wall: can't call innertube, can't read
  googlevideo bytes — tainted). Only a non-browser process can. So the fetcher must be
  server-side. The relay is that, on hardware we own = zero marginal cost.
- The **R2 community cache** means the relay fires at most **once per track ever** (cold
  miss the datacenter also failed). After that it's a free cache-hit. So relay volume is the
  ~1-3% residual-failure tail — tens/day at small scale. This conserves the IP's "trust"
  (residential reputation is a *depletable* resource; over-pumping re-walls it).
- The PO-token route was investigated and REJECTED (doesn't help ANDROID_VR; WEB+pot →
  SABR). See `htl-youtube-resilience` memory.

## Architecture

```
Worker (/api/audio cold path, worker/routes/audio.ts)
  └─ datacenter resolve, 6 attempts on the VISIONOS client (server/youtube.ts playerWithRetry)  ← usually succeeds
       └─ on exhaustion + YT_RELAY_* set:  resolveAudio(v, auth, relayFetch)   ← FALLBACK
            POST https://relay-b.handlingtheloop.com/fetch  (Cloudflare edge)
              └─ cloudflared tunnel (outbound-only) → fgb :8088
                   └─ htl-relay → YouTube from fgb's residential IP 98.195.95.58
            (resolve AND byte-stream BOTH via the relay → googlevideo IP-lock holds)
```

## The relay (`htl-relay`, Go, on fgb `/usr/bin/htl-relay`)

Source: `relay/main.go` in the repo (cross-compiled `GOOS=linux GOARCH=arm GOARM=7 CGO_ENABLED=0`;
build `go build -trimpath -ldflags="-s -w" -o htl-relay`). Push to fgb with
`cat htl-relay | ssh fortigate-b 'cat > /usr/bin/htl-relay.new'` then swap + `/etc/init.d/htl-relay restart`
(keep `/usr/bin/htl-relay.bak` for rollback — OpenWrt has no sftp-server, so scp won't work).
A thin, locked-down forward relay — **all resolve logic stays in the Worker**:
- `POST /fetch` with headers `X-Relay-Secret` (auth), `X-Relay-Target` (URL), `X-Relay-Method`,
  and `X-Fwd-<name>` (forwarded to upstream, prefix stripped). Body forwarded for POST.
- **Host allowlist** (the SSRF/open-proxy lock): only `youtubei.googleapis.com`,
  `www.youtube.com`, `*.googlevideo.com`. Else 403.
- **IPv4-pinned** dialer (resolve + byte-fetch must share the family the googlevideo URL is
  locked to).
- **Concurrency cap** 6 (protect the home upstream). Runs as `nobody`, localhost-only.
- **Rate limit** — token bucket, default `RELAY_RPM=120` (2/s, burst ~30), starts full. Real volume
  is tens/day (cache tail), so it never trips legit traffic; it caps a leaked-secret / runaway-Worker
  storm. Checked right after the secret, before any upstream work. Tunable via the `RELAY_RPM` env.
- `/healthz` → `ok`.

## fgb (FortiGate-b) state

- OpenWrt 25.12 (apk), armv7 (Marvell Armada 385), 2 GB RAM, 26 GB free overlay.
- On a personal Tailscale tailnet; **`tailscale set --accept-dns=false`** applied (its DNS was
  hijacked by MagicDNS that couldn't reach its upstream → no public DNS → couldn't fetch).
  Now uses its own dnsmasq. Reversible: `--accept-dns=true`. SSH to fgb rides Tailscale
  (100.x), so don't break Tailscale connectivity.
- Public egress IP `98.195.95.58` (Houston). Double-NAT behind a Google Nest — fine for
  cloudflared (outbound-only). VERIFIED clean for YouTube on 2026-06-22 (8/8 ANDROID_VR OK,
  byte-probe 206). *(ANDROID_VR has since left the client cascade — 2026-09-01/05; the
  Worker now resolves with VISIONOS only, so that probe no longer describes what the relay
  carries.)*
- `curl` installed (for testing; relay binary is dependency-free).

## Services (procd, boot-persistent, respawn)

- `/etc/init.d/htl-relay` — runs `/usr/bin/htl-relay` as `nobody`, env from
  `/etc/htl-relay.env` (600). `RELAY_SECRET` (64-hex), `RELAY_ADDR=127.0.0.1:8088`.
- `/etc/init.d/cloudflared` — `cloudflared --no-autoupdate --config /root/.cloudflared/config.yml tunnel run`.
- Tunnel `relay-b`, ID `73ba5e75-ddea-47c9-bc8e-c108e57cd194`. Creds
  `/root/.cloudflared/73ba5e75….json`. Config ingress: `relay-b.handlingtheloop.com` →
  `http://127.0.0.1:8088`, else `http_status:404` (scoped to the one port).
- DNS: CNAME `relay-b.handlingtheloop.com` → `73ba5e75….cfargotunnel.com` (no home IP in DNS).

## Worker hook (committed `af64585`; LIVE as of 2026-06-22)

- `server/youtube.ts`: `type Fetcher`, `makeRelayFetch(url, secret, access?)`, threaded
  through getVisitorData/rawPlayer/playerWithRetry/resolveAudio/fetchRange/audioChunks
  (default = direct fetch → no behaviour change). It has **no direct-fetch fallback**: a
  relay failure is a failure, and an Access rejection is reported as such (`8669b6f`).
- `worker/routes/audio.ts` `/api/audio` *(moved out of `worker/index.ts`)*: on
  resolve-exhausted, if `YT_RELAY_URL`+`YT_RELAY_SECRET` are set, retry resolve + stream via
  the relay (`via` fetcher reused for bytes). The response carries `x-htl-via: relay|direct`,
  and `wrangler tail` logs `[htl] relay served <id>`. Env types live in `worker/shared.ts`.

## To ACTIVATE (user)

```bash
printf %s "https://relay-b.handlingtheloop.com" | npx wrangler secret put YT_RELAY_URL
tr -d '\n\r' < /tmp/relay/secret.txt | npx wrangler secret put YT_RELAY_SECRET   # match fgb byte-for-byte
# recover secret if /tmp wiped:  ssh fortigate-b 'sed -n "s/^RELAY_SECRET=//p" /etc/htl-relay.env'
./deploy.sh    # redeploy so the Worker picks up the new secrets
```

## Operate

- End-to-end: `/api/audio/diag?v=<id>&relay=1` (signed in, rate-limited) forces a resolve +
  byte-probe through the relay; `relay.resolve.ok === true` proves every hop (`6eadc86`).
- Health: `curl -s https://relay-b.handlingtheloop.com/fetch` → 403 (no secret = good; with
  Access on, an Access challenge instead). Local:
  `ssh fortigate-b 'curl -s localhost:8088/healthz'` → ok.
- Logs: `ssh fortigate-b 'logread | grep -iE "cloudflared|htl-relay" | tail'`.
- Rotate secret: regen → update `/etc/htl-relay.env` + `/etc/init.d/htl-relay restart` + re-put `YT_RELAY_SECRET`.
- Add **fga** as exit #2 (failover): fga (`76.142.104.241`, proven-clean, OpenWrt 24.10, has
  curl) — same steps; Worker would round-robin/failover between relays.

## Security hardening (Tier 2)

- ✅ **Per-time rate limit** — DONE (token bucket in `relay/main.go`, `RELAY_RPM`, verified on fgb 2026-06-22).
- ✅ **Cloudflare Access (service token)** — code DONE (`77ddf61`); security-handoff.md records it
  LIVE on 2026-06-22. Not re-verified since (dashboard state). On `relay-b.handlingtheloop.com` — the second gate so the
  hostname isn't reachable with the shared secret alone. Setup (Zero Trust dashboard):
  1. Access → Applications → Add → **Self-hosted**, domain `relay-b.handlingtheloop.com` (path `/`).
  2. Access → Service Auth → **Service Tokens** → create one → copy the **Client ID** + **Client Secret**.
  3. On the app, add a policy: Action = **Service Auth**, Include = the service token. (Optionally also a
     short "Bypass" off; service-auth-only means a browser with no token is blocked.)
  4. Set the Worker secrets so its relay calls carry the token:
     `printf %s "<client-id>" | npx wrangler secret put CF_ACCESS_CLIENT_ID`
     `printf %s "<client-secret>" | npx wrangler secret put CF_ACCESS_CLIENT_SECRET`
  The Worker hook (`server/youtube.ts makeRelayFetch`) sends `CF-Access-Client-Id/Secret` when both
  secrets are set; absent → secret-only (prior behaviour). After Access is on, `curl …/fetch` with no
  token gets an Access challenge instead of the relay's 403.
- **Secret rotation runbook**: regen on fgb → update `/etc/htl-relay.env` → `/etc/init.d/htl-relay restart`
  → re-put `YT_RELAY_SECRET`. Same for the Access service token (rotate in dashboard → re-put both secrets).
