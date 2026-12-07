import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ANALYSIS_VERSION } from "../htl/analysis";
import { GRID_DURATION_TOLERANCE_S, type GridReuseWhy, mayContributeAnalysis, mayReuseGrid, GRID_DURATION_TOLERANCE_PRECISE_S, toleranceFor, lostSections } from "./gridReuse";

const V = 4;

describe("mayReuseGrid", () => {
  it("reuses a current row whose audio is the length of ours", () => {
    expect(mayReuseGrid({ version: 4, duration: 212 }, 211.6, V)).toEqual({ ok: true, why: "fits" });
  });

  it("absorbs the stored duration's rounding to whole seconds, which is all it should absorb", () => {
    // The row holds Math.round(buffer.duration); a genuine match can differ by up to a second.
    expect(mayReuseGrid({ version: 4, duration: 212 }, 211.51, V).ok).toBe(true);
    expect(mayReuseGrid({ version: 4, duration: 212 }, 212 + GRID_DURATION_TOLERANCE_S + 0.01, V)).toEqual({
      ok: false,
      why: "different-audio",
    });
  });

  it("keeps the version gate — a grid from an older detector is still refused", () => {
    expect(mayReuseGrid({ version: 3, duration: 212 }, 212, V)).toEqual({ ok: false, why: "behind-version" });
    // …and a NEWER one is fine: it is at least as good as what we would produce.
    expect(mayReuseGrid({ version: 5, duration: 212 }, 212, V).ok).toBe(true);
  });

  it("refuses a row it cannot check rather than trusting it", () => {
    // Declining costs one local derive, which re-contributes a row that carries a duration — so
    // the unverifiable case heals instead of persisting.
    expect(mayReuseGrid({ version: 4, duration: null }, 212, V)).toEqual({ ok: false, why: "unknown-duration" });
    expect(mayReuseGrid({ version: 4, duration: 212 }, 0, V)).toEqual({ ok: false, why: "unknown-duration" });
    expect(mayReuseGrid({ version: 4, duration: 212 }, NaN, V)).toEqual({ ok: false, why: "unknown-duration" });
  });

  it("names why, because a load that declined and a load with nothing to reuse are not the same event", () => {
    expect(mayReuseGrid(null, 212, V)).toEqual({ ok: false, why: "no-row" });
  });
});

describe("mayContributeAnalysis", () => {
  it("contributes in every case except the one where the pool is describing other audio", () => {
    expect(mayContributeAnalysis("no-row")).toBe(true); // nobody has analysed this track yet
    expect(mayContributeAnalysis("behind-version")).toBe(true); // THE lazy migration — must not break
    expect(mayContributeAnalysis("unknown-duration")).toBe(true); // replaces an unverifiable row with a verifiable one
    expect(mayContributeAnalysis("fits")).toBe(true); // reused; the caller decides whether anything is new
    expect(mayContributeAnalysis("different-audio")).toBe(false);
  });

  it("is the exact complement of the reuse refusal that has no claim to be right", () => {
    // Stated as a property rather than a list: the ONE refusal that means "these are two different
    // recordings" is the one where overwriting starts a fight the other device answers.
    const all: GridReuseWhy[] = ["fits", "no-row", "behind-version", "unknown-duration", "different-audio"];
    expect(all.filter((w) => !mayContributeAnalysis(w))).toEqual(["different-audio"]);
  });
});

describe("the tolerance was an order of magnitude larger than the failure", () => {
  // THE GUARD'S OWN COMMENT SAID IT: "the failure this exists to stop needs only a few hundred ms
  // to be total" — written directly above a tolerance of TWO SECONDS. A re-upload with a 250 ms
  // leading offset moves the duration by 250 ms, clears a 2 s gate, and displaces every beat by
  // half a beat at 120 bpm. The guard could not catch the case it was written for, for any offset
  // under two seconds, which is the whole realistic range.
  //
  // The 2 s was never about audio — it was about the WRITE rounding to a whole second. Contributions
  // carry millisecond precision now, and a row that has it is held to a tight tolerance. Legacy rows
  // are told apart by the rounding itself: a stored integer is a pre-fix write.
  const V = 3;

  it("★ a precise row disagreeing by 250 ms is REJECTED — this passed before", () => {
    // The exact scenario the guard exists for, at the magnitude its own comment calls total.
    expect(mayReuseGrid({ version: V, duration: 212.34 }, 212.09, V)).toEqual({ ok: false, why: "different-audio" });
  });

  it("a precise row agreeing to within decoder noise is still reused", () => {
    // Decoders differ slightly on the same bytes (priming samples, resampling). Rejecting those
    // would cost a re-derive every load and converge nothing.
    expect(mayReuseGrid({ version: V, duration: 212.34 }, 212.36, V)).toEqual({ ok: true, why: "fits" });
  });

  it("a LEGACY row keeps the old 2 s tolerance — no migration, no cutover", () => {
    // An integer duration is a pre-fix write. It cannot support a tight gate, so it keeps the loose
    // one rather than being refused outright; the pool converges as tracks are re-contributed.
    expect(mayReuseGrid({ version: V, duration: 212 }, 213.4, V)).toEqual({ ok: true, why: "fits" });
    expect(mayReuseGrid({ version: V, duration: 212 }, 214.5, V)).toEqual({ ok: false, why: "different-audio" });
  });

  it("the precise tolerance is well below the error that makes a grid as wrong as it can be", () => {
    // 250 ms is half a beat at 120 bpm. The bound has to sit under that with room, or the constant
    // is decorative — which is exactly what the 2 s was.
    expect(GRID_DURATION_TOLERANCE_PRECISE_S).toBeLessThan(0.25);
    expect(toleranceFor(212.34)).toBe(GRID_DURATION_TOLERANCE_PRECISE_S);
    expect(toleranceFor(212)).toBe(GRID_DURATION_TOLERANCE_S);
  });
});

describe("a third-party lookup row heals the first time anyone plays the track", () => {
  // ★ TWO LANES WRITE ROWS AT THIRD_PARTY_ANALYSIS_VERSION, NOT ONE. usePrefetch's early return
  // after an ISRC hit (thread 9185eef3 named only this one), and queue.ts enrichPoolByIsrc, which
  // asks /api/features about RADIO POOL candidates with `v` set. The server caches the answer, so
  // a row gets written for a track that was never queued, let alone played. The claim that makes
  // the second lane tolerable is that such a row does not survive a play: it has no duration and
  // sits below every detector version, so the load path refuses it, derives, and contributes a
  // measured row that wins the `>=` guard. That claim was prose; this pins it.
  //
  // The constant is read from the server source rather than imported: src and server are
  // separate tsc projects, and the test is about the value production writes.
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const m = readFileSync(`${root}server/db/analysis.ts`, "utf8").match(/export const THIRD_PARTY_ANALYSIS_VERSION = (\d+);/);
  const thirdParty = Number(m?.[1]);

  it("the constant is where this test reads it", () => {
    expect(m, "THIRD_PARTY_ANALYSIS_VERSION moved or changed shape").not.toBeNull();
  });

  it("a lookup row (bpm/key only, no duration) is refused, and the refusal contributes", () => {
    const verdict = mayReuseGrid({ version: thirdParty, duration: null }, 212, ANALYSIS_VERSION);
    expect(verdict.ok).toBe(false);
    expect(mayContributeAnalysis(verdict.why)).toBe(true);
  });

  it("the measured contribution outranks it under the server's `>=` guard", () => {
    // Strictly greater, so the measured row wins outright rather than by a tie.
    expect(ANALYSIS_VERSION).toBeGreaterThan(thirdParty);
  });
});

describe("lostSections — a pooled grid the NaN-bar bug left with no sections", () => {
  it("first beat on ~0 s and no sections: decline it (re-derive, re-contribute)", () => {
    expect(lostSections({ phrases: [], beats: [-0.0019, 0.47] })).toBe(true);
    expect(lostSections({ beats: [0.012, 0.5] })).toBe(true);
  });
  it("a grid WITH sections, or whose first beat is later, is reused as before", () => {
    expect(lostSections({ phrases: [0, 30], beats: [0, 0.5] })).toBe(false);
    expect(lostSections({ phrases: [], beats: [0.4, 0.9] })).toBe(false);
    expect(lostSections(null)).toBe(false);
  });
});
