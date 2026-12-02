import { useState } from "react";
import type { ShelfItem } from "@htl/studio/shelf";
import { soundMatches } from "@htl/studio/library";
import { Menu } from "./ContextMenu";

// THE SOUNDS SHELF — the song panel's left column: the KIT (what you play and record) and your SOUNDS
// (the account library). Nothing else (operator, 2026-12-01: the "Played/Keep" capture and the deck
// cards — stem chips, "1 bar", "4 bars" — made no sense next to the way samples are actually grabbed:
// off the decks, onto pads). Chop lives on the timeline's right-click menu.

export function SoundShelf({
  locked,
  dragSrc,
  onPick,
  kit,
  library,
  onForget,
}: {
  locked: boolean;
  dragSrc: (src: string) => (e: React.DragEvent) => void;
  /** A click on a sound: "shelf:<key>". */
  onPick: (src: string) => void;
  /** THE KIT (KitPads). */
  kit: React.ReactNode;
  /** The account's SOUND LIBRARY as shelf items (null: signed out — the section is not shown). */
  library: ShelfItem[] | null;
  /** Take a sound out of the library. */
  onForget: (key: string) => void;
}) {
  const [soundMenu, setSoundMenu] = useState<{ x: number; y: number; key: string } | null>(null);
  const [q, setQ] = useState("");
  return (
    <aside className="song-shelf" onPointerDown={(e) => e.stopPropagation()}>
      {kit}
      {library && (
        <section>
          <h5>Sounds</h5>
          {library.length > 6 && <input className="shelf-search" placeholder="Find" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a sound" />}
          {library
            .filter((i) => soundMatches({ name: i.label, tags: i.name.split(" · ") }, q))
            .map((i) => (
              <button
                key={i.key}
                className="shelf-card"
                draggable={!locked}
                onDragStart={dragSrc(`shelf:${i.key}`)}
                onClick={() => !locked && onPick(`shelf:${i.key}`)}
                onContextMenu={(e) => (e.preventDefault(), setSoundMenu({ x: e.clientX, y: e.clientY, key: i.key }))}
                title={`${i.label} — drag onto a pad or a track`}
                data-src={`shelf:${i.key}`}
              >
                <b>{i.label}</b>
                <span>{i.name}</span>
              </button>
            ))}
        </section>
      )}
      {soundMenu && (
        <Menu layer={4} x={soundMenu.x} y={soundMenu.y} onClose={() => setSoundMenu(null)}>
          <button className="fx-palette-item song-menu-row danger" role="menuitem" disabled={locked} onClick={() => (!locked && onForget(soundMenu.key), setSoundMenu(null))}>
            <span>Remove from library</span>
          </button>
        </Menu>
      )}
    </aside>
  );
}
