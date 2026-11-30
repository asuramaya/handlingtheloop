import { describe, expect, it } from "vitest";
import { decide, evidence, type IdCandidate, type IdHint } from "./consensus";

const hint: IdHint = { title: "One More Time", artist: "Daft Punk", duration: 320 };
const c = (o: Partial<IdCandidate>): IdCandidate => ({
  source: "deezer", isrc: "GBDUW0000059", mbid: null, title: "One More Time", artist: "Daft Punk", duration: 320, ...o,
});

describe("evidence", () => {
  it("trusts a close name match from a catalogue, scaled by the catalogue", () => {
    expect(evidence(hint, c({}))).toBeGreaterThan(0.8);
    expect(evidence(hint, c({ source: "musicbrainz" }))).toBeLessThan(evidence(hint, c({})));
  });
  it("halves a variant the upload did not ask for", () => {
    expect(evidence(hint, c({ title: "One More Time (Live)" }))).toBeLessThan(0.5);
  });
  it("reads an 'Artists - Title w/ guests' upload title the way the catalogue names it", () => {
    // Measured on the production queue: 0.37 against the right recording before this reading.
    const h = { title: "Bruno Mars, Anderson .Paak, Silk Sonic - After Last Night w/ Thundercat & Bootsy [Official Audio]", artist: "Bruno Mars", duration: 250 };
    const right = c({ isrc: "USAT22103103", title: "After Last Night (with Thundercat & Bootsy Collins)", artist: "Bruno Mars", duration: 249 });
    expect(evidence(h, right)).toBeGreaterThan(0.6);
    expect(evidence(h, c({ isrc: "USAT22103103", title: "Leave The Door Open", artist: "Bruno Mars", duration: 242 }))).toBeLessThan(0.45);
  });
  it("does not strip a bare 'with' that is part of the title", () => {
    const h = { title: "Stay With Me", artist: "Sam Smith", duration: 172 };
    expect(evidence(h, c({ title: "Stay", artist: "Sam Smith", duration: 172 }))).toBeLessThan(evidence(h, c({ title: "Stay With Me", artist: "Sam Smith", duration: 172 })));
  });
  it("takes AcoustID's acoustic score as the base", () => {
    expect(evidence(hint, c({ source: "acoustid", sourceScore: 0.95 }))).toBeGreaterThan(0.9);
    expect(evidence(hint, c({ source: "acoustid", sourceScore: 0.3 }))).toBeLessThan(0.35);
  });
});

describe("version qualifiers and lengths", () => {
  it("discounts a candidate with a qualifier the upload lacks, not one it shares or a credit", () => {
    const h = { title: "Closer", artist: "Nine Inch Nails", duration: 373 };
    expect(evidence(h, c({ title: "Closer (Deviation)", artist: "Nine Inch Nails", duration: 375 }))).toBeLessThan(
      evidence(h, c({ title: "Closer", artist: "Nine Inch Nails", duration: 373 })) * 0.8,
    );
    expect(evidence({ ...h, title: "Closer (Deviation)" }, c({ title: "Closer (Deviation)", artist: "Nine Inch Nails", duration: 375 }))).toBeGreaterThan(0.8);
    expect(evidence(h, c({ title: "Closer (feat. Someone)", artist: "Nine Inch Nails", duration: 373 }))).toBeGreaterThan(0.6);
  });
  it("lets a music video run a little long, never short or much long", async () => {
    const { lengthFits } = await import("./consensus");
    expect(lengthFits(164, 153)).toBe(true); // intro + outro
    expect(lengthFits(321, 320)).toBe(true);
    expect(lengthFits(210, 240)).toBe(false); // an edit
    expect(lengthFits(400, 240)).toBe(false); // an extended mix
  });
});

describe("decide", () => {
  it("accepts when two catalogues name the same ISRC and the lengths agree", () => {
    const v = decide(hint, [c({ source: "deezer" }), c({ source: "musicbrainz", duration: 321 })]);
    expect(v.decision).toBe("isrc");
    expect(v.chosen?.isrc).toBe("GBDUW0000059");
    expect(v.chosen?.sources).toEqual(["deezer", "musicbrainz"]);
  });
  it("sends a single name search to review, however good", () => {
    expect(decide(hint, [c({})]).decision).toBe("review");
  });
  it("accepts a strong AcoustID match on its own", () => {
    expect(decide(hint, [c({ source: "acoustid", sourceScore: 0.97 })]).decision).toBe("isrc");
  });
  it("counts one catalogue repeating itself once", () => {
    expect(decide(hint, [c({}), c({ ref: "2" }), c({ ref: "3" })]).decision).toBe("review");
  });
  it("refuses when the agreed recording is a different length (a radio edit, an extended mix)", () => {
    const v = decide(hint, [c({ duration: 240 }), c({ source: "musicbrainz", duration: 241 })]);
    expect(v.decision).toBe("review");
    expect(v.chosen?.durationAgrees).toBe(false);
  });
  it("calls two well-supported ISRCs a conflict for a human", () => {
    const v = decide(hint, [
      c({ source: "deezer" }),
      c({ source: "musicbrainz" }),
      c({ source: "tidal", isrc: "FRZ110000001" }),
      c({ source: "acoustid", isrc: "FRZ110000001", sourceScore: 0.9 }),
    ]);
    expect(v.decision).toBe("review");
    expect(v.groups.map((g) => g.isrc)).toContain("FRZ110000001");
  });
  it("does not let a corroborated re-release of a different length contest the match", () => {
    const v = decide(hint, [
      c({ source: "deezer" }),
      c({ source: "musicbrainz", duration: 321 }),
      c({ source: "deezer", isrc: "GBDUW0300006", title: "One More Time (Unplugged)", duration: 220 }),
      c({ source: "musicbrainz", isrc: "GBDUW0300006", title: "One More Time (Unplugged)", duration: 221 }),
    ]);
    expect(v.decision).toBe("isrc");
    expect(v.chosen?.isrc).toBe("GBDUW0000059");
  });

  it("says none when nothing fits and ignores candidates without a valid ISRC", () => {
    expect(decide(hint, [c({ title: "Something Else", artist: "Nobody" })]).decision).toBe("none");
    expect(decide(hint, [c({ isrc: "not-an-isrc" })])).toEqual({ decision: "none", chosen: null, groups: [] });
  });
});
