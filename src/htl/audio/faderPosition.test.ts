import { describe, expect, it } from "vitest";
import { FxRack, type FxDevice } from "./Fx";

// WHERE THE CHANNEL FADER SITS (operator, 2026-11-18: "if i 0 trim it would mute the track and the
// tails of effects, but if i 0 fade a or fade b it would mute the input and leave the tail").
// The fader is in the rack after the EQ and before the effects that ring, so closing it starts their
// tails instead of cutting them; trim stays after the rack and cuts everything. Stub nodes record
// edges; the questions are about ORDER and reachability, not audio.

class StubNode {
  edges: StubNode[] = [];
  get context() {
    return ctx;
  }
  constructor(readonly label: string) {}
  connect(to: StubNode) {
    this.edges.push(to);
    return to;
  }
  /** Like Web Audio: with a destination, drop only that edge. */
  disconnect(to?: StubNode) {
    this.edges = to ? this.edges.filter((e) => e !== to) : [];
  }
}
let n = 0;
const ctx = { createGain: () => new StubNode(`g${n++}`) } as unknown as AudioContext;

function reaches(from: StubNode, to: StubNode, seen = new Set<StubNode>()): boolean {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return from.edges.some((e) => reaches(e, to, seen));
}
/** Does every path from `from` to `to` pass through `via`? */
function onlyVia(from: StubNode, via: StubNode, to: StubNode, seen = new Set<StubNode>()): boolean {
  if (from === via) return true;
  if (from === to) return false;
  if (seen.has(from)) return true;
  seen.add(from);
  return from.edges.every((e) => onlyVia(e, via, to, seen));
}

function dev(kind: string): FxDevice {
  const input = new StubNode(`${kind}.in`);
  const output = new StubNode(`${kind}.out`);
  input.connect(output);
  return { kind, input, output, degraded: false, bypassed: false, setBypass() {}, reset() {}, resetParams() {}, snapshotParams: () => ({}), setParam() {}, getParam: () => 0, paramDefault: () => 0, dispose() {} } as unknown as FxDevice;
}

describe("channel fader position", () => {
  it("sits after the EQ and before a delay: the delay's tail is downstream of the fader", () => {
    const rack = new FxRack(ctx);
    const eq = dev("eq");
    const delay = dev("delay");
    rack.add(eq);
    rack.add(delay);
    const fader = rack.fader as unknown as StubNode;
    const out = rack.output as unknown as StubNode;
    const input = rack.input as unknown as StubNode;
    expect(reaches(input, out)).toBe(true);
    // the track reaches the output only through the fader
    expect(onlyVia(input, fader, out)).toBe(true);
    // the EQ is before it, the delay after it
    expect(reaches(eq.output as unknown as StubNode, fader)).toBe(true);
    expect(reaches(fader, delay.input as unknown as StubNode)).toBe(true);
    expect(reaches(delay.output as unknown as StubNode, fader)).toBe(false);
  });

  it("the pre-fader point is before the fader and keeps an outside edge (the cue) across rebuilds", () => {
    const rack = new FxRack(ctx);
    rack.add(dev("eq"));
    const pre = rack.preFader as unknown as StubNode;
    const cue = new StubNode("cue");
    pre.connect(cue);
    rack.add(dev("reverb")); // a rebuild
    expect(pre.edges).toContain(cue);
    expect(reaches(pre, rack.fader as unknown as StubNode)).toBe(true);
  });

  it("injected voices (scratch, sampler pads) go through the fader too", () => {
    const rack = new FxRack(ctx);
    rack.add(dev("eq"));
    rack.add(dev("delay"));
    expect(onlyVia(rack.inject as unknown as StubNode, rack.fader as unknown as StubNode, rack.output as unknown as StubNode)).toBe(true);
  });

  it("with no EQ in the master chain the fader sits at its head", () => {
    const rack = new FxRack(ctx);
    const delay = dev("delay");
    rack.add(delay);
    expect(reaches(rack.fader as unknown as StubNode, delay.input as unknown as StubNode)).toBe(true);
    expect(onlyVia(rack.input as unknown as StubNode, rack.fader as unknown as StubNode, rack.output as unknown as StubNode)).toBe(true);
  });
});
