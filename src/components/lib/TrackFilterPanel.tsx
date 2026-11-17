import { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { SpineContext } from "../../App/spine";
import { activeCount, bpmWindow, CAMELOT_KEYS, compatibleKeys, fmtLength, parseLength, type TrackFilter } from "./trackFilter";
import { RangeSlider } from "./RangeSlider";

// ★ THE FILTERS BUTTON AND ITS PANEL (operator, 2026-11-16: "at 1600 songs the library becomes
// impossible to nav … filter by bpm ranges and time ranges and keys … possibly replaces stemmed/cached
// standalone buttons"; 2026-11-17: "for tempo and length the spill into a second line doesn't look
// good … better more intuitive ui primitives … to set a range, and treat a/b filters as primaries at
// the top of the menu that filter tempo and key, where a/b matches are somehow highlighted").
//
// Read top to bottom, most decisive first:
//   MATCH   — one tap per deck: a tempo window ±6 % around what it is playing AND the keys that mix
//             with it. The deck's own colour lights the one that is on.
//   TEMPO / LENGTH — one line each: a two-handle slider (an end at its extreme is open) and the values
//             it holds, which can also be typed. The decks' tempos are marked on the tempo track.
//   KEY     — the Camelot wheel flat: minor across the top, major under it. Each deck's key carries
//             its letter in its colour; the keys a match picked are lit.
//   POOL    — Cached / Stemmed, the old chips.
// The logic is trackFilter.ts; this only edits a TrackFilter.

const BPM_MIN = 60;
const BPM_MAX = 200;
const LEN_MAX = 12 * 60; // the slider's open top: "12:00 and longer"

type Props = {
  filter: TrackFilter;
  onChange: (f: TrackFilter) => void;
  shown: number;
  total: number;
  /** Each deck's colour, for the MATCH buttons, the tempo marks and the key badges. */
  deckColors?: { A?: string; B?: string };
};

export function TrackFilterPanel({ filter, onChange, shown, total, deckColors }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const spine = useContext(SpineContext); // null outside the app (tests): no decks to match
  const n = activeCount(filter);
  const set = (patch: Partial<TrackFilter>) => onChange({ ...filter, ...patch });

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); // claimed: the board's Escape leaves it alone
      setOpen(false);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [open]);

  // Keep the panel on screen: it hangs from the button, which on a phone is not at the screen's edge.
  const panelRef = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    if (!open) return setShift(0);
    const el = panelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = r.left - shift;
    const vw = document.documentElement.clientWidth;
    let dx = 0;
    if (left < 12) dx = 12 - left;
    else if (left + r.width > vw - 12) dx = vw - 12 - (left + r.width);
    if (dx !== shift) setShift(dx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const deckInfo = (id: "A" | "B") => {
    const d = spine?.engine.deck(id);
    if (!d) return null;
    const bpm = d.effectiveBpm;
    const key = d.liveKey?.camelot ?? null;
    return bpm || key ? { id, bpm, key, color: deckColors?.[id] ?? "var(--accent)" } : null;
  };
  const decks = [deckInfo("A"), deckInfo("B")].filter((d): d is NonNullable<typeof d> => !!d);

  const keys = new Set(filter.keys ?? []);
  const toggleKey = (k: string) => {
    const next = new Set(keys);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    set({ keys: [...next], match: undefined });
  };
  const match = (d: (typeof decks)[number]) => {
    if (filter.match === d.id) return onChange({ ...filter, bpmMin: undefined, bpmMax: undefined, keys: [], match: undefined });
    onChange({
      ...filter,
      ...(d.bpm ? bpmWindow(d.bpm) : { bpmMin: undefined, bpmMax: undefined }),
      keys: d.key ? compatibleKeys(d.key) : [],
      match: d.id,
    });
  };
  const num = (s: string): number | undefined => {
    const v = Number(s);
    return s.trim() && Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const matchColor = decks.find((d) => d.id === filter.match)?.color;

  return (
    <span className="tt-filters" ref={rootRef}>
      <button
        className={`tt-chip tt-filters-btn ${n ? "on" : ""}`}
        aria-expanded={open}
        aria-label={n ? `Filters, ${n} on` : "Filters"}
        title="Filter by deck, tempo, length, key and what is cached"
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M2 3.5h12M4.5 8h7M7 12.5h2" />
        </svg>
        <span className="tt-chip-label">Filters</span>
        {n > 0 && <span className="tt-filters-n">{n}</span>}
      </button>
      {open && (
        <div
          className="tt-filters-panel"
          role="dialog"
          aria-label="Filters"
          ref={panelRef}
          style={{ ...(shift ? { transform: `translateX(${shift}px)` } : {}), ...(matchColor ? { ["--match" as string]: matchColor } : {}) } as CSSProperties}
        >
          {decks.length > 0 && (
            <div className="tf-row">
              <span className="tf-label">MATCH</span>
              <span className="tf-match">
                {decks.map((d) => (
                  <button
                    key={d.id}
                    className={`tf-deck ${filter.match === d.id ? "on" : ""}`}
                    style={{ ["--deck" as string]: d.color } as CSSProperties}
                    aria-pressed={filter.match === d.id}
                    title={`Tracks that mix with deck ${d.id}: tempo ±6 % around ${d.bpm ? d.bpm.toFixed(1) : "—"} BPM and the keys that sit with ${d.key ?? "—"}`}
                    onClick={() => match(d)}
                  >
                    <span className="tf-deck-id">{d.id}</span>
                    <span className="tf-deck-info">
                      {d.bpm ? d.bpm.toFixed(1) : "—"}
                      <span className="tf-deck-sep">·</span>
                      {d.key ?? "—"}
                    </span>
                  </button>
                ))}
              </span>
            </div>
          )}
          <div className="tf-row">
            <span className="tf-label">TEMPO</span>
            <RangeSlider
              label="Tempo"
              min={BPM_MIN}
              max={BPM_MAX}
              step={0.5}
              lo={filter.bpmMin}
              hi={filter.bpmMax}
              marks={decks.filter((d) => d.bpm).map((d) => ({ at: d.bpm!, label: d.id, color: d.color }))}
              onChange={(lo, hi) => set({ bpmMin: lo, bpmMax: hi, match: undefined })}
            />
            <span className="tf-vals">
              <input className="tf-val" inputMode="decimal" placeholder="any" value={filter.bpmMin ?? ""} onChange={(e) => set({ bpmMin: num(e.target.value), match: undefined })} aria-label="Lowest BPM" />
              <span className="tf-dash">–</span>
              <input className="tf-val" inputMode="decimal" placeholder="any" value={filter.bpmMax ?? ""} onChange={(e) => set({ bpmMax: num(e.target.value), match: undefined })} aria-label="Highest BPM" />
            </span>
            <button className={`tf-toggle ${filter.halfDouble ? "on" : ""}`} aria-pressed={!!filter.halfDouble} title="Also show tracks at half or double the tempo window" onClick={() => set({ halfDouble: !filter.halfDouble })}>
              ½·2×
            </button>
          </div>
          <div className="tf-row">
            <span className="tf-label">LENGTH</span>
            <RangeSlider
              label="Length"
              min={0}
              max={LEN_MAX}
              step={15}
              lo={filter.lenMin}
              hi={filter.lenMax}
              onChange={(lo, hi) => set({ lenMin: lo, lenMax: hi })}
            />
            <span className="tf-vals">
              <LengthField value={filter.lenMin} label="Shortest length" onChange={(v) => set({ lenMin: v })} />
              <span className="tf-dash">–</span>
              <LengthField value={filter.lenMax} label="Longest length" onChange={(v) => set({ lenMax: v })} />
            </span>
            <span className="tf-toggle-spacer" aria-hidden="true" />
          </div>
          <div className="tf-row tf-row-top">
            <span className="tf-label">KEY</span>
            <div className="tf-keys" role="group" aria-label="Keys">
              {CAMELOT_KEYS.map((k) => {
                const on = keys.has(k);
                const owners = decks.filter((d) => d.key === k);
                return (
                  <button key={k} className={`tf-key ${on ? "on" : ""}`} aria-pressed={on} onClick={() => toggleKey(k)} title={owners.length ? `${k} — deck ${owners.map((o) => o.id).join(" & ")}` : k}>
                    {k}
                    {owners.map((o, i) => (
                      <span key={o.id} className="tf-key-deck" style={{ background: o.color, right: `${2 + i * 9}px` } as CSSProperties}>
                        {o.id}
                      </span>
                    ))}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="tf-row">
            <span className="tf-label">POOL</span>
            <span className="tf-pool">
              <button className={`tt-chip ${filter.cached ? "on" : ""}`} aria-pressed={!!filter.cached} title="Only tracks whose audio is cached" onClick={() => set({ cached: !filter.cached })}>
                <span className="pip pip-song" />
                <span className="tt-chip-label">Cached</span>
              </button>
              <button className={`tt-chip ${filter.stemmed ? "on" : ""}`} aria-pressed={!!filter.stemmed} title="Only tracks with separated stems" onClick={() => set({ stemmed: !filter.stemmed })}>
                <span className="pip pip-stems" />
                <span className="tt-chip-label">Stemmed</span>
              </button>
            </span>
          </div>
          <div className="tf-foot">
            <span className="tf-count">{n ? `${shown} of ${total} tracks` : `${total} tracks`}</span>
            <button className="tf-clear" disabled={!n} onClick={() => onChange({})}>
              Clear
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

/** A length bound typed as m:ss or minutes; applied when it parses, left as typed while it doesn't. */
function LengthField({ value, label, onChange }: { value: number | undefined; label: string; onChange: (v: number | undefined) => void }) {
  const [text, setText] = useState(fmtLength(value));
  const ref = useRef<HTMLInputElement>(null);
  // Follow the value when it changes from outside (the slider, Clear), never under the typing hand.
  useEffect(() => {
    if (document.activeElement !== ref.current) setText(fmtLength(value));
  }, [value]);
  return (
    <input
      ref={ref}
      className={`tf-val ${parseLength(text) === null ? "bad" : ""}`}
      placeholder="any"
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
