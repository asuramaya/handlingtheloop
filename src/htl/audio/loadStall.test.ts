import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Deck } from "./Deck";
import { STEM_NAMES, type Stems } from "../stems";
import { STRETCH_WORKLET_SRC } from "./stretchWorklet";

// ★ LOADING ONE DECK MUST NOT STALL THE OTHER (operator, 2026-12-16: "when a song is playing and i
// load another song, there is a brief stutter on the main playing deck"; thread 00a61245). Every
// loadPcm copies a whole track on the main thread and lands it on the audio thread both decks render
// on; measured, the playing deck's render gap went from 11 ms to 14–31 ms in the second each landed.
// These pin the three faults: the old mix re-sent at load start, the new mix sent twice, and the old
// PCM freed on the audio thread.

// Any AudioContext/AudioNode method or property: a callable that returns another such stub.
function stub(): any {
  const t: any = function () {};
  return new Proxy(t, {
    get(o, k) {
      if (k === "then") return undefined;
      if (k === Symbol.toPrimitive) return () => 0;
      if (!(k in o)) o[k] = stub();
      return o[k];
    },
    apply: () => stub(),
    set(o, k, v) { o[k] = v; return true; },
  });
}
const SR = 48000;
function buffer(seconds: number): AudioBuffer {
  const n = SR * seconds;
  const ch = [new Float32Array(n), new Float32Array(n)];
  return { length: n, duration: seconds, numberOfChannels: 2, sampleRate: SR, getChannelData: (c: number) => ch[c] } as unknown as AudioBuffer;
}
function stems(seconds: number): Stems {
  return Object.fromEntries(STEM_NAMES.map((n) => [n, buffer(seconds)])) as unknown as Stems;
}
function rig() {
  const ctx: any = stub();
  ctx.sampleRate = SR;
  ctx.currentTime = 0;
  const deck = new Deck(ctx);
  const posts: { type: string; groups?: number }[] = [];
  const node = {
    connect() {}, disconnect() {},
    port: { onmessage: null, postMessage: (m: { type: string; gL?: unknown[] }) => posts.push({ type: m.type, groups: m.gL?.length }) },
  };
  deck.attachStretchNode(node as unknown as AudioWorkletNode);
  const loads = () => posts.filter((p) => p.type === "loadPcm");
  return { deck, posts, loads };
}

describe("a track load sends the engine each track once", () => {
  it("the load path's up-front clear does not re-send the OLD track (fault 1)", () => {
    const { deck, loads } = rig();
    deck.setBuffer(buffer(2));
    deck.setStems(stems(2));
    const before = loads().length;
    deck.setStems(null, false, undefined, { deferEngine: true });
    expect(loads().length).toBe(before); // nothing posted: setBuffer is about to replace it
    deck.setBuffer(buffer(3));
    expect(loads().length).toBe(before + 1);
    deck.settleEngine(); // the setBuffer paid it
    expect(loads().length).toBe(before + 1);
  });

  it("an aborted load (no setBuffer) settles back to the plain mix", () => {
    const { deck, loads } = rig();
    deck.setBuffer(buffer(2));
    deck.setStems(stems(2));
    const before = loads().length;
    deck.setStems(null, false, undefined, { deferEngine: true });
    deck.settleEngine();
    expect(loads().length).toBe(before + 1);
    expect(loads().at(-1)!.groups).toBe(1); // the mix, not the stems
    deck.settleEngine(); // paid once only
    expect(loads().length).toBe(before + 1);
  });

  it("a load replaced by a newer one leaves the settling to it", () => {
    expect(readFileSync("src/App.tsx", "utf8")).toMatch(/if \(!landed && !stale\(\)\) engine\.deck\(id\)\.settleEngine\(\)/);
  });

  it("a 'no stems' verdict after the load does not send the new track again (fault 2)", () => {
    const { deck, loads } = rig();
    deck.setBuffer(buffer(2));
    const before = loads().length;
    deck.setStems(null);
    deck.setStems(null);
    expect(loads().length).toBe(before);
  });

  it("clearing real stems still hands the engine the mix", () => {
    const { deck, loads } = rig();
    deck.setBuffer(buffer(2));
    deck.setStems(stems(2));
    expect(loads().at(-1)!.groups).toBe(4);
    deck.setStems(null);
    expect(loads().at(-1)!.groups).toBe(1);
  });

  it("a re-attached node gets the mix even though the old node held it", () => {
    const { deck, loads } = rig();
    deck.setBuffer(buffer(2));
    const posts2: string[] = [];
    deck.attachStretchNode({ connect() {}, disconnect() {}, port: { onmessage: null, postMessage: (m: { type: string }) => posts2.push(m.type) } } as unknown as AudioWorkletNode);
    expect(posts2).toContain("loadPcm");
    const before = loads().length;
    deck.setStems(null); // the new node already holds the mix too
    expect(loads().length).toBe(before);
    expect(posts2.filter((t) => t === "loadPcm").length).toBe(1);
  });
});

describe("the stretch worklet gives the old PCM back to the main thread (fault 3)", () => {
  type W = { onMsg: (d: Record<string, unknown>) => void };
  function make() {
    const g = globalThis as Record<string, unknown>;
    g.sampleRate = SR;
    let P: (new (o: unknown) => W) | null = null;
    const sent: { msg: { type: string }; transfer: ArrayBuffer[] }[] = [];
    g.AudioWorkletProcessor = class {
      port = { onmessage: null as unknown, postMessage: (msg: { type: string }, transfer: ArrayBuffer[] = []) => sent.push({ msg, transfer }) };
    };
    g.registerProcessor = (_n: string, c: new (o: unknown) => W) => (P = c);
    new Function(STRETCH_WORKLET_SRC)();
    return { w: new P!({ processorOptions: { deckId: "T" }, numberOfOutputs: 1 }), drops: () => sent.filter((s) => s.msg.type === "drop") };
  }
  const arr = () => new Float32Array(SR);

  it("loadPcm transfers the previous arrays out, never the incoming ones", () => {
    const { w, drops } = make();
    const a = [arr(), arr()];
    w.onMsg({ type: "loadPcm", gL: [a[0]], gR: [a[1]], length: SR, int16: false });
    expect(drops()).toHaveLength(0); // nothing held before
    const b = [arr(), arr()];
    w.onMsg({ type: "loadPcm", gL: [b[0]], gR: [b[1]], length: SR, int16: false });
    expect(drops()).toHaveLength(1);
    expect(new Set(drops()[0].transfer)).toEqual(new Set([a[0].buffer, a[1].buffer]));
  });

  it("an array kept across the swap stays; clear gives the rest back", () => {
    const { w, drops } = make();
    const keep = arr(), old = arr();
    w.onMsg({ type: "loadPcm", gL: [keep], gR: [old], length: SR, int16: false });
    w.onMsg({ type: "loadPcm", gL: [keep], gR: [keep], length: SR, int16: false });
    expect(drops()[0].transfer).toEqual([old.buffer]);
    w.onMsg({ type: "clear" });
    expect(drops()[1].transfer).toEqual([keep.buffer]);
  });
});
