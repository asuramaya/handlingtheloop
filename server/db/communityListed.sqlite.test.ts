import { beforeEach, describe, expect, it } from "vitest";
import { sqliteD1 } from "../testing/sqliteD1";
import { listCommunityTracks, markCommunityListed, resetCommunityListedForTests, upsertCommunityTrack } from "./community";
import { videosPlayedAtLeast, type PlayState } from "./usage";
import { handleCommunityRoutes } from "../../worker/routes/community";

const ids = (rows: { videoId: string }[]) => rows.map((r) => r.videoId).sort();

describe("the public pool lists a video after a counted play, not on fetch", () => {
  beforeEach(() => resetCommunityListedForTests());

  it("rows already in the pool when the column arrives stay listed — the change never empties it", async () => {
    const db = sqliteD1();
    await upsertCommunityTrack(db, { videoId: "oldTrack001", title: "Old" }); // cached under the old rule
    expect(ids(await listCommunityTracks(db, 10))).toEqual(["oldTrack001"]);
  });

  it("a video cached after that is hidden until a counted play lists it", async () => {
    const db = sqliteD1();
    await listCommunityTracks(db, 10); // the column exists from here on
    await upsertCommunityTrack(db, { videoId: "newTrack001", title: "Fetched by anyone" });
    expect(ids(await listCommunityTracks(db, 10))).toEqual([]);
    expect(ids(await listCommunityTracks(db, 10, { all: true }))).toEqual(["newTrack001"]); // admin still sees it
    await markCommunityListed(db, ["newTrack001"]);
    expect(ids(await listCommunityTracks(db, 10))).toEqual(["newTrack001"]);
  });

  it("only a play that reaches the threshold counts, across batches", () => {
    const plays = new Map<string, PlayState>([["p1", { seconds: 20, listener: "l", videoId: "vidA0000001" }]]);
    const accepted = [
      { playId: "p1", videoId: "vidA0000001", seconds: 15 }, // 20 + 15 = 35 ≥ 30
      { playId: "p2", videoId: "vidB0000001", seconds: 10 }, // a 10 s skip
    ] as Parameters<typeof videosPlayedAtLeast>[0];
    expect(videosPlayedAtLeast(accepted, plays, 30)).toEqual(["vidA0000001"]);
  });

  it("GET /api/community answers an empty listed pool with nothing, not the scan of every cached video", async () => {
    const db = sqliteD1();
    await listCommunityTracks(db, 10);
    await upsertCommunityTrack(db, { videoId: "newTrack002", title: "Unplayed" });
    const scanned: string[] = [];
    const env = { DB: db, AUDIO: { list: async () => (scanned.push("scan"), { objects: [], truncated: false }) } } as never;
    const res = await handleCommunityRoutes(new URL("https://x/api/community?limit=10"), new Request("https://x/api/community"), env, {} as never);
    expect(((await res!.json()) as { tracks: unknown[] }).tracks).toEqual([]);
    expect(scanned).toEqual([]);
  });
});
