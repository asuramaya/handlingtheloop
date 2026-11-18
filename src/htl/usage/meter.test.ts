import { describe, expect, it } from "vitest";
import { MAX_TICK_SECONDS, UsageMeter, type UsageContext, usageRole } from "./meter";

const solo: UsageContext = { role: "solo", room: null, setId: null, source: "youtube" };
const ids = () => {
  let n = 0;
  return () => `play-${++n}`;
};

describe("UsageMeter", () => {
  it("counts only audible seconds, per play", () => {
    const m = new UsageMeter(ids());
    for (let i = 0; i < 90; i++) m.tick(1, [{ deck: "A", videoId: "aaaaaaaaaaa", audible: i % 3 !== 0, stems: false }], solo);
    expect(m.drain()).toEqual([
      { playId: "play-1", videoId: "aaaaaaaaaaa", seconds: 60, role: "solo", room: null, setId: null, stems: false, source: "youtube" },
    ]);
  });

  it("keeps one play id across drains, and a new one when the track changes", () => {
    const m = new UsageMeter(ids());
    m.tick(1, [{ deck: "A", videoId: "aaaaaaaaaaa", audible: true, stems: false }], solo);
    expect(m.drain().map((d) => d.playId)).toEqual(["play-1"]);
    m.tick(1, [{ deck: "A", videoId: "aaaaaaaaaaa", audible: true, stems: false }], solo);
    m.tick(1, [{ deck: "A", videoId: "bbbbbbbbbbb", audible: true, stems: false }], solo);
    const out = m.drain();
    expect(out.map((d) => [d.playId, d.videoId, d.seconds])).toEqual([
      ["play-1", "aaaaaaaaaaa", 1],
      ["play-2", "bbbbbbbbbbb", 1],
    ]);
  });

  it("meters two decks separately (a blend is two plays at once)", () => {
    const m = new UsageMeter(ids());
    for (let i = 0; i < 10; i++)
      m.tick(1, [
        { deck: "A", videoId: "aaaaaaaaaaa", audible: true, stems: false },
        { deck: "B", videoId: "bbbbbbbbbbb", audible: i >= 6, stems: true },
      ], solo);
    expect(m.drain().map((d) => [d.videoId, d.seconds, d.stems])).toEqual([
      ["aaaaaaaaaaa", 10, false],
      ["bbbbbbbbbbb", 4, true],
    ]);
  });

  it("splits a play when the listening capacity changes", () => {
    const m = new UsageMeter(ids());
    const s = [{ deck: "A", videoId: "aaaaaaaaaaa", audible: true, stems: false }];
    m.tick(2, s, solo);
    m.tick(3, s, { role: "host", room: "me", setId: null, source: "youtube" });
    expect(m.drain().map((d) => [d.playId, d.role, d.seconds])).toEqual([
      ["play-1", "solo", 2],
      ["play-2", "host", 3],
    ]);
  });

  it("does not bill a sleeping tab", () => {
    const m = new UsageMeter(ids());
    m.tick(3600, [{ deck: "A", videoId: "aaaaaaaaaaa", audible: true, stems: false }], solo);
    expect(m.drain()[0].seconds).toBe(MAX_TICK_SECONDS);
  });

  it("forgets an empty deck and emits nothing for silence", () => {
    const m = new UsageMeter(ids());
    m.tick(1, [{ deck: "A", videoId: null, audible: true, stems: false }], solo);
    m.tick(1, [{ deck: "B", videoId: "bbbbbbbbbbb", audible: false, stems: false }], solo);
    expect(m.drain()).toEqual([]);
    expect(m.pendingSeconds).toBe(0);
  });
});

describe("usageRole", () => {
  const base = { replaying: false, inRoom: false, host: false, controlling: false, publicListener: false };
  it("maps room state to a capacity", () => {
    expect(usageRole(base)).toBe("solo");
    expect(usageRole({ ...base, inRoom: true, host: true })).toBe("host");
    expect(usageRole({ ...base, inRoom: true, controlling: true })).toBe("performer");
    expect(usageRole({ ...base, inRoom: true })).toBe("audience");
    expect(usageRole({ ...base, publicListener: true, inRoom: true })).toBe("audience");
    expect(usageRole({ ...base, replaying: true, inRoom: true, host: true })).toBe("replay");
  });
});
