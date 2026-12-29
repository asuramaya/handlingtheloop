import { useEffect, useRef, useState } from "react";
import { loadUnsaved, saveUnsaved, type Unsaved } from "@htl";

// THE SAVE CONTROL in the Settings header, one for every tab that has something to save. It knows nothing
// about Settings: the open tab's adapter (settings/profileAdapters.tsx) says how to read, apply and store.
//
// ★ IT ALWAYS SAYS WHERE YOU ARE (operator, 2026-12-29: mark it, Save or Revert; "switching away keeps your
// unsaved version one tap away"). Nothing used to show that the settings had moved on from the profile whose
// name stood there, and picking another one threw the changes away. Now:
//   the name alone ........ the settings are that profile's
//   the name with • ....... changed since: ↺ goes back to it, Save keeps the changes in it
//   Custom • .............. changed from the defaults, saved nowhere: Save asks for a name
// Loading, reverting or importing first puts the changed settings aside, as the list's last entry.

export interface ProfileLike {
  id: string;
  name: string;
}

export interface ProfileBarAdapter<P extends ProfileLike, Payload> {
  /** Names this list's put-aside settings on this device. */
  family: string;
  /** Singular noun for prompts: "look", "map". */
  noun: string;
  profiles: P[];
  activeId: string | null;
  /** The list's first entry, and what it puts back. */
  zeroLabel: string;
  zeroPayload: () => Payload;
  /** The live settings, to save. */
  snapshotCurrent: () => Payload;
  /** Are the live settings still the ones in `saved`? */
  isCurrent: (saved: Payload) => boolean;
  payloadOf: (p: P) => Payload;
  buildNew: (name: string, payload: Payload) => P;
  duplicate: (p: P) => P;
  updateProfile: (p: P, payload: Payload) => P;
  parseText: (text: string) => P | null;
  exportText: (p: P) => string;
  /** Trailing text on each entry, e.g. " · DDJ-FLX4". */
  optionSuffix?: (p: P) => string;
  /** Download file extension, e.g. "htltheme.json". */
  fileExt: string;
  /** Replace the list, set the active one, and apply a payload if given. */
  onCommit: (next: { profiles: P[]; activeId: string | null; payload?: Payload }) => void;
}

const CUSTOM = "custom:";
const ASIDE = "aside:";

export function ProfileBar<P extends ProfileLike, Payload>({ adapter }: { adapter: ProfileBarAdapter<P, Payload> }) {
  const { profiles, noun, family } = adapter;
  const active = profiles.find((p) => p.id === adapter.activeId) ?? null;
  const activeId = active?.id ?? null;
  const base = () => (active ? adapter.payloadOf(active) : adapter.zeroPayload());
  const changed = !adapter.isCurrent(base());
  const [aside, setAside] = useState<Unsaved<Payload> | null>(() => loadUnsaved<Payload>(family));
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState<null | "save" | "rename">(null);
  const [armedDelete, setArmedDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  // Opening the namer focuses it: press, type, Enter. A change of profile disarms a pending delete.
  useEffect(() => {
    if (asking) nameRef.current?.focus();
  }, [asking]);
  useEffect(() => {
    setArmedDelete(false);
    setAsking(null);
  }, [activeId]);
  // Outside press / Escape closes the menu. Attached in an effect, so the press that OPENED it has
  // already been and gone and cannot immediately close it again.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement)?.closest?.(".profilebar-menu-wrap")) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); /* claimed: the board's Escape (App/escapeKey.ts) leaves it alone */
      setMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);
  useEffect(() => {
    if (!armedDelete) return;
    const t = window.setTimeout(() => setArmedDelete(false), 4000);
    return () => window.clearTimeout(t);
  }, [armedDelete]);

  const flash = (m: string) => {
    setNote(m);
    window.setTimeout(() => setNote((cur) => (cur === m ? null : cur)), 1800);
  };

  /** Keep the changed settings before something replaces them. */
  const putAside = () => {
    if (!changed) return;
    const u: Unsaved<Payload> = { name: active?.name ?? "Custom", fromId: activeId, payload: adapter.snapshotCurrent() };
    saveUnsaved(family, u);
    setAside(u);
  };
  const dropAside = () => {
    saveUnsaved(family, null);
    setAside(null);
  };

  const load = (id: string) => {
    if (id === CUSTOM) return;
    if (id === ASIDE) {
      if (!aside) return;
      const back = aside;
      if (changed) putAside(); // swap the two
      else dropAside();
      return adapter.onCommit({ profiles, activeId: profiles.some((p) => p.id === back.fromId) ? back.fromId : null, payload: back.payload });
    }
    putAside();
    const p = profiles.find((x) => x.id === id);
    adapter.onCommit({ profiles, activeId: p?.id ?? null, payload: p ? adapter.payloadOf(p) : adapter.zeroPayload() });
  };
  const revert = () => {
    putAside();
    adapter.onCommit({ profiles, activeId, payload: base() });
  };
  const save = () => {
    if (!active) return setAsking("save");
    const updated = adapter.updateProfile(active, adapter.snapshotCurrent());
    adapter.onCommit({ profiles: profiles.map((p) => (p.id === active.id ? updated : p)), activeId });
    flash(`Saved "${active.name}".`);
  };
  // Named in the panel, never by window.prompt: a native dialog takes the whole window, cannot be styled,
  // and is blocked in a sandboxed frame.
  const commitName = (name: string) => {
    const n = name.trim();
    if (!n) return;
    if (asking === "save") {
      const p = adapter.buildNew(n, adapter.snapshotCurrent());
      adapter.onCommit({ profiles: [...profiles, p], activeId: p.id });
      flash(`Saved "${p.name}".`);
    } else if (asking === "rename" && active) {
      adapter.onCommit({ profiles: profiles.map((p) => (p.id === active.id ? { ...p, name: n } : p)), activeId });
    }
    setAsking(null);
  };
  const duplicate = () => {
    if (!active) return;
    const d = adapter.duplicate(active);
    adapter.onCommit({ profiles: [...profiles, d], activeId: d.id }); // the settings, changed or not, stay
  };
  // Delete ARMS first and commits on a second press. The settings in use stay: only the saved copy goes.
  const del = () => {
    if (!active) return;
    if (!armedDelete) return setArmedDelete(true);
    adapter.onCommit({ profiles: profiles.filter((p) => p.id !== active.id), activeId: null });
    setArmedDelete(false);
    flash(`Deleted "${active.name}".`);
  };
  const copy = async () => {
    if (!active) return;
    try {
      await navigator.clipboard.writeText(adapter.exportText(active));
      flash(`Copied "${active.name}".`);
    } catch {
      flash("Copying is blocked here. Use Export.");
    }
  };
  const exportFile = () => {
    if (!active) return;
    const url = URL.createObjectURL(new Blob([adapter.exportText(active)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${active.name.replace(/[^\w.-]+/g, "_")}.${adapter.fileExt}`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const intake = (text: string) => {
    const p = adapter.parseText(text);
    if (!p) return flash(`That is not a saved ${noun}.`);
    putAside();
    adapter.onCommit({ profiles: [...profiles, p], activeId: p.id, payload: adapter.payloadOf(p) });
    flash(`Imported "${p.name}".`);
  };
  const paste = async () => {
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      return flash("Pasting is blocked here. Use Import.");
    }
    if (text.trim()) intake(text);
    else flash("Nothing to paste.");
  };

  // Only what can be done now: the verbs that need a saved profile are absent without one, not greyed.
  const GROUPS: { label: string; run: () => void; danger?: boolean }[][] = [
    [
      { label: "Save as…", run: () => setAsking("save") },
      ...(active
        ? [
            { label: "Rename…", run: () => setAsking("rename") },
            { label: "Duplicate", run: duplicate },
            { label: armedDelete ? "Sure?" : "Delete", run: del, danger: true },
          ]
        : []),
    ],
    [
      ...(active
        ? [
            { label: "Copy", run: copy },
            { label: "Export file", run: exportFile },
          ]
        : []),
      { label: "Paste", run: paste },
      { label: "Import file", run: () => fileRef.current?.click() },
    ],
  ];

  const custom = changed && !active;
  return (
    <div className="profilebar compact">
      <select className={`profilebar-select ${changed ? "changed" : ""}`} value={custom ? CUSTOM : activeId ?? ""} onChange={(e) => load(e.target.value)} aria-label={`Saved ${noun}`}>
        {custom && <option value={CUSTOM}>• Custom</option>}
        <option value="">{adapter.zeroLabel}</option>
        {profiles.map((p) => (
          <option key={p.id} value={p.id}>
            {changed && p.id === activeId ? "• " : ""}
            {p.name}
            {adapter.optionSuffix?.(p) ?? ""}
          </option>
        ))}
        {aside && <option value={ASIDE}>↩ {aside.name}, not saved</option>}
      </select>
      {changed && (
        <>
          <button className="profilebar-menu-btn" onClick={revert} aria-label={`Back to ${active?.name ?? adapter.zeroLabel}`} title={`Back to ${active?.name ?? adapter.zeroLabel}`}>
            ↺
          </button>
          <button className="profilebar-menu-btn save" onClick={save}>
            Save
          </button>
        </>
      )}
      <span className="profilebar-menu-wrap">
        <button className={`profilebar-menu-btn ${menuOpen ? "on" : ""}`} aria-label={`Manage saved ${noun}`} aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
          ⋯
        </button>
        {menuOpen && (
          <div className="profilebar-menu" role="menu">
            {GROUPS.map((g, i) => (
              <div key={i} className="profilebar-menu-group">
                {g.map((it) => (
                  <button
                    key={it.danger ? "delete" : it.label}
                    role="menuitem"
                    className={`profilebar-menu-item ${it.danger ? "danger" : ""} ${it.danger && armedDelete ? "armed" : ""}`}
                    onClick={() => {
                      it.run();
                      if (!(it.danger && !armedDelete)) setMenuOpen(false); // Delete arms in place
                    }}
                  >
                    {it.label}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </span>
      {asking && (
        <span className="profilebar-namer">
          <input
            ref={nameRef}
            className="profilebar-name-input"
            defaultValue={asking === "rename" ? (active?.name ?? "") : ""}
            placeholder={`Name this ${noun}`}
            aria-label={`Name this ${noun}`}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitName((e.target as HTMLInputElement).value);
              if (e.key === "Escape") {
                e.preventDefault(); /* claimed, as above */
                setAsking(null);
              }
            }}
          />
          <button className="hw-btn small" onClick={() => commitName(nameRef.current?.value ?? "")}>Save</button>
          <button className="hw-btn small" onClick={() => setAsking(null)}>Cancel</button>
        </span>
      )}
      <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void f.text().then(intake); }} />
      {note && <span className="profilebar-note compact">{note}</span>}
    </div>
  );
}
