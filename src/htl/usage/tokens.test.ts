// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetPlayTokens, prefetchPlayToken, sendUsage } from "./index";

const V = "dQw4w9WgXcQ";
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("play tokens follow the listener", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    forgetPlayTokens();
  });

  it("a usage post rejected for its token drops the cache, so the next flush fetches a fresh one", async () => {
    let listener = "alice"; // whoever the cookie says is signed in right now
    const sent: string[] = [];
    let tokenFetches = 0;
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      if (url === "/api/usage/token") {
        tokenFetches++;
        return new Response(JSON.stringify({ token: `tok-${listener}`, required: true }));
      }
      const { events } = JSON.parse(init.body) as { events: { token?: string }[] };
      const bad = events.filter((e) => e.token !== `tok-${listener}`).length;
      events.forEach((e) => sent.push(e.token ?? "none"));
      return new Response(JSON.stringify({ ok: true, rejected: bad ? { token: bad } : {} }));
    });

    await prefetchPlayToken(V);
    const delta = { playId: "p1", videoId: V, seconds: 30 } as unknown as Parameters<typeof sendUsage>[0][number];
    sendUsage([delta]);
    await tick(); await tick(); await tick();
    expect(sent).toEqual(["tok-alice"]);

    listener = "bob"; // another tab signed in as someone else
    sendUsage([delta]);
    await tick(); await tick(); await tick();
    expect(sent.at(-1)).toBe("tok-alice"); // this one is lost: the server says why …

    sendUsage([delta]); // … and the next flush asks for a token again
    for (let i = 0; i < 6; i++) await tick();
    expect(tokenFetches).toBe(2);
    expect(sent.at(-1)).toBe("tok-bob");
  });
});
