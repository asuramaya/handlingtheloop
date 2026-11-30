import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addVocalsWaiter, waitForNeuralVocals, type Waiter } from "./client";

// The wait for a vocal stem asks whether one is actually ON ITS WAY, not whether the setting is on
// (operator, 2026-11-19, on a phone: "no lyrics waiting for stems but there were no stems" — it sat
// out a four-minute timeout for a stem a phone never makes).
describe("waiting for the vocal stem", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const deck = (pcm: () => Float32Array | null) => ({ vocalPcm: async () => pcm() }) as unknown as Waiter["deck"];

  it("nothing on its way: gives up within seconds and never says it is waiting", async () => {
    const status: (string | null)[] = [];
    const off = addVocalsWaiter("vidNONE", { deck: deck(() => null), stale: () => false, stemsComing: () => false });
    const p = waitForNeuralVocals("vidNONE", (m) => status.push(m));
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(p).resolves.toBeNull();
    expect(status.filter(Boolean)).toEqual([]);
    off();
  });

  it("a stem downloading: waits for it, says so, and takes it when it lands", async () => {
    let coming = true;
    let pcm: Float32Array | null = null;
    const status: (string | null)[] = [];
    const off = addVocalsWaiter("vidDL", { deck: deck(() => pcm), stale: () => false, stemsComing: () => coming });
    const p = waitForNeuralVocals("vidDL", (m) => status.push(m));
    await vi.advanceTimersByTimeAsync(30_000); // well past the no-stem grace
    expect(status).toContain("lyrics — waiting for the vocal stem…");
    pcm = new Float32Array(20_000);
    coming = false;
    await vi.advanceTimersByTimeAsync(2_000);
    const got = await p;
    expect(got?.length).toBe(20_000);
    expect(status[status.length - 1]).toBeNull(); // the waiting message is cleared
    off();
  });

  it("a stem that stops coming (the download failed): gives up a few seconds later", async () => {
    let coming = true;
    const off = addVocalsWaiter("vidFAIL", { deck: deck(() => null), stale: () => false, stemsComing: () => coming });
    const p = waitForNeuralVocals("vidFAIL");
    await vi.advanceTimersByTimeAsync(20_000);
    coming = false;
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(p).resolves.toBeNull();
    off();
  });
});
