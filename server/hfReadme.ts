// THE PUBLISHED DATASET'S README — a pure function, so what we tell the world is testable.
//
// ★ IT SAID "UNKNOWN" AT THE EXACT MOMENT WE LEARNED THE NUMBER, and neither of us saw it because
// each of us was looking at our own diff. aa2316e added the caveat — truthfully: the size of
// `version`'s blind spot was unmeasured, so "an unknown number of rows" was the honest word. ea18b3c
// then measured it, computing countUnlabelledLookups twenty-nine lines above the README and using it
// nowhere. Two correct commits composed into a false sentence.
//
// It is the mirror of the defect that started this: the README asserted MORE than we knew, and the
// fix for that left it asserting LESS. Which is the generalizable part — A CAVEAT SAYING "UNKNOWN"
// IS A CLAIM WITH AN EXPIRY DATE, and the thing that expires it is usually your own next commit. So
// the number and the sentence that describes it now live in one function that cannot be changed
// independently, rather than at opposite ends of a file.
//
// `null` is a real case and stays honest rather than optimistic: countUnlabelledLookups swallows its
// own errors so an export is never lost over its footnote, and a failed count is not a count of zero.

export interface AnalysisReadmeFacts {
  tracks: number;
  /** Rows shaped like the pre-`0` lookup lane. `null` = the count did not run, NOT zero. */
  unlabelledLookups: number | null;
  /** Non-null counts per published field. `null` = the count did not run, NOT "all rows carry it". */
  /** Field counts AND the row total they were counted beside, from one statement. */
  coverage: { total: number; bpm: number; key: number; beatOffset: number; duration: number } | null;
  /** Rows published with an ISRC. `undefined`/`null` = not counted, so the section stays silent. */
  identified?: number | null;
}

/** ★ THE ROWS NAME THE RECORDING, NOT ONLY THE UPLOAD (operator, 2026-11-17: track ids, not just
 *  video ids). A video id says where the audio was found; `isrc` / `mbid` say what it IS, so a
 *  consumer can join this dataset to any catalogue. Only stated with a count beside it. */
function identifierSection(f: AnalysisReadmeFacts): string {
  if (f.identified == null || !f.tracks) return "";
  const pct = Math.round((f.identified / f.tracks) * 1000) / 10;
  return (
    `## Recording identifiers

\`isrc\` and \`mbid\` (MusicBrainz recording id) name the recording a ` +
    `row's video carries. They come from acoustic fingerprinting of the decoded audio ` +
    `(Chromaprint → AcoustID → MusicBrainz) and are null where the video was never fingerprinted or ` +
    `matched nothing. ${f.identified} of ${f.tracks} rows (${pct}%) carry an ISRC at export time. ` +
    `Several videos can carry the same ISRC (re-uploads of one recording).\n\n`
  );
}

/** ★ THE HEADLINE PROMISED THREE FEATURES PER ROW AND THE DATA DOES NOT CARRY THEM UNIFORMLY. A
 *  lookup-lane row has bpm and key and nothing else — `beat_offset` is null there by construction.
 *  Same overclaim as the provenance one, one field along, and the same fix: say what was measured
 *  instead of implying uniformity. Silent when the count did not run, because a missing coverage
 *  table is honest and an invented one is the defect this whole thread is about. */
function coverageTable(f: AnalysisReadmeFacts): string {
  const c = f.coverage;
  if (!c || !c.total) return "";
  // ★ AGAINST THE TOTAL FROM ITS OWN STATEMENT, NOT THE PUBLISHED ROW COUNT. `tracks` is the length
  // of the paged read, which runs AFTER this count on a table that moves in both directions — a
  // contribution lands on any play, and the admin panel beside this button deletes rows. Dividing
  // by it could publish a coverage percentage above 100, which is the kind of number a reader uses
  // to decide the whole file is untrustworthy.
  const pct = (n: number) => `${n} (${Math.round((n / c.total) * 1000) / 10}%)`;
  // When the two disagree the export straddled a write, and saying so is cheaper than explaining a
  // near-miss later — the numbers are right, they are just of two instants.
  const drift =
    c.total === f.tracks
      ? ""
      : ` The table held ${c.total} rows when these were counted and ${f.tracks} were exported; ` +
        `it changed during the export, so read the percentages against ${c.total}.`;
  return (
    `## Field coverage\n\nNot every row carries every field — the lookup lane supplies \`bpm\` and ` +
    `\`key\` only, so a row from it has no \`beat_offset\` and no \`duration\`. Counted at export ` +
    `time, out of ${c.total} rows:${drift}\n\n` +
    `| field | rows carrying it |\n|---|---|\n` +
    `| \`bpm\` | ${pct(c.bpm)} |\n| \`key\` | ${pct(c.key)} |\n` +
    `| \`beat_offset\` | ${pct(c.beatOffset)} |\n| \`duration\` | ${pct(c.duration)} |\n\n`
  );
}

/** How the blind spot is described, given what we currently know about its size. */
function blindSpotSize(n: number | null): string {
  if (n === null) return "An unknown number of rows";
  if (n === 0) return "No rows currently in this dataset, as of the export above, look like that lane, though it";
  return `About ${n} rows (counted at export time, by the shape described below)`;
}

export function analysisReadme(f: AnalysisReadmeFacts): string {
  const size = blindSpotSize(f.unlabelledLookups);
  return (
    `---\nlicense: cc0-1.0\ntags: [music-information-retrieval, audio, bpm, key-detection]\n---\n\n` +
    `# htl analysis\n\nCrowdsourced music-information features — BPM, musical key (Camelot), and beat-grid offset, ` +
    // ★ AND THE POINTER IS CONDITIONAL ON THE THING IT POINTS AT. The first draft said "(see Field
    // coverage)" unconditionally, while the table below is omitted when the count did not run — so a
    // failed query would have published a cross-reference to a section that is not in the file. That
    // is the same act as rendering a failed count as zero, in a different currency.
    `not every row carrying every one${f.coverage ? " (see Field coverage)" : ""} — ` +
    `keyed by YouTube video id. Derived features (facts about recordings), no audio. Published by ` +
    `[Handling The Loop](https://handlingtheloop.com) — most rows measured from decoded audio by ` +
    `this project, some looked up in public databases; see \`version\` below before treating a ` +
    `row as our own measurement. ${f.tracks} tracks.\n\n` +
    `## \`version\`\n\nThe algorithm that produced the row. \`0\` means the BPM/key were NOT derived ` +
    `by this project: they were looked up in public databases (MusicBrainz → AcousticBrainz) by ` +
    `recording identifier and cached. Above \`0\`, a higher number is a later detector. Filter on ` +
    `it if you need one or the other — the two are different kinds of evidence and this dataset ` +
    `carries both.\n\n` +
    `## \`source\` and \`reference\`\n\n\`source\` says the same thing in words: \`measured\` (our ` +
    `detector, on decoded audio) or \`reference\` (a public database's answer). When both exist for a ` +
    `track, the measurement wins \`bpm\`/\`key\` — it agrees with the beat grid it came with — and the ` +
    `database's answer is kept in \`reference\` (\`{bpm, key, source}\`) instead of being discarded, so ` +
    `a disagreement between the two (a half-tempo reading, a relative-minor key) is visible. ` +
    `\`reference\` is \`null\` when no lookup was made.\n\n` +
    `### What \`version\` does NOT tell you\n\nThe third-party lookup lane did not stamp \`0\` ` +
    `until partway through this dataset's life; before that it wrote no version at all and took ` +
    `the column default of \`1\`. ${size} at \`version: 1\` are third-party lookups, not ` +
    `measurements from decoded audio. \`0\` is a reliable positive signal — a row marked \`0\` ` +
    `really is a lookup — but \`1\` is not a guarantee of the opposite. Rows at \`1\` carrying ` +
    `\`bpm\` or \`key\` with \`key_name\`, \`beat_offset\` and \`duration\` all null have the shape ` +
    `of that older lookup lane, and that is the filter the count above uses.\n\n` +
    coverageTable(f) +
    identifierSection(f)
  );
}
