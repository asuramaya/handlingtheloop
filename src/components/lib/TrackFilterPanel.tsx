import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SpineContext } from "../../App/spine";
import { activeCount, bpmWindow, CAMELOT_KEYS, compatibleKeys, fmtLength, parseLength, type TrackFilter } from "./trackFilter";

// ★ THE FILTERS BUTTON AND ITS PANEL (operator, 2026-11-16: "at 1600 songs the library becomes
// impossible to nav … filter by bpm ranges and time ranges and keys, this is a new ui element … it
// possibly replaces stemmed/cached standalone buttons"). One button in the filter field, where the two
// chips were, with the number of conditions on it; the panel under it holds every condition: a tempo
// window (typed, or ±6 % around what a deck is playing), half/double time, a length window, the 24
// Camelot keys (or "the keys that mix with deck A"), and the old Cached / Stemmed toggles. The logic
// is trackFilter.ts; this only edits a TrackFilter.

type Props = {
  filter: TrackFilter;
  onChange: (f: TrackFilter) => void;
  /** "n of N" while anything is on. */
  shown: number;
  total: number;
};

export function TrackFilterPanel({ filter, onChange, shown, total }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const spine = useContext(SpineContext); // null outside the app (tests): the deck presets just hide
  const n = activeCount(filter);
  const set = (patch: Partial<TrackFilter>) => onChange({ ...filter, ...patch });

  // Close on a click outside or Escape (claimed, so the board's Escape leaves it alone).
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [open]);

  // Keep the panel on screen. It hangs from the button's right edge, which on a phone is not the
  // screen's (measured: the panel ran ~130 px off the left). Shift it back in, 12 px from the edge.
  const panelRef = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    if (!open) return setShift(0);
    const el = panelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = r.left - shift; // where it sits unshifted
    const vw = document.documentElement.clientWidth;
    let dx = 0;
    if (left < 12) dx = 12 - left;
    else if (left + r.width > vw - 12) dx = vw - 12 - (left + r.width);
    if (dx !== shift) setShift(dx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const deck = (id: "A" | "B") => {
    const d = spine?.engine.deck(id);
    if (!d) return null;
    return { bpm: d.effectiveBpm, key: d.liveKey?.camelot ?? null };
  };
  const decks = (["A", "B"] as const).map((id) => ({ id, info: deck(id) })).filter((d) => d.info && (d.info.bpm || d.info.key));

  const num = (s: string): number | undefined => {
    const v = Number(s);
    return s.trim() && Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const keys = new Set(filter.keys ?? []);
  const toggleKey = (k: string) => {
    const next = new Set(keys);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    set({ keys: [...next] });
  };

  return (
    <span className="tt-filters" ref={rootRef}>
      <button
        className={`tt-chip tt-filters-btn ${n ? "on" : ""}`}
        aria-expanded={open}
        aria-label={n ? `Filters, ${n} on` : "Filters"}
        title="Filter by tempo, length, key and what is cached"
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M2 3.5h12M4.5 8h7M7 12.5h2" />
        </svg>
        <span className="tt-chip-label">Filters</span>
        {n > 0 && <span className="tt-filters-n">{n}</span>}
      </button>
      {open && (
        <div className="tt-filters-panel" role="dialog" aria-label="Filters" ref={panelRef} style={shift ? { transform: `translateX(${shift}px)` } : undefined}>
          <div className="tf-row">
            <span className="tf-label">TEMPO</span>
            <input className="tf-num" inputMode="decimal" placeholder="min" value={filter.bpmMin ?? ""} onChange={(e) => set({ bpmMin: num(e.target.value) })} aria-label="Lowest BPM" />
            <span className="tf-dash">–</span>
            <input className="tf-num" inputMode="decimal" placeholder="max" value={filter.bpmMax ?? ""} onChange={(e) => set({ bpmMax: num(e.target.value) })} aria-label="Highest BPM" />
            <span className="tf-unit">BPM</span>
            {decks.map(({ id, info }) =>
              info?.bpm ? (
                <button key={id} className="tf-preset" title={`${info.bpm.toFixed(1)} BPM on deck ${id}, ±6 %`} onClick={() => set(bpmWindow(info.bpm!))}>
                  ≈ {id}
                </button>
              ) : null,
            )}
            <label className="tf-check" title="Also show tracks at half or double the window's tempo">
              <input type="checkbox" checked={!!filter.halfDouble} onChange={(e) => set({ halfDouble: e.target.checked })} />
              ½ / 2×
            </label>
          </div>
          <div className="tf-row">
            <span className="tf-label">LENGTH</span>
            <LengthField value={filter.lenMin} placeholder="min" label="Shortest length" onChange={(v) => set({ lenMin: v })} />
            <span className="tf-dash">–</span>
            <LengthField value={filter.lenMax} placeholder="max" label="Longest length" onChange={(v) => set({ lenMax: v })} />
            <span className="tf-unit">m:ss</span>
            <button className="tf-preset" onClick={() => set({ lenMin: undefined, lenMax: 180 })}>&lt; 3:00</button>
            <button className="tf-preset" onClick={() => set({ lenMin: 180, lenMax: 360 })}>3–6</button>
            <button className="tf-preset" onClick={() => set({ lenMin: 360, lenMax: undefined })}>&gt; 6:00</button>
          </div>
          <div className="tf-row tf-keys-head">
            <span className="tf-label">KEY</span>
            {decks.map(({ id, info }) =>
              info?.key ? (
                <button key={id} className="tf-preset" title={`The keys that mix with ${info.key} on deck ${id}`} onClick={() => set({ keys: compatibleKeys(info.key!) })}>
                  mixes with {id}
                </button>
              ) : null,
            )}
            {keys.size > 0 && (
              <button className="tf-preset" onClick={() => set({ keys: [] })}>
                any key
              </button>
            )}
          </div>
          <div className="tf-keys" role="group" aria-label="Keys">
            {CAMELOT_KEYS.map((k) => (
              <button key={k} className={`tf-key ${keys.has(k) ? "on" : ""}`} aria-pressed={keys.has(k)} onClick={() => toggleKey(k)}>
                {k}
              </button>
            ))}
          </div>
          <div className="tf-row">
            <span className="tf-label">POOL</span>
            <button className={`tt-chip ${filter.cached ? "on" : ""}`} aria-pressed={!!filter.cached} title="Only tracks whose audio is cached" onClick={() => set({ cached: !filter.cached })}>
              <span className="pip pip-song" />
              <span className="tt-chip-label">Cached</span>
            </button>
            <button className={`tt-chip ${filter.stemmed ? "on" : ""}`} aria-pressed={!!filter.stemmed} title="Only tracks with separated stems" onClick={() => set({ stemmed: !filter.stemmed })}>
              <span className="pip pip-stems" />
              <span className="tt-chip-label">Stemmed</span>
            </button>
          </div>
          <div className="tf-foot">
            <span className="tf-count">{n ? `${shown} of ${total} tracks` : `${total} tracks`}</span>
            <button className="tf-preset" disabled={!n} onClick={() => onChange({})}>
              Clear all
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

/** A length bound typed as m:ss or minutes; applied when it parses, left as typed while it doesn't. */
function LengthField({ value, placeholder, label, onChange }: { value: number | undefined; placeholder: string; label: string; onChange: (v: number | undefined) => void }) {
  const [text, setText] = useState(fmtLength(value));
  const ref = useRef<HTMLInputElement>(null);
  // Follow the value when it changes from outside (a preset, Clear all), never under the typing hand.
  useEffect(() => {
    if (document.activeElement !== ref.current) setText(fmtLength(value));
  }, [value]);
  return (
    <input
      ref={ref}
      className={`tf-num ${parseLength(text) === null ? "bad" : ""}`}
      placeholder={placeholder}
      aria-label={label}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseLength(e.target.value);
        if (v !== null) onChange(v);
      }}
      onBlur={() => setText(fmtLength(value))}
    />
  );
}
