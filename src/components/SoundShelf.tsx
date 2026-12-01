import type { ShelfItem } from "@htl/studio/shelf";

// THE SOUNDS SHELF (studio/shelf.ts) — the song panel's left column: what you can make the song WITH.
// Every card can be DRAGGED onto a track, onto "+ Track" (a new one) or into a session slot, or
// CLICKED: a click starts it as a 4-bar loop on its own track. Three groups, in the order you meet
// them: what you JUST PLAYED (kept without recording), the DECKS (as you hear them now), and the PADS
// you cut. When there is nothing yet, it says where sound comes from.

export function SoundShelf({
  items,
  captured,
  takes,
  locked,
  dragSrc,
  onPick,
}: {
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
      <b>{label}</b>
      <span>{name}</span>
    </button>
  );
  const takesThere = takes.A > 0 || takes.B > 0;
  return (
    <aside className="song-shelf" onPointerDown={(e) => e.stopPropagation()}>
      <h4>Sounds</h4>
      <p className="shelf-how">Drag one onto a track — or click it to start a loop.</p>
      {/* KEEP WHAT YOU PLAY (Live's Capture): always here, always listening — no record button first. */}
      <section>
        <h5>
          Just played <i key={captured} className={`shelf-beat ${captured ? "hit" : ""}`} title="Lights with every hit you play — it is listening" aria-hidden />
        </h5>
        {captured > 0 ? (
          card("capture", "⟲ Keep it", `the ${captured} hit${captured > 1 ? "s" : ""} you just played`, "What you just played on the pads — kept without recording. Drag it onto a track, or click to start with it.", "song-cap ready")
        ) : (
          <div className="shelf-card shelf-listen" title="Everything you play on the pads is kept here — no need to press record first.">
            <b>⟲ Keep</b>
            <span>play the pads — it listens</span>
          </div>
        )}
        {takesThere && (["A", "B"] as const).map((d) => (takes[d] ? card(d, `${d} ⟳`, `deck ${d}'s take loop (${takes[d]} hits)`, `Deck ${d}'s recorded pad loop`, "song-chip") : null))}
      </section>
      {decks.length > 0 && (
        <section>
          <h5>Decks</h5>
          {decks.map((i) => card(`shelf:${i.key}`, i.label, i.name, `${i.label}: ${i.name} — the track as you hear it, on its own bar lines`))}
        </section>
      )}
      {pads.length > 0 && (
        <section>
          <h5>Pads</h5>
          {pads.map((i) => card(`shelf:${i.key}`, i.label, i.name, `Pad ${i.label}: ${i.name}`))}
        </section>
      )}
      {!decks.length && !pads.length && !takesThere && (
        <ol className="shelf-start">
          <li>
            Load a record on <b>Deck A</b> or <b>B</b> (Library).
          </li>
          <li>It shows up here — as its loop, or bars from where it is playing.</li>
          <li>Drag it onto the timeline. Add another, and another.</li>
        </ol>
      )}
    </aside>
  );
}
