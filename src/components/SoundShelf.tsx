import type { ShelfItem } from "@htl/studio/shelf";

// THE SOUNDS SHELF (studio/shelf.ts) — the song panel's left column: what you can make the song WITH.
// Every card can be DRAGGED onto a track, onto "+ Track" (a new one) or into a session slot, or
// CLICKED: a click starts it as a 4-bar loop on its own track. Three groups, in the order you meet
// them: what you JUST PLAYED (kept without recording), the DECKS (as you hear them now), and the PADS
// you cut. When there is nothing yet, it says where sound comes from.

type Stem = "drums" | "bass" | "vocals" | "other";
const STEM_CHIPS: [Stem, string][] = [
  ["drums", "Drums"],
  ["bass", "Bass"],
  ["vocals", "Vox"],
  ["other", "Inst"],
];

export function SoundShelf({
  items,
  captured,
  takes,
  locked,
  dragSrc,
  onPick,
  stems,
  onStem,
  onChop,
  pads,
  onPad,
}: {
  /** The deck's sampler pads (engine.padBank): empty or full. */
  pads: { i: number; deck: "A" | "B"; label: string; name: string; filled: boolean; canGrab: boolean; sec: number }[];
  /** A pad pressed in the grid: GRAB into an empty one, PLAY a full one, CLEAR it with Shift. */
  onPad: (i: number, how: "grab" | "play" | "clear") => void;
  /** CHOP the deck: its grab, cut at its hits, into a pad beat (opened in the hit grid). */
  onChop: (deck: "A" | "B") => void;
  /** Each deck's stems, on or off (null: that deck has no stems yet). */
  stems: Record<"A" | "B", { name: Stem; on: boolean }[] | null>;
  /** Toggle a deck's stem — Shift solos it — exactly as the deck's own button (the room hears it). */
  onStem: (deck: "A" | "B", stem: Stem, solo: boolean) => void;
  items: ShelfItem[];
  /** Hits played on the pads since the last capture (⟲). */
  captured: number;
  /** Hits in each deck's take loop. */
  takes: { A: number; B: number };
  locked: boolean;
  dragSrc: (src: string) => (e: React.DragEvent) => void;
  /** A click: "capture", "A"/"B" (a take), or "shelf:<key>". */
  onPick: (src: string) => void;
}) {
  const decks = items.filter((i) => !i.key.startsWith("pad:"));
  const padItems = items.filter((i) => i.key.startsWith("pad:"));
  const card = (src: string, label: string, name: string, title: string, cls = "") => (
    <button key={src} className={`shelf-card ${cls}`} draggable={!locked} onDragStart={dragSrc(src)} onClick={() => !locked && onPick(src)} title={title} data-src={src}>
      {label && <b>{label}</b>}
      <span>{name}</span>
    </button>
  );
  const takesThere = takes.A > 0 || takes.B > 0;
  return (
    <aside className="song-shelf" onPointerDown={(e) => e.stopPropagation()}>
      {/* KEEP WHAT YOU PLAY (Live's Capture): always here, always listening — no record button first. */}
      <section>
        <h5>
          Played <i key={captured} className={`shelf-beat ${captured ? "hit" : ""}`} title="Lights with every hit you play — it is listening" aria-hidden />
        </h5>
        {captured > 0 ? (
          card("capture", "⟲ Keep", `${captured} hit${captured > 1 ? "s" : ""}`, "What you just played on the pads", "song-cap ready")
        ) : (
          <div className="shelf-card shelf-listen" title="What you play on the pads lands here">
            <b>⟲ Keep</b>
          </div>
        )}
        {takesThere && (["A", "B"] as const).map((d) => (takes[d] ? card(d, `${d} ⟳`, `deck ${d}'s take loop (${takes[d]} hits)`, `Deck ${d}'s recorded pad loop`, "song-chip") : null))}
      </section>
      {decks.length > 0 && (
        <section>
          <h5>Decks</h5>
          {/* One group per deck: the record, its STEMS right here (pick what you grab without leaving
              the song — the panel covers the deck's own buttons), then its grabs. */}
          {(["A", "B"] as const).map((d) => {
            const mine = decks.filter((i) => i.deck === d);
            if (!mine.length) return null;
            const st = stems[d];
            return (
              <div key={d} className="shelf-deck" data-deck={d}>
                <div className="shelf-deck-title" title={mine[0].label}>
                  {mine[0].label}
                </div>
                {st && (
                  <div className="shelf-stems" role="group" aria-label={`Deck ${d} stems`}>
                    {STEM_CHIPS.map(([n, label]) => {
                      const on = st.find((x) => x.name === n)?.on ?? false;
                      return (
                        <button
                          key={n}
                          className={`shelf-stem ${on ? "on" : ""}`}
                          aria-pressed={on}
                          data-stem={n}
                          title={`${label}: ${on ? "on" : "off"} — click to toggle, Shift-click to hear only this. What you grab is what is on.`}
                          onClick={(e) => {
                            if (locked) return;
                            onStem(d, n, e.shiftKey);
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                )}
                {mine.map((i) => card(`shelf:${i.key}`, "", i.name, `${i.label}: ${i.name} — the track as you hear it, on its own bar lines`))}
                {/* THE PADS — the deck's SMP pads, here: tap an empty one to grab the deck's loop (zoom
                    in, loop one hit, tap), tap a full one to hear it, Shift-tap to clear it, drag it in. */}
                <div className="shelf-pads" role="group" aria-label={`Deck ${d} pads`}>
                  {pads
                    .filter((p) => p.deck === d)
                    .map((p) => {
                      const item = padItems.find((x) => x.key.startsWith(`pad:${p.i}:`));
                      return (
                        <button
                          key={p.i}
                          className={`shelf-pad ${p.filled ? "full" : "empty"}`}
                          data-pad={p.i}
                          disabled={locked || (!p.filled && !p.canGrab)}
                          draggable={!locked && !!item}
                          onDragStart={item ? dragSrc(`shelf:${item.key}`) : undefined}
                          title={p.filled ? `${p.label}${p.name ? ` · ${p.name}` : ""} — tap: play · Shift: clear · drag: onto a track` : `${p.label} — tap: grab the deck's loop`}
                          onClick={(e) => {
                            if (locked) return;
                            onPad(p.i, !p.filled ? "grab" : e.shiftKey ? "clear" : "play");
                          }}
                        >
                          <b>{p.label}</b>
                          <span>{p.filled ? p.name || `${p.sec.toFixed(2)}s` : "+"}</span>
                        </button>
                      );
                    })}
                </div>
                <button className="shelf-card shelf-chop" data-chop={d} disabled={locked} title="Cut it at its hits: a pad beat you can rearrange" onClick={() => !locked && onChop(d)}>
                  <span>✂ Chop</span>
                </button>
              </div>
            );
          })}
        </section>
      )}
      {!decks.length && !takesThere && (
        <p className="shelf-start">No decks loaded</p>
      )}
    </aside>
  );
}
