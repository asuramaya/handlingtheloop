import { afterEach, describe, expect, it, vi } from "vitest";
import { getSpotifyPlaylistTracks } from "./spotifyData";

/** A Spotify that always has another page (or stops after `last`). */
function stubSpotify(last = Infinity) {
  let n = 0;
  vi.stubGlobal("fetch", async () => {
    n++;
    const item = { item: { id: `t${n}`, name: `Song ${n}`, artists: [{ name: "A" }], duration_ms: 180_000 } };
    const next = n < last ? `https://api.spotify.com/v1/playlists/p/items?offset=${n * 50}` : null;
    return new Response(JSON.stringify({ items: [item], next }), { status: 200 });
  });
  return () => n;
}

describe("Spotify playlist reads are budgeted like every other provider", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a complete read is not truncated", async () => {
    stubSpotify(3);
    const r = await getSpotifyPlaylistTracks("tok", "p");
    expect(r.tracks).toHaveLength(3);
    expect(r.truncated).toBe(false);
  });

  it("stops at the page budget and says so (it used to follow `next` until it failed)", async () => {
    const calls = stubSpotify();
    const r = await getSpotifyPlaylistTracks("tok", "p", { pages: 5 });
    expect(calls()).toBe(5);
    expect(r.tracks).toHaveLength(5);
    expect(r.truncated).toBe(true);
  });

  it("stops at the time budget too, after at least one page", async () => {
    const calls = stubSpotify();
    let t = 0;
    const r = await getSpotifyPlaylistTracks("tok", "p", { ms: 1000, now: () => (t += 600) });
    expect(calls()).toBeGreaterThanOrEqual(1);
    expect(calls()).toBeLessThan(5);
    expect(r.truncated).toBe(true);
  });
});
