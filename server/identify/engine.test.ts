import { describe, expect, it } from "vitest";
import { corroboratedIsrc, identifyTrack } from "./engine";
import type { IdSource, IdVerdict } from "./consensus";

// Recorded-shape responses (trimmed from real MusicBrainz / Deezer answers).
function fakeFetch(routes: [RegExp, unknown][]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const [re, body] of routes) if (re.test(url)) return new Response(JSON.stringify(body), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

const deezerSearch = {
  data: [
    { id: 3135553, title: "One More Time", isrc: "GBDUW0000053", duration: 320, artist: { name: "Daft Punk" }, album: { id: 302127, title: "Discovery" } },
    { id: 999, title: "One More Time (Live)", isrc: "GBDUW0000099", duration: 400, artist: { name: "Daft Punk" }, album: { id: 1, title: "Alive" } },
  ],
};
const deezerAlbum = { label: "Daft Life Ltd./ADA France", release_date: "2001-03-07" };
const mbIsrc = {
  isrc: "GBDUW0000053",
  recordings: [{ id: "11111111-2222-3333-4444-555555555555", title: "One More Time", length: 320000, "artist-credit": [{ name: "Daft Punk" }], releases: [{ title: "Discovery", date: "2001-03-12" }] }],
};
const mbSearch = { recordings: [{ id: "11111111-2222-3333-4444-555555555555", title: "One More Time", length: 320000, "artist-credit": [{ name: "Daft Punk" }] }] };
const mbRecording = { title: "One More Time", length: 320000, isrcs: ["GBDUW0000053"], "artist-credit": [{ name: "Daft Punk" }], releases: [{ title: "Discovery", date: "2001-03-12" }] };

describe("identifyTrack", () => {
  it("names a raw upload by the recording two catalogues agree on, with its label", async () => {
    const f = fakeFetch([
      [/api\.deezer\.com\/search/, deezerSearch],
      [/api\.deezer\.com\/album\/302127/, deezerAlbum],
      [/musicbrainz\.org\/ws\/2\/isrc\/GBDUW0000053/, mbIsrc],
    ]);
    const r = await identifyTrack({ title: "Daft Punk - One More Time (Official Video)", channel: "DaftPunkVEVO", duration: 321 }, { fetch: f, mbGapMs: 0 });
    expect(r.hint).toEqual({ title: "One More Time", artist: "Daft Punk", duration: 321 });
    expect(r.tried).toEqual(["deezer", "musicbrainz"]);
    expect(r.verdict.decision).toBe("isrc");
    expect(r.verdict.chosen?.isrc).toBe("GBDUW0000053");
    expect(r.verdict.chosen?.sources).toEqual(["deezer", "musicbrainz"]);
    expect(r.candidates.find((c) => c.isrc === "GBDUW0000053" && c.label)?.label).toBe("Daft Life Ltd./ADA France");
  });

  it("holds a lone catalogue answer for review, and survives a source that is down", async () => {
    const f = fakeFetch([
      [/api\.deezer\.com\/search/, deezerSearch],
      [/api\.deezer\.com\/album/, deezerAlbum],
    ]);
    const r = await identifyTrack({ title: "Daft Punk - One More Time", channel: null, duration: 320 }, { fetch: f, mbGapMs: 0 });
    expect(r.verdict.decision).toBe("review");
    expect(r.candidates[0].isrc).toBe("GBDUW0000053");
  });

  it("falls back to a MusicBrainz name search when no catalogue proposed an ISRC", async () => {
    const f = fakeFetch([
      [/api\.deezer\.com\/search/, { data: [] }],
      [/musicbrainz\.org\/ws\/2\/recording\?/, mbSearch],
      [/musicbrainz\.org\/ws\/2\/recording\/1111/, mbRecording],
    ]);
    const r = await identifyTrack({ title: "Daft Punk - One More Time", channel: null, duration: 320 }, { fetch: f, mbGapMs: 0 });
    expect(r.candidates.map((c) => [c.source, c.isrc])).toEqual([["musicbrainz", "GBDUW0000053"]]);
    expect(r.verdict.decision).toBe("review"); // one source
  });

  it("asks nothing when there is no usable title and no fingerprint", async () => {
    const r = await identifyTrack({ title: null, channel: null, duration: null }, { fetch: fakeFetch([]) });
    expect(r.tried).toEqual([]);
    expect(r.verdict.decision).toBe("none");
  });
});

// Live check against the real catalogues: HTL_LIVE=1 npx vitest run server/identify/engine.test.ts
describe.skipIf(!process.env.HTL_LIVE)("identifyTrack (live)", () => {
  it("identifies well-known uploads from their YouTube titles alone", async () => {
    for (const [title, channel, duration] of [
      ["Daft Punk - One More Time (Official Video)", "Daft Punk", 320],
      ["Fred again.. - Delilah (pull me out of this)", "Fred again..", 252],
      ["Bicep - Glue (Official Video)", "BICEP", 269],
    ] as const) {
      const r = await identifyTrack({ title, channel, duration });
      console.log(title, "→", r.verdict.decision, r.verdict.chosen?.isrc, r.verdict.chosen?.sources, r.verdict.chosen?.confidence, r.candidates[0]?.label);
      console.log("  groups", JSON.stringify(r.verdict.groups.slice(0, 3).map((g) => [g.isrc, g.confidence, g.sources, g.durationAgrees, g.best.duration])));
      console.log("  cands", JSON.stringify(r.candidates.slice(0, 5).map((c) => [c.source, c.isrc, c.title, c.duration, c.evidence])));
      expect(["isrc", "review"]).toContain(r.verdict.decision);
    }
  }, 60_000);
});

describe("corroboratedIsrc — what the public stay-down may DELETE on", () => {
  const verdict = (sources: IdSource[], decision: IdVerdict["decision"] = "isrc"): IdVerdict => {
    const g = { isrc: "GBDUW0000053", confidence: 0.9, sources, best: { source: sources[0], isrc: "GBDUW0000053", artist: "Daft Punk", title: "One More Time" }, durationAgrees: true } as IdVerdict["groups"][number];
    return { decision, chosen: g, groups: [g] };
  };
  it("a fingerprint alone (the client's, untied to the video) is not enough", () => {
    expect(corroboratedIsrc(verdict(["acoustid"]))).toBeNull();
  });
  it("a source the server asked itself makes it so", () => {
    expect(corroboratedIsrc(verdict(["acoustid", "deezer"]))).toBe("GBDUW0000053");
    expect(corroboratedIsrc(verdict(["musicbrainz"]))).toBe("GBDUW0000053");
  });
  it("a verdict short of an answer never is", () => {
    expect(corroboratedIsrc(verdict(["deezer", "musicbrainz"], "review"))).toBeNull();
    expect(corroboratedIsrc({ decision: "none", chosen: null, groups: [] })).toBeNull();
  });
});
