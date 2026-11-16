import { describe, expect, it } from "vitest";
import { applyIntent } from "./applyIntent";
import { SimDevice } from "./roomSim";

// ★ A STEM MOVE FROM THE ROOM REDRAWS (operator, 2026-11-16: stems turned on/off or ridden by the
// host "did not propagate to mobile immediately"). The stem cells are drawn from the deck's gain and
// mute state; applying a received stem intent without a refresh left them on the old value until
// something else redrew the bank.
describe("received stem intents", () => {
  it("a stem level or a stem on/off is applied, asks for the guest's stems, and redraws", () => {
    const d = new SimDevice("phone");
    let refreshes = 0;
    d.host.refresh = () => void refreshes++;
    applyIntent({ kind: "stemGain", deck: "A", stem: "drums", value: 0.4 }, d.engine, d.host);
    applyIntent({ kind: "stem", deck: "A", stem: "vocals", on: false }, d.engine, d.host);
    expect(refreshes).toBe(2);
    expect(d.hostCalls.filter((c) => c === "ensureStems:A")).toHaveLength(2);
  });
});
