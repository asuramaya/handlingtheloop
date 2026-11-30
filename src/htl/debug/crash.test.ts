import { describe, expect, it } from "vitest";
import { CrashReporter, DEVICE_DAY_CAP, SESSION_CAP, crashSignature, isNoise, scrub } from "./crash";
import type { AutoReportInput } from "./report";

function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}
function reporter(storage = memStorage(), t = Date.parse("2026-11-18T12:00:00Z")) {
  const sent: AutoReportInput[] = [];
  const r = new CrashReporter({ send: (x) => sent.push(x), storage, now: () => t, ring: () => [{ t: 1, ch: "boot" }], origin: "https://handlingtheloop.com" });
  return { r, sent, storage };
}

const chromeStack = (hash: string, line: number) =>
  `TypeError: Cannot read properties of undefined (reading 'position')\n` +
  `    at Xe (https://handlingtheloop.com/assets/index-${hash}.js:${line}:2231)\n` +
  `    at https://handlingtheloop.com/assets/vendor-${hash}.js:1:99\n` +
  `    at Ka (https://handlingtheloop.com/assets/index-${hash}.js:40:12)`;

describe("crash signature", () => {
  it("is the same bug across builds: chunk hashes, line numbers and quoted values do not split it", () => {
    const a = crashSignature("err", "TypeError", "Cannot read properties of undefined (reading 'position')", chromeStack("B3x9Kq1a", 12));
    const b = crashSignature("err", "TypeError", "Cannot read properties of undefined (reading 'tempo')", chromeStack("Zz81Yy0c", 14));
    expect(a).toBe(b);
    expect(a).toMatch(/^err:[0-9a-f]{8}$/);
  });

  it("splits genuinely different errors and sources", () => {
    const a = crashSignature("err", "TypeError", "x is not a function", chromeStack("B3x9Kq1a", 12));
    expect(crashSignature("err", "RangeError", "x is not a function", chromeStack("B3x9Kq1a", 12))).not.toBe(a);
    expect(crashSignature("rej", "TypeError", "x is not a function", chromeStack("B3x9Kq1a", 12))).not.toBe(a);
    expect(crashSignature("err", "TypeError", "x is not a function", "at foo (https://x/assets/other-B3x9Kq1a.js:1:1)")).not.toBe(a);
  });

  it("reads Firefox frames too", () => {
    const ff = (h: string) => `Xe@https://handlingtheloop.com/assets/index-${h}.js:12:5\nKa@https://handlingtheloop.com/assets/index-${h}.js:40:1`;
    expect(crashSignature("err", "TypeError", "boom", ff("aaaaaaaa"))).toBe(crashSignature("err", "TypeError", "boom", ff("bbbbbbbb")));
  });
});

describe("scrub", () => {
  it("removes emails, query strings, long tokens and our origin", () => {
    expect(scrub("fetch https://handlingtheloop.com/api/me?sid=abc failed for x.y@mail.com", "https://handlingtheloop.com")).toBe("fetch /api/me?… failed for <email>");
    expect(scrub("bearer " + "Ab9_".repeat(10))).toBe("bearer <token>");
    expect(scrub("at f (/assets/index.js?v=2:1:2)")).toBe("at f (/assets/index.js?…:1:2)");
  });
});

describe("noise", () => {
  it("ignores cross-origin, extension, ResizeObserver and aborted fetches", () => {
    expect(isNoise("Script error.")).toBe(true);
    expect(isNoise("boom", "chrome-extension://abc/x.js")).toBe(true);
    expect(isNoise("ResizeObserver loop completed with undelivered notifications.")).toBe(true);
    expect(isNoise("The user aborted a request.")).toBe(true);
    expect(isNoise("x is undefined", "https://handlingtheloop.com/assets/index.js")).toBe(false);
  });
});

describe("CrashReporter", () => {
  it("sends one report per signature per session, with the ring tail and a scrubbed stack", () => {
    const { r, sent } = reporter();
    const err = new TypeError("Cannot read properties of undefined (reading 'position')");
    err.stack = chromeStack("B3x9Kq1a", 12);
    expect(r.error(err, "error")).toBe(true);
    expect(r.error(err, "error")).toBe(false); // the same thing in a render loop is one row
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "crash", description: expect.stringMatching(/^TypeError: Cannot read/) });
    expect(sent[0].events).toEqual([{ t: 1, ch: "boot" }]);
    const stack = sent[0].sections[0].rows.find(([k]) => k === "stack")![1];
    expect(stack).not.toContain("handlingtheloop.com");
    expect(stack).toContain("/assets/index-B3x9Kq1a.js:12:2231");
  });

  it("stops at the session cap and at the device's daily budget", () => {
    const { r, sent, storage } = reporter();
    for (let i = 0; i < SESSION_CAP + 3; i++) r.error(new Error(`distinct failure kind ${"abcdefghij"[i]}`), "error");
    expect(sent).toHaveLength(SESSION_CAP);
    // a fresh page load on the same day shares the device budget
    let total = sent.length;
    for (let s = 0; total < DEVICE_DAY_CAP + 5 && s < 10; s++) {
      const next = reporter(storage);
      for (let i = 0; i < SESSION_CAP; i++) next.r.error(new Error(`session ${"abcdefghij"[s]} kind ${"abcdefghij"[i]}`), "error");
      total += next.sent.length;
    }
    expect(total).toBe(DEVICE_DAY_CAP);
    // the next day the budget is fresh
    const tomorrow = reporter(storage, Date.parse("2026-11-19T12:00:00Z"));
    expect(tomorrow.r.error(new Error("new day"), "error")).toBe(true);
  });

  it("reports non-Error rejections and skips AbortError", () => {
    const { r, sent } = reporter();
    expect(r.error("plain string reason", "rejection")).toBe(true);
    expect(sent[0].signature).toMatch(/^rej:/);
    expect(sent[0].description).toBe("UnhandledRejection: plain string reason");
    expect(r.error(new DOMException("aborted", "AbortError"), "rejection")).toBe(false);
  });

  it("turns a dead or unloadable worklet off the ring into a crash", () => {
    const { r, sent } = reporter();
    expect(r.ringEvent({ t: 5, ch: "worklet-dead", kind: "comp", where: "master" })).toBe(true);
    expect(r.ringEvent({ t: 6, ch: "worklet-dead", kind: "comp", where: "master" })).toBe(false);
    expect(r.ringEvent({ t: 7, ch: "worklet-fail", name: "stretch" })).toBe(true);
    expect(r.ringEvent({ t: 8, ch: "room.snapshot" })).toBe(false);
    expect(sent.map((s) => s.signature)).toEqual(["worklet-dead:comp", "worklet-fail:stretch"]);
  });
});
