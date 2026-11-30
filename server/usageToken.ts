// Play tokens for the usage ledger.
//
// ★ WHY. /api/usage takes the word of whoever posts to it, and a signed-out listener is just an id
// the device made up, so a script could invent listeners and pour plays onto one track — stream
// fraud, the moment money is split by usage. A play token makes each (listener, track, day) a
// thing the SERVER issued: minted on load by a rate-limited route, an HMAC nobody can forge
// without the server secret. It does not stop a determined attacker with many IPs; it makes fake
// plays cost one rate-limited request each, bounded per IP, instead of nothing. The caps in
// server/db/usage.ts bound what each token can claim.
//
// No secret configured (local dev) → tokens are not required, and the route says so.

const enc = new TextEncoder();

export function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function b64url(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg))).slice(0, 22);
}

/** The token for one listener hearing one video on one UTC day. */
export function playToken(secret: string, listener: string, videoId: string, day: string): Promise<string> {
  return hmac(secret, `htl-play|${listener}|${videoId}|${day}`);
}

/** Valid for today or yesterday (UTC), so a set crossing midnight keeps reporting. */
export async function verifyPlayToken(secret: string, listener: string, videoId: string, token: unknown, now = Date.now()): Promise<boolean> {
  if (typeof token !== "string" || token.length !== 22) return false;
  for (const day of [utcDay(now), utcDay(now - 86_400_000)]) {
    const want = await playToken(secret, listener, videoId, day);
    let diff = 0;
    for (let i = 0; i < 22; i++) diff |= want.charCodeAt(i) ^ token.charCodeAt(i);
    if (diff === 0) return true;
  }
  return false;
}

/** The listener key a request speaks for: the account, else the hashed device id. */
export async function listenerKey(userId: string | null, device: unknown): Promise<string | null> {
  if (userId) return userId;
  if (typeof device !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(device)) return null;
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`htl-usage:${device}`));
  return "dev:" + [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
