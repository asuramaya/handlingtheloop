import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_LYRICS_VER } from "./audio";

// The pool's write cap must BE the app's transcript-format version. Above it, an anonymous post
// outranks every real client's row for good (the don't-downgrade guard); below it, real clients'
// rows are stamped lower than they are and re-derived forever. Read from the source text — the
// client module wants a browser to import.
describe("MAX_LYRICS_VER", () => {
  it("equals LYRICS_VER in src/htl/lyrics/client.ts (bump both together)", () => {
    const src = readFileSync(new URL("../../src/htl/lyrics/client.ts", import.meta.url), "utf8");
    const m = /export const LYRICS_VER = (\d+);/.exec(src);
    expect(m).not.toBeNull();
    expect(MAX_LYRICS_VER).toBe(Number(m![1]));
  });
});
