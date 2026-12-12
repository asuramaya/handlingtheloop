import { describe, expect, it } from "vitest";
import { displayArtist } from "./format";
import { actsInList, displayTrack } from "./format";

describe("displayArtist", () => {
  it("drops YouTube's auto-generated ' - Topic' channel suffix", () => {
    expect(displayArtist("Britney Spears - Topic")).toBe("Britney Spears");
    expect(displayArtist("food house - topic")).toBe("food house");
    expect(displayArtist("Rihanna -Topic")).toBe("Rihanna");
  });
  it("leaves real names alone, including ones that merely contain the word", () => {
    expect(displayArtist("Imogen Heap")).toBe("Imogen Heap");
    expect(displayArtist("Topic Boys")).toBe("Topic Boys");
    expect(displayArtist("Hot Topic Band")).toBe("Hot Topic Band");
  });
  it("never blanks a name, and tolerates missing values", () => {
    expect(displayArtist("Topic")).toBe("Topic");
    expect(displayArtist("- Topic")).toBe("- Topic");
    expect(displayArtist(undefined)).toBe("");
    expect(displayArtist(null)).toBe("");
  });
});

describe("displayTrack: which side of the dash is the artist", () => {
  const fan = "Some Fan Uploads";
  const rows = ["The World - Kanye West (Yeezus II)", "FML - Kanye West (Yeezus II)", "333 - Kanye West (Yeezus II)"].map((title) => ({ title, artist: fan }));
  it("reads song-first uploads right when the act repeats across the list", () => {
    const acts = actsInList(rows);
    expect(displayTrack(rows[0].title, fan, acts)).toEqual({ title: "The World", artist: "Kanye West" });
    expect(displayTrack(rows[2].title, fan, acts)).toEqual({ title: "333", artist: "Kanye West" });
  });
  it("still reads artist-first uploads by the same evidence", () => {
    const r = ["Deadmau5 - Strobe", "Deadmau5 - Ghosts n Stuff"].map((title) => ({ title, artist: "TheOtherMau5" }));
    expect(displayTrack(r[0].title, "TheOtherMau5", actsInList(r))).toEqual({ title: "Strobe", artist: "Deadmau5" });
  });
  it("never takes a repeated version word for the act", () => {
    const r = ["Strobe - Extended Mix", "Ghosts - Extended Mix"].map((title) => ({ title }));
    expect(actsInList(r).size).toBe(0);
  });
  it("keeps a feature in the credit", () => {
    const r = ["A - Drake (feat. Future)", "B - Drake (feat. Future)"].map((title) => ({ title }));
    expect(displayTrack(r[0].title, "fan", actsInList(r))).toEqual({ title: "A", artist: "Drake (feat. Future)" });
  });
  it("without list evidence behaves as before (left is the act)", () => {
    expect(displayTrack("The World - Kanye West (Yeezus II)", fan)).toEqual({ title: "Kanye West (Yeezus II)", artist: "The World" });
  });
});
