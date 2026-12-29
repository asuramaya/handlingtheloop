// Who may fetch a clip's bytes, and the clip library upload (server/samples.ts).
import { beforeEach, describe, expect, it, vi } from "vitest";

let me = "u-guest";
vi.mock("./session", () => ({ readSessionId: () => "sid" }));
vi.mock("./db", () => ({ userBySession: async () => (me ? { id: me } : null) }));
const sets: Record<string, { id: string; hostId: string; status: string }> = {};
vi.mock("./db/sets", () => ({ ensureSetsTable: async () => {}, getSet: async (_db: unknown, id: string) => sets[id] ?? null }));
vi.mock("./db/rooms", () => ({ inviteOwner: async (_db: unknown, code: string) => (code === "INV" ? "u-host" : null) }));
vi.mock("./db/identity", () => ({ ensureIdentityColumns: async () => {}, userByHandle: async (_db: unknown, h: string) => (h === "host" ? { id: "u-host" } : null) }));

let blocked = false;
vi.mock("./db/social", () => ({ relationship: async () => ({ blocking: false, blockedBy: blocked }) }));

import { handleSampleRoute, MAX_CLIPS } from "./samples";

type Row = { id: string; user_id: string; pad: string; name: string; r2_key: string; content_type: string; duration_ms: number; bytes: number; created_at: number };
let rows: Row[] = [];
const fakeDb = {
  prepare(sql: string) {
    let args: unknown[] = [];
    const stmt = {
      bind: (...a: unknown[]) => ((args = a), stmt),
      run: async () => {
        if (/^INSERT/.test(sql)) {
          const [id, user_id, pad, name, r2_key, content_type, duration_ms, bytes, created_at] = args as never[];
          rows.push({ id, user_id, pad, name, r2_key, content_type, duration_ms, bytes, created_at });
        }
        if (/^UPDATE user_samples SET pad/.test(sql)) rows = rows.map((r) => (r.id === args[1] && r.user_id === args[2] ? { ...r, pad: args[0] as string } : r));
        if (/^DELETE FROM user_samples WHERE user_id = \? AND pad/.test(sql)) rows = rows.filter((r) => !(r.user_id === args[0] && r.pad === args[1]));
        return {};
      },
      first: async () => {
        if (/COUNT\(\*\)/.test(sql)) return { n: rows.filter((r) => r.user_id === args[0]).length };
        if (/WHERE id = \? AND user_id/.test(sql)) return rows.find((r) => r.id === args[0] && r.user_id === args[1]) ?? null;
        if (/WHERE id = \?/.test(sql)) return rows.find((r) => r.id === args[0]) ?? null;
        if (/WHERE user_id = \? AND pad/.test(sql)) return rows.find((r) => r.user_id === args[0] && r.pad === args[1]) ?? null;
        return null;
      },
      all: async () => ({ results: rows.filter((r) => r.user_id === args[0]) }),
    };
    return stmt;
  },
};
// Rooms: home:<host> → its joined member accounts.
const rooms: Record<string, string[]> = { "u-host": ["u-guest", "u-guest2"] };
const onAir: Record<string, string[]> = {}; // home:<host> → the clips its public board names
const ROOM = {
  idFromName: (n: string) => n,
  get: (id: unknown) => ({
    fetch: async (req: Request) => {
      const host = String(id).replace("home:", "");
      const at = new URL(req.url);
      if (at.pathname === "/internal/plays-clip") return new Response(JSON.stringify({ plays: (onAir[host] ?? []).includes(at.searchParams.get("id") ?? "") }));
      const acct = new URL(req.url).searchParams.get("acct") ?? "";
      return new Response(JSON.stringify({ member: (rooms[host] ?? []).includes(acct) }));
    },
  }),
};
const logs: Record<string, string> = {};
const AUDIO = { get: async (k: string) => ({ body: new Blob([logs[k] ?? "x"]).stream(), size: 1 }), put: async () => {}, delete: async () => {} };
const env = { DB: fakeDb as never, AUDIO, ROOM };
const audio = (id: string, q = "") => handleSampleRoute(new URL(`https://x/api/samples/${id}/audio${q}`), new Request("https://x"), env);

beforeEach(() => {
  rows = [];
  me = "u-guest";
});

const clip = (id: string, owner: string): Row => ({ id, user_id: owner, pad: `c:${id}`, name: "c", r2_key: `samples/${owner}/${id}`, content_type: "audio/wav", duration_ms: 1000, bytes: 1, created_at: 0 });

describe("clip audio: who may fetch it", () => {
  it("a guest's clip is readable by another guest of the same room, named by jam or invite", async () => {
    rows.push(clip("c1", "u-guest"));
    me = "u-guest2";
    expect((await audio("c1", "?jam=host"))!.status).toBe(200);
    expect((await audio("c1", "?join=INV"))!.status).toBe(200);
  });
  it("and by the host, from their own room", async () => {
    rows.push(clip("c1", "u-guest"));
    me = "u-host";
    expect((await audio("c1"))!.status).toBe(200);
  });
  it("not by someone outside the room, whatever room they name", async () => {
    rows.push(clip("c1", "u-guest"));
    me = "u-stranger";
    expect((await audio("c1", "?jam=host"))!.status).toBe(403);
    expect((await audio("c1"))!.status).toBe(403);
  });
  it("the old rule holds: a guest reads the host's clip", async () => {
    rows.push(clip("c1", "u-host"));
    expect((await audio("c1"))!.status).toBe(200);
  });
});

describe("library clips", () => {
  const post = (q: string) => handleSampleRoute(new URL(`https://x/api/samples?${q}`), new Request("https://x", { method: "POST", body: new Uint8Array([1, 2, 3]) }), env);
  it("upload without a pad, and never replace one another", async () => {
    const a = await (await post("clip=1&name=a&durationMs=500"))!.json();
    const b = await (await post("clip=1&name=b&durationMs=500"))!.json();
    expect(a.pad).toBe(`c:${a.id}`);
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  });
  it("are capped", async () => {
    for (let i = 0; i < MAX_CLIPS; i++) rows.push(clip(`k${i}`, me));
    expect((await post("clip=1&name=a&durationMs=500"))!.status).toBe(409);
  });
});

describe("GLBL slots become library clips", () => {
  it("PATCH turns the owner's g<n> row into c:<id>; not someone else's", async () => {
    rows.push({ ...clip("c1", "u-guest"), pad: "g3" });
    const patch = (id: string) => handleSampleRoute(new URL(`https://x/api/samples/${id}`), new Request("https://x", { method: "PATCH" }), env);
    me = "u-stranger";
    expect((await patch("c1"))!.status).toBe(404);
    me = "u-guest";
    expect((await (await patch("c1"))!.json()).pad).toBe("c:c1");
    expect(rows[0].pad).toBe("c:c1");
  });
});

describe("a live broadcast's clips: its listeners may fetch them (operator, 2026-12-25)", () => {
  beforeEach(() => {
    blocked = false;
    rows.push(clip("clip-one", "u-host"), clip("clip-two", "u-host"), clip("clip-guest", "u-guest"));
    onAir["u-host"] = ["clip-one", "clip-guest"];
  });
  it("signed in or not, whoever's clip it is", async () => {
    for (const who of ["", "u-stranger"]) {
      me = who;
      expect((await audio("clip-one", "?room=host"))!.status).toBe(200);
      expect((await audio("clip-guest", "?room=host"))!.status).toBe(200);
    }
  });
  it("only what the board has on it, and nothing once the broadcast is over", async () => {
    me = "";
    expect((await audio("clip-two", "?room=host"))!.status).toBe(401);
    expect((await audio("clip-one", "?room=nobody"))!.status).toBe(401);
    onAir["u-host"] = [];
    expect((await audio("clip-one", "?room=host"))!.status).toBe(401);
  });
  it("not someone the host blocked", async () => {
    me = "u-stranger";
    blocked = true;
    expect((await audio("clip-one", "?room=host"))!.status).toBe(403);
  });
  it("and the audio only", async () => {
    me = "";
    const del = await handleSampleRoute(new URL("https://x/api/samples/clip-one?room=host"), new Request("https://x", { method: "DELETE" }), env);
    expect(del!.status).toBe(401);
  });
});

describe("a published set's clips: its viewers may fetch them", () => {
  const SET = "e7ec7000-aaaa";
  beforeEach(() => {
    rows.push(clip("clip-one", "u-host"), clip("clip-two", "u-host"));
    sets[SET] = { id: SET, hostId: "u-host", status: "published" };
    logs[`sets/${SET}.json`] = JSON.stringify({ log: [{ m: { snapshot: { source: { videoId: "clip:clip-one" } } } }] });
  });
  it("signed in or not", async () => {
    me = "u-stranger";
    expect((await audio("clip-one", `?set=${SET}`))!.status).toBe(200);
    me = "";
    expect((await audio("clip-one", `?set=${SET}`))!.status).toBe(200);
  });
  it("only the clips that set plays", async () => {
    me = "u-stranger";
    expect((await audio("clip-two", `?set=${SET}`))!.status).toBe(403);
    me = "";
    expect((await audio("clip-two", `?set=${SET}`))!.status).toBe(401);
  });
  it("an older set's GLBL pad press opens its clip too", async () => {
    logs[`sets/${SET}.json`] = JSON.stringify({ log: [{ m: { t: "intent", intent: { kind: "sample", pad: 0, sampleId: "clip-one" } } }] });
    me = "";
    expect((await audio("clip-one", `?set=${SET}`))!.status).toBe(200);
    expect((await audio("clip-two", `?set=${SET}`))!.status).toBe(401);
  });
  it("a draft opens them to nobody but its host", async () => {
    sets[SET].status = "draft";
    rows.push(clip("clip-guest", "u-guest2"));
    logs[`sets/${SET}.json`] = '"clip:clip-one" "clip:clip-guest"';
    me = "u-stranger";
    expect((await audio("clip-one", `?set=${SET}`))!.status).toBe(403);
    me = "u-host";
    expect((await audio("clip-guest", `?set=${SET}`))!.status).toBe(200);
  });
  it("and it opens the audio only: no delete, no list", async () => {
    me = "";
    const u = (p: string) => new URL(`https://x${p}?set=${SET}`);
    expect((await handleSampleRoute(u("/api/samples/clip-one"), new Request("https://x", { method: "DELETE" }), env))!.status).toBe(401);
    expect((await handleSampleRoute(u("/api/samples/clip-one/audio"), new Request("https://x", { method: "DELETE" }), env))!.status).toBe(401);
    expect((await handleSampleRoute(u("/api/samples"), new Request("https://x"), env))!.status).toBe(401);
  });
});
