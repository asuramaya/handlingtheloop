import { useState } from "react";
import { type BoardPad, KIT_BANK_PADS, KIT_BANKS } from "@htl/studio/arrangement";
import { Menu } from "./ContextMenu";

// THE KIT (studio/arrangement.ts) in the song panel: 8 banks × 16 pads, the MPC way. An EMPTY pad grabs
// what the deck plays (zoom in, loop one hit, tap); a full pad plays (the song records it when armed);
// Shift clears; drag a pad onto a track; drop a deck card or a library sound onto a pad to load it.

export const BANK_NAMES = "ABCDEFGH";

export function KitPads({
  kit,
  bank,
  onBank,
  locked,
  grabDecks,
  grabFrom,
  onGrabFrom,
  dndType,
  dragSrc,
  onPress,
  onLoad,
  onSave,
  onEdit,
}: {
  /** Open the SAMPLE EDITOR on pad i. */
  onEdit: (i: number) => void;
  kit: Record<number, BoardPad>;
  bank: number;
  onBank: (b: number) => void;
  locked: boolean;
  /** Decks a grab can come from (with a track and its audio here). */
  grabDecks: ("A" | "B")[];
  /** Which deck an empty pad grabs from. */
  grabFrom: "A" | "B" | null;
  onGrabFrom: (d: "A" | "B") => void;
  dndType: string;
  dragSrc: (src: string) => (e: React.DragEvent) => void;
  /** A pad pressed: GRAB into an empty one, PLAY a full one, CLEAR with Shift. */
  onPress: (i: number, how: "grab" | "play" | "clear") => void;
  /** A shelf source (`shelf:<key>`) dropped onto pad i — with Shift onto a full pad, stacked as a layer. */
  onLoad: (i: number, src: string, layer: boolean) => void;
  onSave: (i: number) => void;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number; i: number } | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const used = (b: number) => Object.keys(kit).some((k) => Math.floor(Number(k) / KIT_BANK_PADS) === b);
  const base = bank * KIT_BANK_PADS;
  return (
    <section className="kit">
      <h5>
        Kit
        {grabDecks.length > 1 && (
          <span className="kit-from" role="group" aria-label="Grab from">
            {grabDecks.map((d) => (
              <button key={d} className={grabFrom === d ? "on" : ""} aria-pressed={grabFrom === d} title={`Empty pads grab deck ${d}`} onClick={() => onGrabFrom(d)}>
                {d}
              </button>
            ))}
          </span>
        )}
      </h5>
      <div className="kit-banks" role="tablist" aria-label="Bank">
        {Array.from({ length: KIT_BANKS }, (_, b) => (
          <button key={b} role="tab" aria-selected={b === bank} className={`${b === bank ? "on" : ""} ${used(b) ? "used" : ""}`} onClick={() => onBank(b)}>
            {BANK_NAMES[b]}
          </button>
        ))}
      </div>
      <div className="kit-grid" role="group" aria-label={`Bank ${BANK_NAMES[bank]}`}>
        {/* MPC order: pad 1 bottom-left, 16 top-right. */}
        {[3, 2, 1, 0].flatMap((row) =>
          [0, 1, 2, 3].map((col) => {
            const i = base + row * 4 + col;
            const p = kit[i];
            const label = `${BANK_NAMES[bank]}${row * 4 + col + 1}`;
            return (
              <button
                key={i}
                className={`shelf-pad kit-pad ${p ? "full" : "empty"} ${over === i ? "drop" : ""}`}
                data-kit={i}
                disabled={locked || (!p && !grabFrom)}
                draggable={!locked && !!p}
                onDragStart={p ? dragSrc(`shelf:kit:${i}`) : undefined}
                onDragOver={(e) => {
                  if (locked || !e.dataTransfer.types.includes(dndType)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "copy";
                  if (over !== i) setOver(i);
                }}
                onDragLeave={() => setOver(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(null);
                  const src = e.dataTransfer.getData(dndType);
                  if (src && !locked && src !== `shelf:kit:${i}`) onLoad(i, src, e.shiftKey && !!p);
                }}
                title={p ? `${label} · ${p.name ?? "sound"}${p.layers ? ` +${p.layers.length}` : ""}` : `${label}${grabFrom ? ` — tap: grab deck ${grabFrom}` : ""}`}
                onClick={(e) => {
                  if (locked) return;
                  onPress(i, !p ? "grab" : e.shiftKey ? "clear" : "play");
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (p) setMenu({ x: e.clientX, y: e.clientY, i });
                }}
                onDoubleClick={() => p && !locked && onEdit(i)}
              >
                <b>{label}</b>
                <span>{p ? (p.name ?? "sound") : "+"}</span>
              </button>
            );
          }),
        )}
      </div>
      {menu && (
        <Menu layer={4} x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <button className="fx-palette-item song-menu-row" role="menuitem" disabled={locked} onClick={() => (!locked && onPress(menu.i, "play"), setMenu(null))}>
            <span>Play</span>
          </button>
          <button className="fx-palette-item song-menu-row" role="menuitem" disabled={locked} onClick={() => (!locked && onEdit(menu.i), setMenu(null))}>
            <span>Edit sample…</span>
          </button>
          <button className="fx-palette-item song-menu-row" role="menuitem" disabled={locked} onClick={() => (!locked && onSave(menu.i), setMenu(null))}>
            <span>Save to library</span>
          </button>
          <div className="ctx-sep" />
          <button className="fx-palette-item song-menu-row danger" role="menuitem" disabled={locked} onClick={() => (!locked && onPress(menu.i, "clear"), setMenu(null))}>
            <span>Clear</span>
            <kbd>Shift</kbd>
          </button>
        </Menu>
      )}
    </section>
  );
}
