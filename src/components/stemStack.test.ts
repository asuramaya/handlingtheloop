import { describe, expect, it } from "vitest";
import { litFirst } from "./stemStack";

describe("the stems a pad plays sit on the centre line", () => {
  const L = (n: string, alpha: number) => ({ n, alpha });
  it("lit layers come first, each group keeping the stack's order", () => {
    const got = litFirst([L("drums", 0.16), L("bass", 0.16), L("vocals", 1), L("other", 0.16)]);
    expect(got.map((l) => l.n)).toEqual(["vocals", "drums", "bass", "other"]);
    const two = litFirst([L("drums", 0.16), L("bass", 1), L("vocals", 0.16), L("other", 1)]);
    expect(two.map((l) => l.n)).toEqual(["bass", "other", "drums", "vocals"]);
  });
  it("the whole mix (all lit) keeps the plain order", () => {
    const all = ["drums", "bass", "vocals", "other"].map((n) => L(n, 1));
    expect(litFirst(all).map((l) => l.n)).toEqual(["drums", "bass", "vocals", "other"]);
  });
});
