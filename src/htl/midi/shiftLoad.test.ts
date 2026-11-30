import { afterEach, describe, expect, it, vi } from "vitest";
import { MidiEngine } from "./MidiEngine";
import type { MidiEvent } from "./types";

// Operator, 2026-11-18: "make shift + load a/b take you to the song on deck, jump to it basically".
// LOAD A / B (0x96 0x46 / 0x47) still load; SHIFT + LOAD arrives as a load event with shift set,
// which App turns into "open the library on that deck's track" instead of a load. The FLX4 may send
// the shifted LOAD on its own note (0x58 / 0x59, the DDJ-400 family's layout) or the plain note
// with SHIFT held; both are read the same. Drives the real MidiEngine through a fake "DDJ-FLX4" port.

const live: MidiEngine[] = [];
afterEach(() => {
  for (const e of live.splice(0)) e.stop();
  vi.unstubAllGlobals();
});

async function flx() {
  const events: MidiEvent[] = [];
  const input = { name: "DDJ-FLX4", id: "in", state: "connected", onmidimessage: null as null | ((e: { data: Uint8Array }) => void) };
  const access = { inputs: new Map([["in", input]]), outputs: new Map(), onstatechange: null };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { requestMIDIAccess: async () => access });
  const engine = new MidiEngine({ onEvent: (e) => events.push(e), onStatus: () => {}, getLearn: () => ({}) });
  live.push(engine);
  await engine.start();
  const send = (...bytes: number[]) => input.onmidimessage!({ data: new Uint8Array(bytes) });
  const loads = () => events.filter((e) => e.type === "load");
  return { send, loads };
}

describe("FLX4 LOAD and SHIFT + LOAD", () => {
  it("LOAD A / LOAD B load (no shift)", async () => {
    const { send, loads } = await flx();
    send(0x96, 0x46, 0x7f);
    send(0x96, 0x46, 0x00);
    send(0x96, 0x47, 0x7f);
    expect(loads()).toEqual([{ type: "load", deck: "A" }, { type: "load", deck: "B" }]);
  });

  it("the hardware-shifted LOAD notes (0x58 / 0x59) are SHIFT + LOAD A / B", async () => {
    const { send, loads } = await flx();
    send(0x96, 0x58, 0x7f);
    send(0x96, 0x59, 0x7f);
    expect(loads()).toEqual([{ type: "load", deck: "A", shift: true }, { type: "load", deck: "B", shift: true }]);
  });

  it("a plain LOAD with either deck's SHIFT held is SHIFT + LOAD too", async () => {
    const { send, loads } = await flx();
    send(0x91, 0x3f, 0x7f); // deck B's SHIFT down
    send(0x96, 0x46, 0x7f); // LOAD A
    send(0x91, 0x3f, 0x00); // SHIFT up
    send(0x96, 0x46, 0x7f); // LOAD A again: a plain load
    expect(loads()).toEqual([{ type: "load", deck: "A", shift: true }, { type: "load", deck: "A" }]);
  });
});
