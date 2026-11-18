// Usage reports built from the ledger (server/db/usage.ts) — pure, so what we tell a rights holder
// is testable.
//
// Two shapes:
//   • aggregateUsage → one row per RECORDING (ISRC when identified, else the source video), with
//     plays, heard seconds, distinct listeners, territories and how it was used. The admin panel's
//     Usage tab and the CSV export read this.
//   • dsrfReport → the same numbers laid out in DDEX DSRF's flat-file shape (HEAD / SY02 / AS02 /
//     SU02 / FOOT, tab-separated), the format labels and collecting societies already ingest from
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

/** The usage laid out as a DSRF single-file report: one summary (SY02) per territory, one block
 *  per recording (AS02 + one SU02 per territory it was heard in). Unidentified recordings are
 *  still reported, keyed by the source video, with an empty ISRC: under-reporting is the failure
 *  a rights holder cannot see, so it is the one this file must not commit. */
export function dsrfReport(recordings: RecordingUsage[], listenersByCountry: Record<string, number>, o: DsrfOptions): string {
  const { start, end } = monthBounds(o.period);
  const lines: string[] = [];
  lines.push(
    row([
      "HEAD", "dsrf/1.3/1.4.1/1.4", "UserGeneratedContentProfile", "1.0", o.messageId,
      o.createdAt.toISOString().replace(/\.\d{3}Z$/, "Z"), 1, 1, start, end, o.senderPartyId ?? "", o.senderName,
      "Handling The Loop usage ledger; DSRF-shaped, not validated against DDEX Part 8",
      o.recipientPartyId ?? "", o.recipientName ?? "",
    ]),
  );
  const territories = [...new Set(recordings.flatMap((r) => Object.keys(r.countries)))].sort();
  const syId = new Map<string, number>();
  territories.forEach((cc, i) => {
    syId.set(cc, i + 1);
    const usages = recordings.reduce((s, r) => s + (r.countries[cc]?.plays ?? 0), 0);
    lines.push(
      row([
        "SY02", i + 1, "Handling The Loop", "", o.commercialModel ?? "FreeOfChargeModel", "Stream", cc,
        "Shared DJ sessions", usages, listenersByCountry[cc] ?? 0, "USD", 0,
      ]),
    );
  });
  let blocks = 0;
  let tx = 0;
  recordings.forEach((r, i) => {
    const blockId = i + 1;
    const ref = `R${blockId}`;
    blocks++;
    lines.push(
      row([
        "AS02", blockId, ref, r.isrc ? r.isrc : `yt:${r.videoIds[0]}`, r.isrc ?? "", r.title ?? "", "",
        r.artist ?? "", "", isoDuration(r.durationSec), "SoundRecording",
      ]),
    );
    for (const [cc, c] of Object.entries(r.countries).sort()) {
      if (!c.plays) continue; // SU02 carries payable streams; short listens stay in the CSV
      lines.push(row(["SU02", blockId, syId.get(cc), ++tx, "", ref, "true", c.plays, "", "", "Stream"]));
    }
  });
  const total = lines.length + 1; // + FOOT
  lines.push(row(["FOOT", total, total, territories.length, blocks, blocks]));
  return lines.join("\n") + "\n";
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
