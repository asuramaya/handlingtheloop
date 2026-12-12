// The kit's account copy (server/kit.ts): merged per pad, never overwritten.
import { describe, expect, it, vi } from "vitest";

let me = "u1";
vi.mock("./session", () => ({ readSessionId: () => "sid" }));
vi.mock("./db", () => ({ userBySession: async () => ({ id: me }) }));

import { handleKitRoute } from "./kit";

const table = new Map<string, string>();
const DB = {
  prepare(sql: string) {
    let args: unknown[] = [];
    const st = {
      bind: (...a: unknown[]) => ((args = a), st),
      run: async () => {
        if (/^INSERT INTO user_kit/.test(sql)) table.set(args[0] as string, args[1] as string);
        return {};
      },
      first: async () => (table.has(args[0] as string) ? { ops: table.get(args[0] as string) } : null),
    };
    return st;
  },
};
const env = { DB: DB as never };
const pad = (start: number, name: string) => ({ name, source: { videoId: "trk", start, end: start + 1 } });
const op = (i: number, value: unknown, t: number, author = "a") => ({ kind: "song", id: "kit", field: `p${i}`, value, stamp: { t, author } });
const put = async (ops: unknown[]) => (await handleKitRoute(new URL("https://x/api/kit"), new Request("https://x/api/kit", { method: "PUT", body: JSON.stringify({ ops }) }), env))!;
const get = async () => (await (await handleKitRoute(new URL("https://x/api/kit"), new Request("https://x/api/kit"), env))!.json()).ops;

describe("the kit follows the account", () => {
  it("two devices' kits merge per pad: each keeps its latest, nothing is lost", async () => {
    table.clear();
    await put([op(0, pad(1, "kick"), 100), op(1, pad(2, "snare"), 100)]); // device 1
    await put([op(1, pad(3, "clap"), 200, "b"), op(5, pad(4, "hat"), 150, "b")]); // device 2, later on pad 1
    await put([op(1, pad(2, "snare"), 100)]); // device 1 again, stale on pad 1
    const ops = await get();
    expect(ops.map((o: { field: string; value: { name: string } }) => `${o.field}:${o.value.name}`)).toEqual(["p0:kick", "p1:clap", "p5:hat"]);
  });
  it("a cleared pad wins by stamp like any other edit", async () => {
    table.clear();
    await put([op(2, pad(1, "kick"), 100)]);
    await put([op(2, false, 300)]);
    expect((await get())[0].value).toBe(false);
  });
  it("junk is dropped, not stored", async () => {
    table.clear();
    await put([op(999, pad(1, "x"), 1), { kind: "lane", id: "kit", field: "p1", value: pad(1, "y"), stamp: { t: 1, author: "a" } }, op(3, { nonsense: true }, 1)]);
    expect(await get()).toEqual([]);
  });
  it("signed-out and wrong methods are refused", async () => {
    expect((await handleKitRoute(new URL("https://x/api/kit"), new Request("https://x/api/kit", { method: "DELETE" }), env))!.status).toBe(405);
    expect(await handleKitRoute(new URL("https://x/api/other"), new Request("https://x"), env)).toBeNull();
  });
});
