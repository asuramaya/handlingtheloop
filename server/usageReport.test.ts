import { describe, expect, it } from "vitest";
import { MAX_DELTA_SECONDS, parseUsageBatch, periodOf, type UsagePlay } from "./db/usage";
import { aggregateUsage, dsrfReport, isoDuration, listenersByCountry, usageCsv, validateDsrf } from "./usageReport";

const play = (o: Partial<UsagePlay>): UsagePlay => ({
  playId: "p1", videoId: "aaaaaaaaaaa", isrc: null, mbid: null, title: "Song", artist: "Artist", duration: 200, label: null,
  listener: "u1", role: "solo", country: "US", source: "youtube", stems: false, seconds: 60, ...o,
});

describe("parseUsageBatch", () => {
  const ok = { playId: "abcdefgh12", videoId: "dQw4w9WgXcQ", seconds: 42.34, role: "audience" };
  it("keeps a well-formed delta and rounds its seconds", () => {
    expect(parseUsageBatch({ events: [ok] })).toEqual([
      { playId: "abcdefgh12", videoId: "dQw4w9WgXcQ", seconds: 42.3, role: "audience", room: null, setId: null, stems: false, source: "youtube" },
    ]);
  });
  it("drops forged or broken deltas instead of clamping them", () => {
    const bad = [
      { ...ok, seconds: 0 },
      { ...ok, seconds: -5 },
      { ...ok, seconds: MAX_DELTA_SECONDS + 1 },
      { ...ok, seconds: "NaN" },
      { ...ok, videoId: "short" },
      { ...ok, playId: "x" },
      { ...ok, role: "admin" },
      null,
      "nope",
    ];
    expect(parseUsageBatch({ events: bad })).toEqual([]);
    expect(parseUsageBatch({})).toEqual([]);
    expect(parseUsageBatch(null)).toEqual([]);
  });
  it("keeps only safe room / set ids and known sources", () => {
    const [d] = parseUsageBatch({ events: [{ ...ok, room: "DJ.Name", setId: "<script>", source: "napster", stems: true }] });
    expect(d.room).toBe("dj.name");
    expect(d.setId).toBeNull();
    expect(d.source).toBe("youtube");
    expect(d.stems).toBe(true);
  });
  it("caps the batch size", () => {
    expect(parseUsageBatch({ events: Array.from({ length: 500 }, () => ok) }).length).toBe(40);
  });
});

describe("periodOf", () => {
  it("is the UTC month", () => {
    expect(periodOf(Date.UTC(2026, 10, 30, 23, 59))).toBe("2026-11");
    expect(periodOf(Date.UTC(2026, 11, 1, 0, 0))).toBe("2026-12");
  });
});

describe("aggregateUsage", () => {
  it("groups by ISRC across source videos and counts a play only past 30 s", () => {
    const { totals, recordings } = aggregateUsage("2026-11", [
      play({ playId: "a", videoId: "vid-one-111", isrc: "USRC17607839", seconds: 120, listener: "u1", country: "US" }),
      play({ playId: "b", videoId: "vid-two-222", isrc: "USRC17607839", seconds: 45, listener: "dev:x", country: "GB", role: "audience" }),
      play({ playId: "c", videoId: "vid-two-222", isrc: "USRC17607839", seconds: 10, listener: "u1", country: "US" }),
      play({ playId: "d", videoId: "unknown-333", seconds: 90, listener: "u2", stems: true }),
    ]);
    expect(recordings.map((r) => r.key)).toEqual(["isrc:USRC17607839", "video:unknown-333"]);
    const r = recordings[0];
    expect(r.videoIds).toEqual(["vid-one-111", "vid-two-222"]);
    expect(r.plays).toBe(2);
    expect(r.shortPlays).toBe(1);
    expect(r.seconds).toBe(175);
    expect(r.listeners).toBe(2);
    expect(r.countries).toEqual({ US: { plays: 1, seconds: 130, listeners: 1 }, GB: { plays: 1, seconds: 45, listeners: 1 } });
    expect(r.roles.audience).toEqual({ plays: 1, seconds: 45 });
    expect(recordings[1].stemsSeconds).toBe(90);
    expect(totals).toMatchObject({ plays: 3, shortPlays: 1, seconds: 265, listeners: 3, recordings: 2, identifiedSeconds: 175, countries: 2 });
  });
  it("puts an unknown territory under ZZ rather than dropping it", () => {
    const { recordings } = aggregateUsage("2026-11", [play({ country: null })]);
    expect(Object.keys(recordings[0].countries)).toEqual(["ZZ"]);
  });
});

describe("usageCsv", () => {
  it("writes a row per recording and territory, and defuses formula cells", () => {
    const { recordings } = aggregateUsage("2026-11", [play({ title: "=HYPERLINK(1)", artist: 'A "quoted", one' })]);
    const csv = usageCsv(recordings).trim().split("\n");
    expect(csv).toHaveLength(2);
    expect(csv[1]).toContain("'=HYPERLINK(1)");
    expect(csv[1]).toContain('"A ""quoted"", one"');
  });
});

describe("dsrfReport (DDEX DSRF UGC profile 1.4)", () => {
  const plays = [
    play({ playId: "a", isrc: "USRC17607839", seconds: 100, country: "US" }),
    play({ playId: "b", isrc: "USRC17607839", seconds: 100, country: "US", listener: "u9" }),
    play({ playId: "c", videoId: "unknown-333", seconds: 20, country: "DE" }),
    play({ playId: "d", isrc: "USRC17607839", seconds: 60, country: null }),
  ];
  const { recordings } = aggregateUsage("2026-11", plays);
  const out = dsrfReport(recordings, listenersByCountry(plays), {
    period: "2026-11", messageId: "M1", createdAt: new Date("2026-12-01T10:00:00Z"), senderName: "HTL",
  });
  const lines = out.trim().split("\n").map((l) => l.split("\t"));
  const recs = (t: string) => lines.filter((l) => l[0] === t);
  it("passes the validator built from DDEX's definitions, except the DPID we do not have yet", () => {
    const v = validateDsrf(out);
    expect(v.errors).toEqual([]);
    expect(v.known).toEqual(["HEAD cell 11 SenderPartyId: needs a registered DDEX Party ID (DPID)"]);
  });
  it("writes each record with exactly DDEX's cell count, in DDEX's record types", () => {
    expect(recs("HEAD")[0]).toHaveLength(16);
    expect(recs("HEAD")[0].slice(0, 4)).toEqual(["HEAD", "dsrf/1.3/1.4.1/1.4", "UGCProfile", "1.4"]);
    expect(recs("HEAD")[0].slice(8, 10)).toEqual(["2026-11-01", "2026-11-30"]);
    for (const r of recs("SY02.04")) expect(r).toHaveLength(25);
    for (const r of recs("AS02.04")) expect(r).toHaveLength(25);
    for (const r of recs("SU03.03")) expect(r).toHaveLength(12);
    expect(recs("FOOT")[0]).toHaveLength(6);
  });
  it("counts the # header lines in FOOT, as DDEX's own sample does", () => {
    expect(Number(recs("FOOT")[0][1])).toBe(lines.length);
    expect(lines.some((l) => l[0] === "#SU03.03")).toBe(true);
  });
  it("folds an unknown country into Worldwide, a valid DSRF territory", () => {
    expect(recs("SY02.04").map((r) => r[6])).toEqual(["DE", "US", "Worldwide"]);
  });
  it("reports the unidentified recording too, keyed by its source", () => {
    expect(recs("AS02.04").map((l) => [l[3], l[4]])).toEqual([["isrc:USRC17607839", "USRC17607839"], ["yt:unknown-333", ""]]);
    expect(recs("AS02.04")[0][9]).toBe("PT0H3M20S");
  });
  it("puts payable streams in SU03.03 against the right territory summary, with playback time", () => {
    const sy = Object.fromEntries(recs("SY02.04").map((l) => [l[6], l[1]]));
    const su = recs("SU03.03");
    expect(su.map((l) => [l[2], l[5], l[11]])).toEqual([[sy.US, "2", "PT0H3M20S"], [sy.Worldwide, "1", "PT0H1M0S"]]); // the 20 s German listen is not a payable stream
    expect(su[0][10]).toBe("false"); // no licence obliges royalties yet
  });
  it("never lets a title break a record", () => {
    const { recordings: rs } = aggregateUsage("2026-11", [play({ title: "a\tb\nc" })]);
    const txt = dsrfReport(rs, {}, { period: "2026-11", messageId: "x", createdAt: new Date(0), senderName: "s" });
    expect(validateDsrf(txt).errors).toEqual([]);
  });
  it("catches a broken file", () => {
    const bad = out.replace("SU03.03\tB1", "SU03.03\tB9").replace(/FOOT\t\d+/, "FOOT\t3");
    const e = validateDsrf(bad).errors.join(" | ");
    expect(e).toContain("outside its block");
    expect(e).toContain("NumberOfLinesInFile");
  });
});

describe("isoDuration", () => {
  it("formats like DSRF", () => {
    expect(isoDuration(333)).toBe("PT0H5M33S");
    expect(isoDuration(3725)).toBe("PT1H2M5S");
    expect(isoDuration(null)).toBe("");
  });
});

describe("rights holders", () => {
  it("sums usage per label, with the unlabelled grouped honestly, and filters one label's recordings", async () => {
    const { usageByLabel, forLabel, UNKNOWN_LABEL } = await import("./usageReport");
    const { recordings } = aggregateUsage("2026-11", [
      play({ playId: "a", isrc: "GBCFB1700229", label: "Ninja Tune", seconds: 100 }),
      play({ playId: "b", isrc: "GBCFB1700230", label: "Ninja Tune", seconds: 50, listener: "u2" }),
      play({ playId: "c", isrc: "USRC17607839", label: null, seconds: 40 }),
    ]);
    expect(usageByLabel(recordings)).toEqual([
      { label: "Ninja Tune", plays: 2, seconds: 150, recordings: 2, listeners: 2 },
      { label: UNKNOWN_LABEL, plays: 1, seconds: 40, recordings: 1, listeners: 1 },
    ]);
    expect(forLabel(recordings, "Ninja Tune").map((r) => r.isrc)).toEqual(["GBCFB1700229", "GBCFB1700230"]);
    expect(forLabel(recordings, UNKNOWN_LABEL).map((r) => r.isrc)).toEqual(["USRC17607839"]);
    expect(usageCsv(recordings).split("\n")[0]).toContain(",label,");
  });
});
