import { describe, expect, it, vi } from "vitest";
import { applyAll, emptyDoc, kitOf, mergePacked, packDoc, putKitPad } from "./arrangement";
import { padsOfSong, songWithPad } from "./ownPads";
import { dropPad, pickedPad, pickPad, placePad } from "../state/padPick";
import { presserGone, presserOf } from "../room/pressers";

const pad = (name: string) => ({ source: { videoId: "aaaaaaaaaaa", start: 0, end: 1 }, name });

describe("keeping a pad into your set-aside song", () => {
  it("lands in the chosen slot, and leaves the others and a missing song alone", () => {
    const song = packDoc(applyAll(emptyDoc(), putKitPad({ t: 5, author: "me" }, 2, pad("mine"))));
    const { song: next } = songWithPad(song, 7, pad("theirs"), 10, "keep");
    expect(padsOfSong(next)[7].name).toBe("theirs");
    expect(padsOfSong(next)[2].name).toBe("mine");
    expect(padsOfSong(songWithPad(undefined, 0, pad("x"), 1, "keep").song)[0].name).toBe("x");
  });
  it("wins over the pad it replaces even if that one was stamped by a clock ahead of this one", () => {
    const song = packDoc(applyAll(emptyDoc(), putKitPad({ t: 9_000, author: "me" }, 2, pad("mine"))));
    const { song: next, ops } = songWithPad(song, 2, pad("theirs"), 10, "keep");
    expect(padsOfSong(mergePacked(song, next))[2].name).toBe("theirs");
    expect(kitOf(applyAll(emptyDoc(), ops))[2].name).toBe("theirs");
    // and taking it back wins over the keep
    expect(padsOfSong(songWithPad(next, 2, pad("mine"), 10, "keep").song)[2].name).toBe("mine");
  });
});

describe("moving a pad", () => {
  it("the next pad pressed is the target, once; pressing the same pad puts it back down", () => {
    const move = vi.fn();
    expect(placePad(4, move)).toBe(false);
    pickPad(1);
    expect(placePad(4, move)).toBe(true);
    expect(move).toHaveBeenCalledWith(1, 4);
    expect(placePad(4, move)).toBe(false);
    pickPad(1);
    expect(placePad(1, move)).toBe(true);
    expect(move).toHaveBeenCalledTimes(1);
    pickPad(3);
    dropPad();
    expect(pickedPad()).toBeNull();
  });
});

describe("who is pressing", () => {
  it("one number each, never this board's; gone when they leave", () => {
    const a = presserOf("peer-a");
    expect(presserOf(undefined)).toBe(0);
    expect(a).toBeGreaterThan(1);
    expect(presserOf("peer-a")).toBe(a);
    expect(presserOf("peer-b")).not.toBe(a);
    expect(presserGone(a, new Set(["peer-a"]))).toBe(false);
    expect(presserGone(a, new Set(["peer-b"]))).toBe(true);
    expect(presserGone(0, new Set())).toBe(false);
  });
});
