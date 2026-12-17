// Per-effect user presets, stored client-side (localStorage), keyed by effect kind so a
// preset is shared across both decks. Minimal by design: a built-in "Default" (the device's
// reset state, not stored here) plus user-saved snapshots of the current param set. The
// menu that drives this lives in FxStrip (right-click an effect tab).

export interface FxPreset {
  name: string;
  params: Record<string, number>;
  /** The stems of the chain it was saved from (chain bits 1 DRUM 2 BASS 4 VOICE 8 INST). Absent or 0:
   *  saved on the master or before tagging, so it fits every chain. */
  stems?: number;
}

/** Does a preset tagged `presetStems` belong in the menu of a chain taking `chainStems`? (operator,
 *  2026-12-16: "if the chain is V then only V presets show"). A chain taking no stems (the master, a
 *  send) shows everything; an untagged preset shows everywhere; otherwise they must share a stem. */
export const presetFitsStems = (presetStems: number | undefined, chainStems: number): boolean => !chainStems || !presetStems || (presetStems & chainStems) !== 0;

// ★ SECTIONS ARE ROWS, NOT A TAXONOMY. A user's saved bank grows past what one list can hold, and
// how it wants grouping is nobody's business but theirs — so a SEPARATOR is simply another entry in
// the same array, and membership is IMPLICIT FROM ORDER: a preset belongs to whatever separator
// precedes it, and anything above the first one is ungrouped.
//
//   [ preset, preset, {sep:"DROPS"}, preset, preset, {sep:"FILTERS"}, preset ]
//
// The alternative — a `group: "..."` field on each preset — leaves the ORDER OF THE GROUPS
// undefined, so it needs a second ordering invented alongside it, and it needs a null-group special
// case for ungrouped ones. This way the stored array IS the rendered order, empty sections are
// legal (delete the last preset under a heading mid-set and the heading waits for you), and
// deleting a separator is non-destructive: its presets rejoin the ungrouped run.
//
// ★ FORWARD-COMPATIBLE BY ACCIDENT AND THEN ON PURPOSE: loadFxPresets() has always filtered on
// `p.params && typeof p.params === "object"`, so a build that predates sections drops separator
// rows rather than choking on them, and every existing caller that only wants PRESETS keeps
// working unchanged. Only the menu reads rows.
// ★ A SECTION IS A CONTAINER, NOT A MARKER. The first version made a separator a row in a flat
// array and let membership fall out of ORDER — which is compact, and cannot express the one thing
// the operator asked for next: a preset sitting AFTER a section at the top level. In a flat list a
// row after a separator IS in that section, by definition, so the top level could only ever be
// "loose presets, then every section". Sections nest now, one level deep, and the top level holds
// presets and sections interleaved in whatever order you drag them into.
//
// The flat shape is still what the FACTORY banks are AUTHORED in (a literal with separators reads
// far better in source than nested arrays) and it is still what older saved banks hold — foldRows()
// turns either into the nested one on the way in, so there is exactly one shape in memory.
export interface FxSep {
  name: string;
  sep: true;
}
/** A FACTORY preset, placed in your arrangement. It stores only the name — the params stay in
 *  code, so a fixed or improved factory preset reaches you through this reference instead of
 *  being frozen at whatever version seeded your browser. Editing one MATERIALISES it: the ref
 *  becomes a plain FxPreset you own, and the untouched original is still in code to revert to. */
export interface FxRef {
  ref: string;
}
/** A leaf BODY: an effect preset, or a chain preset. Both are `{ name, … }`, which is all the
 *  arrangement engine ever asks of them. */
export type FxBody = FxPreset | ChainPreset;
export type FxLeaf = FxBody | FxRef;
export interface FxGroup extends FxSep {
  items: FxLeaf[];
}
export type FxRow = FxLeaf | FxGroup;
/** How a row is addressed: [i] at the top level, [g, i] inside the group at top-level index g. */
export type FxPath = [number] | [number, number];

// Deliberately loose in their argument: these also run over the AUTHORED flat shape (FxSep, no
// items) on the way in, and over raw parsed JSON. Narrow going out, permissive coming in.
export const isGroup = (r: unknown): r is FxGroup => !!r && (r as FxSep).sep === true;
export const isRef = (r: unknown): r is FxRef => typeof (r as FxRef)?.ref === "string";
export const isSep = isGroup; // the old name, kept for callers that only ask "is this a heading?"
export const leafName = (r: FxLeaf): string => (isRef(r) ? r.ref : r.name);
export const rowName = (r: FxRow): string => (isGroup(r) ? r.name : leafName(r));

/** Fold the AUTHORED / STORED flat shape into the nested one: leaves before the first heading stay
 *  at the top level, and each heading swallows the leaves that follow it.
 *
 *  ★ IT MUST DETECT NESTED INPUT AND PASS IT THROUGH, not re-fold it. Folding is exactly the rule
 *  the nesting exists to escape — "a leaf after a heading is inside it" — so running it over an
 *  already-nested bank silently swallows every top-level preset that sits after a section, which is
 *  the one arrangement the flat model could not express and the whole reason for this shape. A
 *  heading that carries an `items` array is a container and has already been folded. */
export function foldRows(flat: readonly (FxLeaf | FxSep | FxGroup)[]): FxRow[] {
  const nested = flat.some((r) => isGroup(r) && Array.isArray((r as FxGroup).items));
  if (nested) return flat.map((r): FxRow => (isGroup(r) ? { name: r.name, sep: true, items: [...((r as FxGroup).items ?? [])] } : (r as FxLeaf)));
  const out: FxRow[] = [];
  let cur: FxGroup | null = null;
  for (const r of flat) {
    if (isGroup(r)) {
      cur = { name: r.name, sep: true, items: [] };
      out.push(cur);
    } else if (cur) cur.items.push(r as FxLeaf);
    else out.push(r as FxLeaf);
  }
  return out;
}

/** What is stored per kind. `rows` is the ARRANGEMENT — exactly what the menu shows, in order.
 *  `gone` is the suppression set: factory presets you deleted outright.
 *
 *  ★ TOMBSTONES LIVE OUTSIDE `rows` ON PURPOSE. Absence from the arrangement means "new — append
 *  it", which is the whole freshness mechanism; a deleted factory preset would otherwise come
 *  straight back on the next resolve. */
export interface FxBank {
  rows: FxRow[];
  gone: string[];
}

const validLeaf = (p: unknown): boolean => {
  const r = p as { name?: unknown; ref?: unknown; params?: unknown; kinds?: unknown };
  if (!r) return false;
  if (typeof r.ref === "string") return true;
  if (typeof r.name !== "string") return false;
  // Two leaf BODIES share this engine: an effect preset (params) and a chain preset (kinds). The
  // arrangement itself only ever reads `name` — refs, tombstones, sections and freshness are all
  // name-keyed — so widening it here is the whole cost of giving chains the same bank.
  return (!!r.params && typeof r.params === "object") || Array.isArray(r.kinds);
};
const validRow = (p: unknown): boolean => {
  const r = p as { name?: unknown; sep?: unknown; items?: unknown };
  if (r && r.sep === true) return typeof r.name === "string";
  return validLeaf(p);
};

/** The bank as stored. Reads every shape this has ever had — a bare array of presets (before
 *  sections), a flat array with separators (before nesting), or the nested one — and folds them all
 *  to nested. No version stamp, no upgrade step, no rewrite until you next edit something. */
export function loadFxBank(kind: string): FxBank {
  try {
    const raw = localStorage.getItem(KEY(kind));
    if (!raw) return { rows: [], gone: [] };
    const v = JSON.parse(raw);
    const rows = Array.isArray(v) ? v : Array.isArray(v?.rows) ? v.rows : [];
    const gone = !Array.isArray(v) && Array.isArray(v?.gone) ? (v.gone as unknown[]).filter((n): n is string => typeof n === "string") : [];
    return {
      // Only a section that already HAS items is nested; giving every heading an empty list here made
      // foldRows read the oldest flat shape as nested, and its presets fell out of their sections.
      rows: foldRows(rows.filter(validRow).map((r: FxGroup) => (r.sep === true && Array.isArray(r.items) ? { ...r, items: r.items.filter(validLeaf) } : r))),
      gone,
    };
  } catch {
    return { rows: [], gone: [] };
  }
}

let announce: ((kind: string, bank: FxBank) => void) | null = null;
/** ★ THE SYNC BRIDGE. The bank has to stay synchronous and localStorage-backed — it is read during
 *  render and inside the hardware preset browse, neither of which can await anything — so it is NOT
 *  moved into React settings state. Instead every write announces itself and App mirrors it into
 *  settings.fxBanks, which is what syncs to the account. One direction each way: hydrate on load,
 *  announce on change. Nothing reads back through this, so there is no loop. */
export function onFxBankChange(fn: ((kind: string, bank: FxBank) => void) | null) {
  announce = fn;
}
/** Write the account's banks into the working store. ★ IT IS DIRTY-CHECKED AND IT REPORTS, because
 *  it is no longer a once-on-mount call: the account blob arrives asynchronously (the sign-in
 *  reconcile, the 30s poll, the live account-room broadcast all land AFTER mount), so this runs on
 *  every change to settings.fxBanks. Writing only what actually differs keeps that free, and the
 *  count is what lets the caller tell "a real inbound bank landed" from "the same value again",
 *  which is the difference between a sync and a loop. A kind the blob does not mention is LEFT
 *  ALONE — never cleared — so a device with a bank the account has not seen keeps it. */
export function hydrateFxBanks(banks: Record<string, FxBank> | undefined): number {
  if (!banks) return 0;
  let changed = 0;
  for (const kind in banks) {
    const b = banks[kind];
    if (!b || !Array.isArray(b.rows)) continue;
    try {
      const next = JSON.stringify(b);
      if (localStorage.getItem(KEY(kind)) === next) continue;
      localStorage.setItem(KEY(kind), next);
      changed++;
    } catch {
      /* quota / unavailable — it just won't persist */
    }
  }
  return changed;
}

export function saveFxBank(kind: string, bank: FxBank): FxBank {
  try {
    localStorage.setItem(KEY(kind), JSON.stringify(bank));
  } catch {
    /* quota / unavailable — it just won't persist */
  }
  announce?.(kind, bank);
  return bank;
}

export function loadFxRows(kind: string): FxRow[] {
  return loadFxBank(kind).rows;
}
export function saveFxRows(kind: string, rows: FxRow[]): FxRow[] {
  saveFxBank(kind, { ...loadFxBank(kind), rows });
  return rows;
}

const leavesOf = (rows: readonly FxRow[]): FxLeaf[] => rows.flatMap((r) => (isGroup(r) ? r.items : [r]));

/** ★ THE RESOLVED LIST — the only place refs, tombstones and freshness are reconciled.
 *
 *  1. An empty arrangement resolves to the FACTORY arrangement — the shipped rows and sections, as
 *     references. That is what "premade groups" is: a default arrangement in code, not a copy in
 *     your browser.
 *  2. A ref whose factory preset no longer exists (renamed or retired upstream) drops.
 *  3. Any factory preset neither present nor suppressed is appended under a NEW heading — so a
 *     preset added in a later release still reaches a user who curated their bank a year ago.
 *  ★ "Present" is asked of REFS AND OWNED ROWS ALIKE: editing a factory preset materialises its ref
 *    into an owned row of the same name, and asking only the refs would read that as missing and
 *    append a second copy of it. Editing any factory preset used to duplicate it.
 *  4. A bank saved before references existed has rows but NOT ONE ref — shape-identical to "I
 *     deleted every factory preset". Tombstones tell them apart: deleting always records in `gone`,
 *     so rows + no refs + nothing suppressed predates refs, and the shipped arrangement is merged
 *     in after theirs (minus anything they already hold a same-named copy of). */
export const NEW_SECTION = "NEW";

export function resolveFxRows(kind: string): FxRow[] {
  const bank = loadFxBank(kind);
  const factory = factoryFxRows(kind);
  const byName = new Map<string, FxBody>(leavesOf(factory).filter((r): r is FxBody => !isRef(r)).map((p) => [p.name, p] as const));
  const gone = new Set(bank.gone);
  const shipped: FxRow[] = factory.map((r): FxRow => (isGroup(r) ? { ...r, items: r.items.map((l): FxLeaf => ({ ref: leafName(l) })) } : { ref: leafName(r) }));

  const mineNames = new Set(leavesOf(bank.rows).filter((r): r is FxBody => !isRef(r)).map((p) => p.name));
  const legacy = bank.rows.length > 0 && !leavesOf(bank.rows).some(isRef) && bank.gone.length === 0;
  const merged: FxRow[] = !bank.rows.length
    ? shipped
    : legacy
      ? [...bank.rows, ...shipped.map((r) => (isGroup(r) ? { ...r, items: r.items.filter((l) => !mineNames.has(leafName(l))) } : r)).filter((r) => (isGroup(r) ? r.items.length > 0 : !mineNames.has(leafName(r))))]
      : bank.rows;

  const seen = new Set<string>();
  const keep = (l: FxLeaf): boolean => {
    const n = leafName(l);
    if (isRef(l) && (!byName.has(n) || gone.has(n))) return false;
    seen.add(n);
    return true;
  };
  const out: FxRow[] = [];
  for (const r of merged) {
    if (isGroup(r)) out.push({ ...r, items: r.items.filter(keep) });
    else if (keep(r)) out.push(r);
  }
  const missing = [...byName.keys()].filter((n) => !seen.has(n) && !gone.has(n));
  if (missing.length && bank.rows.length) out.push({ name: NEW_SECTION, sep: true, items: missing.map((n): FxLeaf => ({ ref: n })) });
  return out;
}

/** Resolve a leaf to the preset it stands for — following a ref into the factory bank. */
export function presetOf(kind: string, r: FxLeaf): FxPreset | null {
  const b = bodyOf(kind, r);
  return b && "params" in b ? b : null;
}
/** Resolve a leaf to its BODY, following a ref into the factory bank — whichever kind of body the
 *  bank holds. `presetOf` and `chainOf` are the two typed doors onto this. */
export function bodyOf(kind: string, r: FxLeaf): FxBody | null {
  if (!isRef(r)) return r;
  return (leavesOf(factoryFxRows(kind)).find((f) => !isRef(f) && f.name === r.ref) as FxBody | undefined) ?? null;
}
/** The chain-bank door: a leaf resolved to the chain preset it stands for. */
export function chainOf(r: FxLeaf): ChainPreset | null {
  const b = bodyOf(CHAIN_KIND, r);
  return b && "kinds" in b ? b : null;
}

/** An entry as the menu needs it: the preset to apply, its path, and whether it is still a FACTORY
 *  reference — which decides whether the row offers "revert", and whether deleting it writes a
 *  tombstone or simply drops a row. */
export interface FxEntry {
  p: FxPreset;
  path: FxPath;
  factory: boolean;
}
export function entryOf(kind: string, l: FxLeaf, path: FxPath): FxEntry | null {
  const p = presetOf(kind, l);
  return p ? { p, path, factory: isRef(l) } : null;
}

// ── mutations ────────────────────────────────────────────────────────────────────────────────
// ★ THE ARRANGEMENT HAS TO EXIST BEFORE IT CAN BE EDITED. An untouched bank stores nothing at all
// and resolves to the factory arrangement on the fly, so the very first edit has to write that
// resolved list down first — otherwise the mutation applies to an empty array and silently does
// nothing.
/** ★ EVERY MUTATION EDITS THE LIST THAT IS ON SCREEN. It used to edit the STORED rows whenever any
 *  existed, and fall back to the resolved list only for a bank nobody had touched — but the two are
 *  not the same list. resolve() appends a synthetic "NEW" section holding any factory preset the
 *  stored arrangement predates, so the menu renders one row more than the arrangement has, and from
 *  that row onward every index addressed a DIFFERENT list from the one the operator was pointing
 *  at: a drop into NEW hit `rows[undefined]` and returned silently, and a reorder past it moved the
 *  wrong section. It reads as "this one preset can't be dragged anywhere" — a guard, which it never
 *  was. Resolving here writes the synthetic section down as a real one on the first edit, which is
 *  also the only way it can ever be renamed or dissolved. resolve() is idempotent on its own output
 *  (its rows carry refs, so nothing is re-merged and nothing is missing), so this costs a read. */
function ensureArrangement(kind: string): FxRow[] {
  return structuredClone(resolveFxRows(kind));
}
function atPath(rows: FxRow[], path: FxPath): FxLeaf | FxGroup | undefined {
  const top = rows[path[0]];
  if (path.length === 1) return top;
  return top && isGroup(top) ? top.items[path[1]] : undefined;
}
function takeAt(rows: FxRow[], path: FxPath): FxRow | undefined {
  if (path.length === 1) return rows.splice(path[0], 1)[0];
  const g = rows[path[0]];
  return g && isGroup(g) ? g.items.splice(path[1], 1)[0] : undefined;
}

/** Reorder at the TOP level — presets and sections alike, which is what lets the two interleave. */
export function reorderTop(kind: string, from: number, at: number): FxRow[] {
  const rows = ensureArrangement(kind);
  if (from < 0 || from >= rows.length) return rows;
  const [row] = rows.splice(from, 1);
  rows.splice(from < at ? at - 1 : at, 0, row);
  return saveFxRows(kind, rows);
}
export function reorderInGroup(kind: string, g: number, from: number, at: number): FxRow[] {
  const rows = ensureArrangement(kind);
  const grp = rows[g];
  if (!grp || !isGroup(grp) || from < 0 || from >= grp.items.length) return rows;
  const [it] = grp.items.splice(from, 1);
  grp.items.splice(from < at ? at - 1 : at, 0, it);
  return saveFxRows(kind, rows);
}
/** File a top-level preset into a group — at its END, so a drop onto a closed heading has one
 *  unambiguous meaning. */
export function fileIntoGroup(kind: string, from: number, g: number): FxRow[] {
  const rows = ensureArrangement(kind);
  const src = rows[from];
  const grp = rows[g];
  if (!src || isGroup(src) || !grp || !isGroup(grp)) return rows;
  rows.splice(from, 1);
  grp.items.push(src);
  return saveFxRows(kind, rows);
}
/** Out of a group and back to the top level, immediately after the group it came from — where you
 *  can see it land, rather than at the far end of a list you are not looking at. */
/** Out of a group and back to the top level. ★ `at` IS AN INSERTION POINT IN THE TOP-LEVEL LIST,
 *  and it is what a drop under the pointer supplies — landing every escapee at `g + 1` regardless
 *  of where it was dropped is the same list ignoring you that the drop line exists to prevent.
 *  Nothing is removed from the top level here (the row comes out of a group), so the index needs no
 *  correction. Omitted (the row menu's "move out", which has no pointer) it still lands beside its
 *  old section, which is the only sensible answer when nobody pointed anywhere. */
export function moveOutOfGroup(kind: string, g: number, i: number, at?: number | null): FxRow[] {
  const rows = ensureArrangement(kind);
  const grp = rows[g];
  if (!grp || !isGroup(grp)) return rows;
  const [it] = grp.items.splice(i, 1);
  if (it) rows.splice(at == null ? g + 1 : Math.max(0, Math.min(rows.length, at)), 0, it);
  return saveFxRows(kind, rows);
}

/** Straight from one group into another — the drag the two-window layout makes possible and the
 *  ⇱-then-drag two-step made tedious. A move to the group it is already in is a no-op rather than
 *  a reorder-to-the-end, because a drop on your own heading is a mis-aim, not an instruction. */
export function moveBetweenGroups(kind: string, g: number, i: number, toG: number): FxRow[] {
  const rows = ensureArrangement(kind);
  const from = rows[g];
  const to = rows[toG];
  if (!from || !isGroup(from) || !to || !isGroup(to) || g === toG) return rows;
  const [it] = from.items.splice(i, 1);
  if (it) to.items.push(it);
  return saveFxRows(kind, rows);
}

export function addFxSection(kind: string, name: string): FxRow[] {
  const clean = name.trim();
  if (!clean) return loadFxRows(kind);
  return saveFxRows(kind, [...ensureArrangement(kind), { name: clean, sep: true, items: [] }]);
}
export function renameFxSection(kind: string, g: number, name: string): FxRow[] {
  const clean = name.trim();
  const rows = ensureArrangement(kind);
  const grp = rows[g];
  if (!clean || !grp || !isGroup(grp)) return rows;
  grp.name = clean;
  return saveFxRows(kind, rows);
}
/** Drop the heading, KEEP its presets — they are spliced back in where the group stood. Deleting
 *  several presets is what the row's own delete is for; a container that took its contents with it
 *  would be a destructive act wearing a tidy-up's clothes. */
export function deleteFxSection(kind: string, g: number): FxRow[] {
  const rows = ensureArrangement(kind);
  const grp = rows[g];
  if (!grp || !isGroup(grp)) return rows;
  rows.splice(g, 1, ...grp.items);
  return saveFxRows(kind, rows);
}

/** ★ MATERIALISE — copy-on-write. Editing a factory preset turns its REFERENCE into a preset you
 *  own, the factory original untouched in code behind it. That is what makes revert always possible,
 *  and it is the difference between this and seeding a copy of the bank into the browser. */
export function materialiseFxRow(kind: string, path: FxPath, patch?: { name?: string; params?: Record<string, number> }): FxRow[] {
  const rows = ensureArrangement(kind);
  const cur = atPath(rows, path);
  if (!cur || isGroup(cur)) return rows;
  const base = presetOf(kind, cur);
  if (!base) return rows;
  const next: FxLeaf = { name: patch?.name?.trim() || base.name, params: patch?.params ?? { ...base.params } };
  if (path.length === 1) rows[path[0]] = next;
  else (rows[path[0]] as FxGroup).items[path[1]] = next;
  return saveFxRows(kind, rows);
}
export function revertFxRow(kind: string, path: FxPath): FxRow[] {
  const rows = ensureArrangement(kind);
  const cur = atPath(rows, path);
  if (!cur || isGroup(cur) || isRef(cur)) return rows;
  if (!factoryFxPresets(kind).some((f) => f.name === cur.name)) return rows;
  const next: FxLeaf = { ref: cur.name };
  if (path.length === 1) rows[path[0]] = next;
  else (rows[path[0]] as FxGroup).items[path[1]] = next;
  return saveFxRows(kind, rows);
}
/** Delete a row. A factory preset is TOMBSTONED as well as removed, or the freshness rule hands it
 *  straight back on the next resolve. Anything you own is simply dropped. */
export function deleteFxRow(kind: string, path: FxPath): FxRow[] {
  const bank = { ...loadFxBank(kind), rows: ensureArrangement(kind) };
  const cur = atPath(bank.rows, path);
  if (!cur || isGroup(cur)) return bank.rows;
  const n = leafName(cur);
  if (isRef(cur) || factoryFxPresets(kind).some((f) => f.name === n)) bank.gone = [...new Set([...bank.gone, n])];
  takeAt(bank.rows, path);
  return saveFxBank(kind, bank).rows;
}

/** Restore-to-factory, the SAFE rung: un-suppress every deleted factory preset and drop the edits
 *  that materialised others. Your own presets, your sections and your order all survive. */
export function restoreFxFactory(kind: string): FxBank {
  const back = (l: FxLeaf): FxLeaf => (!isRef(l) && factoryFxPresets(kind).some((f) => f.name === l.name) ? { ref: l.name } : l);
  const rows = ensureArrangement(kind).map((r): FxRow => (isGroup(r) ? { ...r, items: r.items.map(back) } : back(r)));
  return saveFxBank(kind, { rows, gone: [] });
}
/** The heavier rung: throw the arrangement away too. Presets you saved yourself are KEPT — nothing
 *  in a command named "reset arrangement" implies losing them. */
export function resetFxArrangement(kind: string): FxBank {
  const mine = leavesOf(ensureArrangement(kind)).filter((l): l is FxPreset => !isRef(l) && !factoryFxPresets(kind).some((f) => f.name === l.name));
  return saveFxBank(kind, { rows: mine, gone: [] });
}
export function fxBankStats(kind: string): { hidden: number; edited: number; sections: number; own: number } {
  const bank = loadFxBank(kind);
  const factory = factoryFxPresets(kind);
  const leaves = leavesOf(bank.rows);
  return {
    hidden: bank.gone.length,
    edited: leaves.filter((l) => !isRef(l) && factory.some((f) => f.name === l.name)).length,
    sections: bank.rows.filter(isGroup).length,
    own: leaves.filter((l) => !isRef(l) && !factory.some((f) => f.name === l.name)).length,
  };
}

// ★ NO BUILT-IN PRESETS (operator, 2026-12-16: "keep the preset system but remove built in presets").
// The bank is only what you save. The arrangement engine still reads refs and tombstones, so a bank
// stored while built-ins shipped loads cleanly: its references to them simply drop.
export const FACTORY_PRESETS: Record<string, (FxLeaf | FxSep)[]> = {};

/** The built-in factory bank for an effect kind (read-only; [] if none seeded yet). */
export function factoryFxRows(kind: string): FxRow[] {
  return foldRows(kind === CHAIN_KIND ? FACTORY_CHAINS : (FACTORY_PRESETS[kind] ?? []));
}
/** The factory bank's PRESETS alone — the shape every existing caller wants. */
export function factoryFxPresets(kind: string): FxPreset[] {
  return leavesOf(factoryFxRows(kind)).filter((r): r is FxPreset => !isRef(r) && "params" in r);
}

const KEY = (kind: string) => `htl:fxpreset:${kind}`;

/** The bank's PRESETS alone, resolved and in arrangement order. */
export function loadFxPresets(kind: string): FxPreset[] {
  return leavesOf(resolveFxRows(kind))
    .map((r) => presetOf(kind, r))
    .filter((p): p is FxPreset => !!p);
}

/** Find a leaf by the name it presents, ref or owned. */
function pathOfName(rows: FxRow[], name: string): FxPath | null {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (isGroup(r)) {
      const j = r.items.findIndex((l) => leafName(l) === name);
      if (j >= 0) return [i, j];
    } else if (leafName(r) === name) return [i];
  }
  return null;
}

/** Save the current settings under a name. A same-name row is REPLACED IN PLACE rather than dropped
 *  and re-appended — once the list has an order you chose, overwriting must not also move it. */
export function saveFxPreset(kind: string, name: string, params: Record<string, number>, stems = 0): FxPreset[] {
  const clean = name.trim();
  if (!clean) return loadFxPresets(kind);
  const rows = ensureArrangement(kind);
  const path = pathOfName(rows, clean);
  const row: FxPreset = stems ? { name: clean, params, stems } : { name: clean, params };
  if (path) {
    if (path.length === 1) rows[path[0]] = row;
    else (rows[path[0]] as FxGroup).items[path[1]] = row;
  } else rows.push(row);
  saveFxRows(kind, rows);
  return loadFxPresets(kind);
}

export function renameFxPreset(kind: string, oldName: string, newName: string): FxPreset[] {
  const clean = newName.trim();
  if (!clean) return loadFxPresets(kind);
  const path = pathOfName(ensureArrangement(kind), oldName);
  // Renaming a factory preset materialises it: the name is part of what you are changing, and the
  // shipped one keeps its own so a revert still has something to point at.
  if (path) materialiseFxRow(kind, path, { name: clean });
  return loadFxPresets(kind);
}

export function deleteFxPreset(kind: string, name: string): FxPreset[] {
  const path = pathOfName(ensureArrangement(kind), name);
  if (path) deleteFxRow(kind, path);
  return loadFxPresets(kind);
}

export interface ChainPreset {
  name: string;
  stems: number;
  kinds: string[];
}

// ★ THE CHAIN BANK IS A BANK. It was a flat array under its own key with its own four functions —
// yours, then a separate read-only factory block, no sections, no reordering, no revert — which is
// exactly the model the effect banks left behind. It is a `kind` in the arrangement engine now
// (CHAIN_KIND), so it inherits sections, drag order, references, tombstones, revert and
// restore-factory from the same code, and every rule proved on the preset menu applies here by
// construction rather than by being ported again.
export const CHAIN_KIND = "chain";

export const FACTORY_CHAINS: (FxLeaf | FxSep)[] = [];

/** The chain bank's rows, resolved — sections, refs, tombstones and all. */
export function chainRows(): FxRow[] {
  migrateChains();
  return resolveFxRows(CHAIN_KIND);
}
export function factoryChainPresets(): ChainPreset[] {
  return leavesOf(factoryFxRows(CHAIN_KIND)).filter((r): r is ChainPreset => !isRef(r) && "kinds" in r);
}

// ★ THE OLD KEY, READ ONCE. Saved chains lived in a bare array at `htl:chainpresets`; the bank
// lives at the same `htl:fxpreset:<kind>` every effect uses. Migrating on read (not on write) means
// a user who never opens the chain menu still keeps their chains, and the old key is left in place
// rather than deleted — a migration that destroys its own source cannot be re-run or inspected.
const OLD_CHAIN_KEY = "htl:chainpresets";
let migrated = false;
function migrateChains() {
  if (migrated) return;
  migrated = true;
  try {
    if (loadFxBank(CHAIN_KIND).rows.length) return; // already a bank
    const raw = localStorage.getItem(OLD_CHAIN_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw);
    const mine: FxRow[] = (Array.isArray(arr) ? arr : []).filter(validLeaf).map((p) => p as FxLeaf);
    if (!mine.length) return;
    // Theirs first, then the shipped arrangement — the same order resolve() gives a legacy bank.
    saveFxBank(CHAIN_KIND, { rows: [...mine, ...factoryFxRows(CHAIN_KIND)], gone: [] });
  } catch {
    /* unreadable old key — the factory arrangement is a fine place to start */
  }
}

/** Every chain preset the bank holds, resolved and in arrangement order — the shape the old flat
 *  API returned, so callers that only want a list are unchanged. */
export function loadChainPresets(): ChainPreset[] {
  return leavesOf(chainRows())
    .map(chainOf)
    .filter((p): p is ChainPreset => !!p);
}

export function saveChainPreset(name: string, stems: number, kinds: string[]): ChainPreset[] {
  const clean = name.trim();
  if (!clean) return loadChainPresets();
  const rows = ensureArrangement(CHAIN_KIND);
  const body: FxLeaf = { name: clean, stems, kinds: [...kinds] };
  const at = pathOfName(rows, clean); // overwrite a same-name preset, wherever it sits
  if (at) {
    if (at.length === 1) rows[at[0]] = body;
    else (rows[at[0]] as FxGroup).items[at[1]] = body;
  } else rows.push(body);
  saveFxRows(CHAIN_KIND, rows);
  return loadChainPresets();
}

export function deleteChainPreset(name: string): ChainPreset[] {
  const at = pathOfName(ensureArrangement(CHAIN_KIND), name);
  if (at) deleteFxRow(CHAIN_KIND, at);
  return loadChainPresets();
}

export function renameChainPreset(oldName: string, newName: string): ChainPreset[] {
  const clean = newName.trim();
  const at = pathOfName(ensureArrangement(CHAIN_KIND), oldName);
  // materialiseFxRow is the rename: a factory chain renamed becomes YOURS, and the shipped one
  // keeps its own name so a revert still has something to point at.
  if (clean && at) materialiseFxRow(CHAIN_KIND, at, { name: clean });
  return loadChainPresets();
}
