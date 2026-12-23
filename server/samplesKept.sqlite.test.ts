// A recorded set keeps its sounds: removing a clip a set plays leaves its audio (server/samples.ts). Real schema.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addUser, sqliteD1 } from "./testing/sqliteD1";

vi.mock("./session", () => ({ readSessionId: () => "sid" }));
vi.mock("./db", () => ({ userBySession: async () => ({ id: "me" }) }));
import { handleSampleRoute } from "./samples";

const T = 1000;
let d1: ReturnType<typeof sqliteD1>;
let blobs: Map<string, string>;
let broken = false;
const AUDIO = {
  get: async (k: string) => {
    if (broken) throw new Error("r2 down");
    return blobs.has(k) ? { body: new Blob([blobs.get(k)!]).stream(), size: 1 } : null;
  },
  put: async (k: string) => void blobs.set(k, "audio"),
  delete: async (k: string) => void blobs.delete(k),
};
const call = (path: string, method: string, body?: BodyInit) =>
  handleSampleRoute(new URL(`https://x${path}`), new Request("https://x", { method, body }), { DB: d1 as never, AUDIO: AUDIO as never });
const clip = (id: string, pad: string) => {
  d1.raw.prepare("INSERT INTO user_samples (id, user_id, pad, name, r2_key, created_at) VALUES (?, 'me', ?, 'n', ?, ?)").run(id, pad, `samples/me/${id}`, T);
  blobs.set(`samples/me/${id}`, "audio");
};
const set = (id: string, host: string, at: number, log: unknown) => {
  d1.raw.prepare("INSERT INTO sets (id, host_id, status, created_at) VALUES (?, ?, 'draft', ?)").run(id, host, at);
  blobs.set(`sets/${id}.json`, JSON.stringify({ log }));
};
const pads = () => (d1.raw.prepare("SELECT id, pad FROM user_samples ORDER BY id").all() as { id: string; pad: string }[]).map((r) => `${r.id}@${r.pad}`);

beforeEach(() => {
  d1 = sqliteD1();
  blobs = new Map();
  broken = false;
  for (const u of ["me", "other"]) addUser(d1.raw, u);
});

describe("removing a clip", () => {
  it("erases one no set plays", async () => {
    clip("horn", "g0");
    set("s1", "me", T + 1, [{ m: { intent: { sampleId: "siren" } } }]);
    expect(await (await call("/api/samples/horn", "DELETE"))!.json()).toEqual({ ok: true });
    expect(blobs.has("samples/me/horn")).toBe(false);
    expect(pads()).toEqual([]);
  });
  it("keeps one an old set pressed, off its slot", async () => {
    clip("horn", "g0");
    set("s1", "me", T + 1, [{ m: { intent: { sampleId: "horn" } } }]);
    expect(await (await call("/api/samples/horn", "DELETE"))!.json()).toEqual({ ok: true, kept: true });
    expect(blobs.has("samples/me/horn")).toBe(true);
    expect(pads()).toEqual(["horn@c:horn"]);
  });
  it("keeps one on the pads of another host's set", async () => {
    clip("horn", "c:horn");
    set("s1", "other", T + 1, [{ m: { snapshot: { videoId: "clip:horn" } } }]);
    await call("/api/samples/horn", "DELETE");
    expect(blobs.has("samples/me/horn")).toBe(true);
  });
  it("keeps it when the sets can't be read", async () => {
    clip("horn", "g0");
    set("s1", "me", T + 1, []);
    broken = true;
    await call("/api/samples/horn", "DELETE");
    expect(blobs.has("samples/me/horn")).toBe(true);
  });
  it("uploading over its slot keeps it too, and the new one takes the slot", async () => {
    clip("horn", "g0");
    set("s1", "me", T + 1, [{ m: { intent: { sampleId: "horn" } } }]);
    const r = await call("/api/samples?pad=g0&name=new&durationMs=500", "POST", "bytes");
    const { id } = (await r!.json()) as { id: string };
    expect(pads().sort()).toEqual([`${id}@g0`, "horn@c:horn"].sort());
    expect(blobs.has("samples/me/horn")).toBe(true);
  });
});
