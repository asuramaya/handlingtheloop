import { describe, expect, it } from "vitest";
import { friendlySyncError } from "./index";
import { isAuthError } from "./usePlaylistSource";

// Operator, 2026-11-26: a lapsed sign-in kept showing the account's lists, and the error text was a
// paragraph ("clumsy") or a raw provider string ("tidal 404: Resource not found [/userCollections/…]").
describe("sync errors — short, and a lapsed sign-in is recognised as one", () => {
  it("a TIDAL collection 404, a 401, htl's own sign-out and a missing connection read as expired", () => {
    for (const m of [
      "tidal 404: Resource not found [/userCollections/208583354/relationships/playlists]",
      "spotify 401: The access token expired",
      "sign in first",
      "TIDAL not connected",
    ]) {
      expect(isAuthError(m)).toBe(true);
    }
    expect(isAuthError("tidal 429: Too many requests [/playlists/abc/relationships/items]")).toBe(false);
    expect(isAuthError("Failed to fetch")).toBe(false);
  });
  it("says what to do in one line", () => {
    expect(friendlySyncError("tidal 404: Resource not found [/userCollections/1/relationships/playlists]")).toBe("TIDAL sign-in expired.");
    expect(friendlySyncError("sign in first")).toBe("You’re signed out. Sign in again.");
    const spotifyOwned = friendlySyncError("spotify 403: Forbidden [/playlists/37i9/items]");
    expect(spotifyOwned).toMatch(/^Spotify won’t share this playlist/);
    expect(spotifyOwned.length).toBeLessThan(100);
    expect(friendlySyncError("timed out")).toMatch(/too long/);
    expect(friendlySyncError("youtube 500: backend error [/playlistItems]")).toBe("youtube 500: backend error");
  });
});
