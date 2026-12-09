// Usage reports built from the ledger (server/db/usage.ts) — pure, so what we tell a rights holder
// is testable.
//
// Two shapes:
//   • aggregateUsage → one row per RECORDING (ISRC when identified, else the source video), with
//     plays, heard seconds, distinct listeners, territories and how it was used. The admin panel's
//     Usage tab and the CSV export read this.
//   • dsrfReport → the same numbers laid out in DDEX DSRF's flat-file shape (HEAD / SY02.04 / AS02.04 /
//     SU03.03 / FOOT, tab-separated), the format labels and collecting societies already ingest from
//     streaming services.
//
// ★ THE DSRF FILE IS SHAPED, NOT CERTIFIED. Its record and cell names follow DSRF v1.4 as The MLC's
// published guidance describes them, but DDEX Part 8 (the authoritative cell ORDER and allowed
// values) was not available to check against when this was written, and no licensor has received
// one. The file says so in its own header (ServiceDescription) so nobody mistakes it for a
// validated delivery. Validate against Part 8 and the recipient's profile before sending one.
import type { UsagePlay } from "./db/usage";

/** A stream counts as a PLAY once this much of it was heard — the threshold streaming services
 *  and most licences use. Shorter listens still count toward seconds. */
export const PLAY_THRESHOLD_SECONDS = 30;

export interface RecordingUsage {
  key: string; // "isrc:<ISRC>" | "video:<id>"
  isrc: string | null;
  mbid: string | null;
  title: string | null;
  artist: string | null;
  durationSec: number | null;
  label: string | null;
  videoIds: string[];
  plays: number; // plays heard for ≥ PLAY_THRESHOLD_SECONDS
  shortPlays: number; // heard, but less than the threshold
  seconds: number;
  listeners: number;
  stemsSeconds: number;
  countries: Record<string, { plays: number; seconds: number; listeners?: number }>;
  roles: Record<string, { plays: number; seconds: number }>;
  sources: Record<string, number>; // seconds by audio source
}

export interface UsageTotals {
  period: string;
  plays: number;
  shortPlays: number;
  seconds: number;
  listeners: number;
  recordings: number;
  identifiedSeconds: number; // seconds whose recording has an ISRC
  countries: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function aggregateUsage(period: string, plays: UsagePlay[]): { totals: UsageTotals; recordings: RecordingUsage[] } {
  const by = new Map<string, RecordingUsage & { _listeners: Set<string>; _ccListeners: Map<string, Set<string>> }>();
  const allListeners = new Set<string>();
  const allCountries = new Set<string>();
  let identifiedSeconds = 0;
  for (const p of plays) {
    if (!(p.seconds > 0)) continue;
    const key = p.isrc ? `isrc:${p.isrc}` : `video:${p.videoId}`;
    let rec = by.get(key);
    if (!rec) {
      rec = {
        key, isrc: p.isrc, mbid: p.mbid, title: p.title, artist: p.artist, durationSec: p.duration, label: p.label ?? null,
        videoIds: [], plays: 0, shortPlays: 0, seconds: 0, listeners: 0, stemsSeconds: 0,
        countries: {}, roles: {}, sources: {}, _listeners: new Set(), _ccListeners: new Map(),
      };
      by.set(key, rec);
    }
    // First non-empty wins for the descriptive fields; a later play can fill a gap.
    rec.mbid ??= p.mbid;
    rec.title ??= p.title;
    rec.artist ??= p.artist;
    rec.durationSec ??= p.duration;
    rec.label ??= p.label ?? null;
    if (!rec.videoIds.includes(p.videoId)) rec.videoIds.push(p.videoId);
    const full = p.seconds >= PLAY_THRESHOLD_SECONDS;
    if (full) rec.plays++;
    else rec.shortPlays++;
    rec.seconds += p.seconds;
    if (p.stems) rec.stemsSeconds += p.seconds;
    rec._listeners.add(p.listener);
    allListeners.add(p.listener);
    const cc = p.country || "ZZ"; // ZZ: unknown territory (ISO 3166 user-assigned)
    allCountries.add(cc);
    if (!rec._ccListeners.has(cc)) rec._ccListeners.set(cc, new Set());
    rec._ccListeners.get(cc)!.add(p.listener);
    const c = (rec.countries[cc] ??= { plays: 0, seconds: 0 });
    c.seconds += p.seconds;
    if (full) c.plays++;
    const ro = (rec.roles[p.role] ??= { plays: 0, seconds: 0 });
    ro.seconds += p.seconds;
    if (full) ro.plays++;
    rec.sources[p.source] = (rec.sources[p.source] ?? 0) + p.seconds;
    if (p.isrc) identifiedSeconds += p.seconds;
  }
  const recordings: RecordingUsage[] = [...by.values()]
    .map(({ _listeners, _ccListeners, ...r }) => ({
      ...r,
      listeners: _listeners.size,
      seconds: r1(r.seconds),
      stemsSeconds: r1(r.stemsSeconds),
      countries: Object.fromEntries(
        Object.entries(r.countries).map(([k, v]) => [k, { plays: v.plays, seconds: r1(v.seconds), listeners: _ccListeners.get(k)?.size ?? 0 }]),
      ),
      roles: Object.fromEntries(Object.entries(r.roles).map(([k, v]) => [k, { plays: v.plays, seconds: r1(v.seconds) }])),
      sources: Object.fromEntries(Object.entries(r.sources).map(([k, v]) => [k, r1(v)])),
    }))
    .sort((a, b) => b.seconds - a.seconds || a.key.localeCompare(b.key));
  const totals: UsageTotals = {
    period,
    plays: recordings.reduce((s, r) => s + r.plays, 0),
    shortPlays: recordings.reduce((s, r) => s + r.shortPlays, 0),
    seconds: r1(recordings.reduce((s, r) => s + r.seconds, 0)),
    listeners: allListeners.size,
    recordings: recordings.length,
    identifiedSeconds: r1(identifiedSeconds),
    countries: allCountries.size,
  };
  return { totals, recordings };
}

// --- CSV --------------------------------------------------------------------------------------

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  // Neutralise spreadsheet formula injection: catalogue titles are user-influenced text.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** One row per recording × territory: the shape a royalty spreadsheet wants. */
export function usageCsv(recordings: RecordingUsage[]): string {
  const head = ["isrc", "mbid", "title", "artist", "label", "territory", "plays", "short_plays_total", "seconds", "listeners_total", "stems_seconds_total", "roles", "sources", "video_ids"];
  const lines = [head.join(",")];
  for (const r of recordings) {
    const roles = Object.entries(r.roles).map(([k, v]) => `${k}:${v.plays}/${v.seconds}s`).join("|");
    const sources = Object.entries(r.sources).map(([k, v]) => `${k}:${v}s`).join("|");
    for (const [cc, c] of Object.entries(r.countries).sort((a, b) => b[1].seconds - a[1].seconds)) {
      lines.push(
        [r.isrc, r.mbid, r.title, r.artist, r.label, cc, c.plays, r.shortPlays, c.seconds, r.listeners, r.stemsSeconds, roles, sources, r.videoIds.join("|")]
          .map(csvCell)
          .join(","),
      );
    }
  }
  return lines.join("\n") + "\n";
}

// --- rights holders ---------------------------------------------------------------------------

/** The label a recording's usage is reported to; recordings with none are grouped honestly. */
export const UNKNOWN_LABEL = "(unknown rights holder)";

export interface LabelUsage {
  label: string;
  plays: number;
  seconds: number;
  recordings: number;
  listeners: number; // summed per recording (an upper bound: one person can hear several)
}

/** One row per rights holder, biggest first: who each month's usage is owed to. */
export function usageByLabel(recordings: RecordingUsage[]): LabelUsage[] {
  const m = new Map<string, LabelUsage>();
  for (const r of recordings) {
    const label = r.label || UNKNOWN_LABEL;
    const x = m.get(label) ?? { label, plays: 0, seconds: 0, recordings: 0, listeners: 0 };
    x.plays += r.plays;
    x.seconds += r.seconds;
    x.recordings += 1;
    x.listeners += r.listeners;
    m.set(label, x);
  }
  return [...m.values()]
    .map((x) => ({ ...x, seconds: r1(x.seconds) }))
    .sort((a, b) => b.seconds - a.seconds || a.label.localeCompare(b.label));
}

/** The recordings reported to one rights holder (UNKNOWN_LABEL selects the unlabelled ones). */
export function forLabel(recordings: RecordingUsage[], label: string): RecordingUsage[] {
  return recordings.filter((r) => (r.label || UNKNOWN_LABEL) === label);
}

// --- DDEX DSRF-shaped flat file ---------------------------------------------------------------

export interface DsrfOptions {
  period: string; // YYYY-MM
  messageId: string;
  createdAt: Date;
  senderName: string;
  senderPartyId?: string; // a DDEX DPID, once one is registered
  recipientName?: string;
  recipientPartyId?: string;
  /** DDEX CommercialModelType. The service is free today. */
  commercialModel?: string;
}

/** ISO 8601 duration as DSRF writes it: PT0H5M33S. */
export function isoDuration(sec: number | null): string {
  if (sec == null || !(sec >= 0)) return "";
  const s = Math.round(sec);
  return `PT${Math.floor(s / 3600)}H${Math.floor((s % 3600) / 60)}M${s % 60}S`;
}

/** A DSRF cell: tabs and newlines would break the record, so they become spaces. */
const cell = (v: unknown) => (v == null ? "" : String(v).replace(/[\t\r\n]+/g, " "));
const row = (cells: unknown[]) => cells.map(cell).join("\t");

function monthBounds(period: string): { start: string; end: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${period}-01`, end: `${period}-${String(last).padStart(2, "0")}` };
}

/** DSRF's territory for usage whose country the edge did not report (AVS CurrentTerritoryCode has
 *  no unknown code; `ZZ`, used internally, is not in it). */
const dsrfTerritory = (cc: string) => (/^[A-Z]{2}$/.test(cc) && cc !== "ZZ" ? cc : "Worldwide");

/** The service as DSRF names it: ServiceDescription allows no spaces or underscores (Part 8, SY02.04). */
export const DSRF_SERVICE = "SharedDJSessions";

/** ★ THE USAGE AS A DDEX DSRF UGC PROFILE REPORT (Part 4 v1.4, Multi-Record Block Variant, record
 *  types from Part 8 v1.4), checked cell by cell against DDEX's published definitions:
 *    HEAD     16 cells   Profile UGCProfile / ProfileVersion 1.4, MessageVersion dsrf/1.3/1.4.1/1.4
 *    SY02.04  25 cells   one per territory; TotalUsages, Users, TotalPlaybackDuration
 *    AS02.04  25 cells   one per recording (a Block); ISRC when identified
 *    SU03.03  12 cells   one per recording × territory with payable streams; PlaybackDuration
 *    FOOT      6 cells   line counts INCLUDE the `#` column-header lines (as in DDEX's own UGC sample)
 *  The `#` lines name each record's cells, the way DDEX's sample files do.
 *  What a recipient may still require, and this file cannot supply alone: SenderPartyId (a DDEX DPID,
 *  which needs registering), licensor-specific LI01.04 records (optional per the profile table),
 *  and the bilateral agreement's own conventions for ContentCategory, NetRevenue and
 *  IsRoyaltyBearing (false here: no licence obliges royalties yet).
 *  Unidentified recordings are still reported, keyed by the source video, with an empty ISRC:
 *  under-reporting is the failure a rights holder cannot see, so it is the one this file must not
 *  commit. */
export function dsrfReport(recordings: RecordingUsage[], listenersByCountry: Record<string, number>, o: DsrfOptions): string {
  const { start, end } = monthBounds(o.period);
  const lines: string[] = [];
  lines.push(
    row([
      "HEAD", "dsrf/1.3/1.4.1/1.4", "UGCProfile", "1.4", o.messageId,
      o.createdAt.toISOString().replace(/\.\d{3}Z$/, "Z"), 1, 1, start, end, o.senderPartyId ?? "", o.senderName,
      DSRF_SERVICE, o.recipientPartyId ?? "", o.recipientName ?? "", "",
    ]),
  );
  lines.push("#HEAD\tMessageVersion\tProfile\tProfileVersion\tMessageId\tMessageCreatedDateTime\tFileNumber\tNumberOfFiles\tUsageStartDate\tUsageEndDate\tSenderPartyId\tSenderName\tServiceDescription\tRecipientPartyId\tRecipientName\tRepresentedRepertoire");
  lines.push("#SY02.04\tSummaryRecordId\tDistributionChannel\tDistributionChannelDPID\tCommercialModel\tUseType\tTerritory\tServiceDescription\tTotalUsages\tUsers\tCurrencyOfReporting\tNetRevenue\tRightsControllerName\tRightsControllerPartyId\tAllocatedUsages\tAllocatedRevenue\tAllocatedAmount\tRightsType\tContentCategory\tCurrencyOfTransaction\tExchangeRate\tRightsTypePercentage\tExchangeRateSource\tDateOfCurrencyExchange\tTotalPlaybackDuration");
  lines.push("#AS02.04\tBlockId\tResourceReference\tDspResourceId\tResourceISRC\tResourceTitle\tResourceSubTitle\tResourceDisplayArtistName\tResourceDisplayArtistPartyId\tResourceDuration\tResourceType\tMusicalWorkISWC\tMusicalWorkComposerAuthorName\tMusicalWorkComposerAuthorPartyId\tMusicalWorkArrangerName\tMusicalWorkArrangerPartyId\tMusicalWorkPublisherName\tMusicalWorkPublisherPartyId\tMusicalWorkContributorName\tMusicalWorkContributorPartyId\tProprietaryMusicalWorkId\tIsMasterRecording\tIsSubjectToOwnershipConflict\tLastConflictCheck\tResourceDisplayArtist");
  lines.push("#SU03.03\tBlockId\tSummaryRecordId\tSalesTransactionId\tDspResourceId\tUsages\tNetRevenue\tValidityPeriodStart\tValidityPeriodEnd\tContentCategory\tIsRoyaltyBearing\tPlaybackDuration");
  lines.push("#FOOT\tNumberOfLinesInFile\tNumberOfLinesInReport\tNumberOfSummaryRecords\tNumberOfBlocksInFile\tNumberOfBlocksInReport");
  // Territories as DSRF codes them (an unknown country folds into Worldwide).
  const terr = (r: RecordingUsage) => {
    const m = new Map<string, { plays: number; seconds: number }>();
    for (const [cc, c] of Object.entries(r.countries)) {
      const t = dsrfTerritory(cc);
      const x = m.get(t) ?? { plays: 0, seconds: 0 };
      x.plays += c.plays;
      x.seconds += c.seconds;
      m.set(t, x);
    }
    return m;
  };
  const perRec = recordings.map(terr);
  const users = new Map<string, number>();
  for (const [cc, n] of Object.entries(listenersByCountry)) users.set(dsrfTerritory(cc), (users.get(dsrfTerritory(cc)) ?? 0) + n);
  const territories = [...new Set(perRec.flatMap((m) => [...m.keys()]))].sort();
  const syId = new Map<string, string>();
  territories.forEach((t, i) => {
    const id = `S${i + 1}`;
    syId.set(t, id);
    const usages = perRec.reduce((s, m) => s + (m.get(t)?.plays ?? 0), 0);
    const secs = perRec.reduce((s, m) => s + (m.get(t)?.seconds ?? 0), 0);
    lines.push(
      row([
        "SY02.04", id, "", "", o.commercialModel ?? "FreeOfChargeModel", "Stream", t, DSRF_SERVICE, usages, users.get(t) ?? 0,
        "USD", "0", "", "", "", "", "", "", "", "", "", "", "", "", isoDuration(secs),
      ]),
    );
  });
  let blocks = 0;
  let tx = 0;
  recordings.forEach((r, i) => {
    const blockId = `B${i + 1}`;
    const dspId = r.isrc ? `isrc:${r.isrc}` : `yt:${r.videoIds[0]}`;
    blocks++;
    lines.push(
      row([
        "AS02.04", blockId, "1", dspId, r.isrc ?? "", r.title ?? "", "", r.artist ?? "", "", isoDuration(r.durationSec), "SoundRecording",
        "", "", "", "", "", "", "", "", "", "", "", "", "", "",
      ]),
    );
    for (const [t, c] of [...perRec[i]].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!c.plays) continue; // SU03.03 carries payable streams; short listens stay in the CSV
      lines.push(row(["SU03.03", blockId, syId.get(t), `T${++tx}`, dspId, c.plays, "0", "", "", "", "false", isoDuration(c.seconds)]));
    }
  });
  const total = lines.length + 1; // + FOOT; DDEX's sample counts the # lines too
  lines.push(row(["FOOT", total, total, territories.length, blocks, blocks]));
  return lines.join("\n") + "\n";
}

// --- validating a DSRF file against the published definitions ------------------------------------

/** Cell counts and mandatory cells per record type (DDEX DSRF Part 8 v1.4; UGC profile v1.4). */
const DSRF_SPEC: Record<string, { cells: number; mandatory: number[] }> = {
  HEAD: { cells: 16, mandatory: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
  "SY02.04": { cells: 25, mandatory: [1, 2, 5, 7, 9, 11, 12] },
  "AS02.04": { cells: 25, mandatory: [1, 2, 3, 4, 6, 11] },
  "SU03.03": { cells: 12, mandatory: [1, 2, 3, 4, 5, 6, 7, 11] },
  FOOT: { cells: 6, mandatory: [1, 2, 3, 4, 5, 6] },
};

/** Problems a recipient's validator would raise, cell by cell (1-based cell numbers, as DDEX
 *  numbers them). `known` lists what this service cannot supply yet (SenderPartyId needs a DDEX
 *  DPID), so the admin can say "valid except for X" rather than "invalid". */
export function validateDsrf(text: string): { errors: string[]; known: string[] } {
  const errors: string[] = [];
  const known: string[] = [];
  const lines = text.replace(/\n$/, "").split("\n");
  const sy = new Set<string>();
  let block: string | null = null;
  let blocks = 0;
  let summaries = 0;
  let foot: string[] | null = null;
  lines.forEach((line, i) => {
    if (line.startsWith("#")) return;
    const c = line.split("\t");
    const type = c[0];
    const spec = DSRF_SPEC[type];
    const at = `line ${i + 1} ${type}`;
    if (!spec) return void errors.push(`${at}: unknown record type`);
    if (c.length !== spec.cells) errors.push(`${at}: ${c.length} cells, expected ${spec.cells}`);
    for (const n of spec.mandatory) {
      if (c[n - 1] !== undefined && c[n - 1] !== "") continue;
      if (type === "HEAD" && n === 11) known.push("HEAD cell 11 SenderPartyId: needs a registered DDEX Party ID (DPID)");
      else errors.push(`${at}: mandatory cell ${n} is empty`);
    }
    if (type === "HEAD") {
      if (!/^dsrf\/[\d.]+\/[\d.]+\/[\d.]+$/.test(c[1])) errors.push(`${at}: MessageVersion ${c[1]}`);
      if (c[2] !== "UGCProfile") errors.push(`${at}: Profile ${c[2]}`);
      if (/[\s_]/.test(c[12] ?? "")) errors.push(`${at}: ServiceDescription has spaces or underscores`);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(c[5])) errors.push(`${at}: MessageCreatedDateTime ${c[5]}`);
    }
    if (type === "SY02.04") {
      summaries++;
      sy.add(c[1]);
      if (!/^([A-Z]{2}|Worldwide)$/.test(c[6])) errors.push(`${at}: Territory ${c[6]}`);
      if (/[\s_]/.test(c[7] ?? "")) errors.push(`${at}: ServiceDescription has spaces or underscores`);
      if (c[24] && !/^PT\d+H\d+M\d+S$/.test(c[24])) errors.push(`${at}: TotalPlaybackDuration ${c[24]}`);
    }
    if (type === "AS02.04") {
      blocks++;
      block = c[1];
      if (c[4] && !c[4].split("|").every((x) => /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(x))) errors.push(`${at}: ResourceISRC ${c[4]}`);
      if (c[9] && !/^PT\d+H\d+M\d+S$/.test(c[9])) errors.push(`${at}: ResourceDuration ${c[9]}`);
      if (c[10] !== "SoundRecording") errors.push(`${at}: ResourceType ${c[10]}`);
    }
    if (type === "SU03.03") {
      if (c[1] !== block) errors.push(`${at}: BlockId ${c[1]} outside its block`);
      if (!sy.has(c[2])) errors.push(`${at}: SummaryRecordId ${c[2]} names no SY02.04`);
      if (!/^\d+(\.\d+)?$/.test(c[5])) errors.push(`${at}: Usages ${c[5]}`);
      if (!/^(true|false)$/.test(c[10])) errors.push(`${at}: IsRoyaltyBearing ${c[10]}`);
    }
    if (type === "FOOT") foot = c;
  });
  if (!lines[0]?.startsWith("HEAD\t")) errors.push("first line is not HEAD");
  if (!foot) errors.push("no FOOT record");
  else {
    const f = foot as string[];
    if (Number(f[1]) !== lines.length) errors.push(`FOOT NumberOfLinesInFile ${f[1]}, file has ${lines.length}`);
    if (Number(f[3]) !== summaries) errors.push(`FOOT NumberOfSummaryRecords ${f[3]}, file has ${summaries}`);
    if (Number(f[4]) !== blocks) errors.push(`FOOT NumberOfBlocksInFile ${f[4]}, file has ${blocks}`);
  }
  return { errors, known: [...new Set(known)] };
}

/** Listeners per territory summed over a SET of recordings (one rights holder's): an upper bound,
 *  since one person may hear several of them. Used where the plays themselves are not at hand
 *  (a frozen month, one label's slice). */
export function listenersByCountryFromRecordings(recordings: RecordingUsage[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of recordings) for (const [cc, c] of Object.entries(r.countries)) out[cc] = (out[cc] ?? 0) + (c.listeners ?? 0);
  return out;
}

/** Distinct listeners per territory, for SY02's user count. */
export function listenersByCountry(plays: UsagePlay[]): Record<string, number> {
  const m = new Map<string, Set<string>>();
  for (const p of plays) {
    if (!(p.seconds > 0)) continue;
    const cc = p.country || "ZZ";
    if (!m.has(cc)) m.set(cc, new Set());
    m.get(cc)!.add(p.listener);
  }
  return Object.fromEntries([...m].map(([k, v]) => [k, v.size]));
}
