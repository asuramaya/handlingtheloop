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
}: {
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
  const pads = items.filter((i) => i.key.startsWith("pad:"));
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
                <button className="shelf-card shelf-chop" data-chop={d} disabled={locked} title="Cut it at its hits: a pad beat you can rearrange" onClick={() => !locked && onChop(d)}>
                  <span>✂ Chop</span>
                </button>
              </div>
            );
          })}
        </section>
      )}
      {pads.length > 0 && (
        <section>
          <h5>Pads</h5>
          {pads.map((i) => card(`shelf:${i.key}`, i.label, i.name, `Pad ${i.label}: ${i.name}`))}
        </section>
      )}
      {!decks.length && !pads.length && !takesThere && (
        <p className="shelf-start">No decks loaded</p>
      )}
    </aside>
  );
}
