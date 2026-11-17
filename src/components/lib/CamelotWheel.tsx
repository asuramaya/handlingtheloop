import type { CSSProperties } from "react";

// ★ THE CAMELOT WHEEL, FOR PICKING KEYS (operator, 2026-11-17: "for key selection, i wonder if we could
// pull off a camelot wheel and the camelot system"). The system a DJ already reads: twelve positions
// round the clock, majors (B) on the outer ring, minors (A) on the inner one, so what mixes is what
// TOUCHES — the neighbours on the same ring (±1, a fifth) and the one straight across (the relative).
// Each segment wears the hue the library's key column uses (MetaChip keyHue: 30° per step), a picked
// key is lit full, and a deck's own key is ringed in the deck's colour with its letter on the rim.

type Deck = { id: string; key: string | null; color: string };

const CX = 100;
const CY = 100;
const R_IN = 34; // centre hole
const R_MID = 64; // minor (A) | major (B)
const R_OUT = 94;

const hue = (n: number) => ((n - 1) * 30 + 165) % 360;
// 12 at the top, clockwise: position n sits at (n mod 12) × 30°.
const angle = (n: number) => (((n % 12) * 30 - 90) * Math.PI) / 180;
const pt = (r: number, a: number) => [CX + r * Math.cos(a), CY + r * Math.sin(a)] as const;

function segment(n: number, r0: number, r1: number): string {
  const a0 = angle(n) - Math.PI / 12;
  const a1 = angle(n) + Math.PI / 12;
  const [x0, y0] = pt(r1, a0);
  const [x1, y1] = pt(r1, a1);
  const [x2, y2] = pt(r0, a1);
  const [x3, y3] = pt(r0, a0);
  return `M${x0} ${y0} A${r1} ${r1} 0 0 1 ${x1} ${y1} L${x2} ${y2} A${r0} ${r0} 0 0 0 ${x3} ${y3}Z`;
}

export function CamelotWheel({ selected, onToggle, onClear, decks }: { selected: ReadonlySet<string>; onToggle: (key: string) => void; onClear: () => void; decks: Deck[] }) {
  const cells: { key: string; n: number; minor: boolean }[] = [];
  for (let n = 1; n <= 12; n++) {
    cells.push({ key: `${n}B`, n, minor: false });
    cells.push({ key: `${n}A`, n, minor: true });
  }
  return (
    <svg className="cw" viewBox="-8 -8 216 216" role="group" aria-label="Keys, Camelot wheel">
      {cells.map(({ key, n, minor }) => {
        const on = selected.has(key);
        const owners = decks.filter((d) => d.key?.toUpperCase() === key);
        const [r0, r1] = minor ? [R_IN, R_MID] : [R_MID, R_OUT];
        const [lx, ly] = pt((r0 + r1) / 2, angle(n));
        return (
          <g
            key={key}
            className={`cw-seg ${on ? "on" : ""} ${owners.length ? "deck" : ""}`}
            style={{ ["--h" as string]: String(hue(n)), ["--l" as string]: minor ? "52%" : "62%", ["--deck" as string]: owners[0]?.color ?? "transparent" } as CSSProperties}
            role="button"
            tabIndex={0}
            aria-pressed={on}
            aria-label={`${key}${owners.length ? `, deck ${owners.map((o) => o.id).join(" and ")}` : ""}`}
            onClick={() => onToggle(key)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onToggle(key);
              }
            }}
          >
            <path d={segment(n, r0, r1)} />
            {/* The key's colour, as a strip along the segment's outer edge: it still says where on the
                wheel this is (the same hue as the list's key column) without filling the segment, so it
                never competes with a deck's colour or the picked state (operator, 2026-11-17: "these
                color combinations are hard to read … it clashes with deck colors"). */}
            <path className="cw-band" d={segment(n, r1 - 4, r1 - 1)} />
            <text x={lx} y={ly} dominantBaseline="central" textAnchor="middle">
              {key}
            </text>
          </g>
        );
      })}
      {/* Each deck's letter on the rim of its key's segment (outside for a major, inside the hole for
          a minor), side by side when both decks sit on one key. */}
      {decks.flatMap((d, i) => {
        const k = d.key?.toUpperCase();
        const m = k ? /^(\d{1,2})([AB])$/.exec(k) : null;
        if (!m) return [];
        const n = Number(m[1]);
        const minor = m[2] === "A";
        const sameKey = decks.filter((o) => o.key?.toUpperCase() === k);
        const idx = sameKey.indexOf(d);
        const spread = sameKey.length > 1 ? (idx - (sameKey.length - 1) / 2) * 0.17 : 0;
        const [bx, by] = pt(minor ? R_IN - 1 : R_OUT + 1, angle(n) + spread);
        return [
          <g key={`badge-${d.id}-${i}`} className="cw-badge" style={{ ["--deck" as string]: d.color } as CSSProperties} aria-hidden="true">
            <rect x={bx - 8} y={by - 8} width={16} height={16} rx={4} />
            <text x={bx} y={by} dominantBaseline="central" textAnchor="middle">
              {d.id}
            </text>
          </g>,
        ];
      })}
      <g className={`cw-hub ${selected.size ? "on" : ""}`} role="button" tabIndex={0} aria-label={selected.size ? "Any key (clear)" : "Any key"} onClick={onClear} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onClear())}>
        <circle cx={CX} cy={CY} r={R_IN - 12} />
        <text x={CX} y={CY - (selected.size ? 4 : 0)} dominantBaseline="central" textAnchor="middle">
          {selected.size ? `${selected.size} key${selected.size === 1 ? "" : "s"}` : "any key"}
        </text>
        {selected.size > 0 && (
          <text className="cw-hub-sub" x={CX} y={CY + 8} dominantBaseline="central" textAnchor="middle">
            clear
          </text>
        )}
      </g>
    </svg>
  );
}
