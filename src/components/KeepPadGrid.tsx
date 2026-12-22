import { useState } from "react";
import type { BoardPad } from "@htl/studio/arrangement";
import { KIT_BANK_PADS } from "@htl/studio/arrangement";
import type { OwnPads } from "./useSampler";

// KEEP A PAD (operator, 2026-12-21): on someone else's board, the pad's menu copies it into your own pads,
// and this is that menu's page: YOUR grid, a bank at a time. A tap puts it there, at once. Tapping another
// slot moves it, tapping the same one takes it back: whatever a slot held returns, so nothing is lost to a
// tap. The board on show never changes.
export function KeepPadGrid({ own, onPlace, bank: firstBank }: { own: OwnPads; onPlace: (slot: number) => void; bank: number }) {
  const [bank, setBank] = useState(firstBank);
  const [placed, setPlaced] = useState<{ slot: number; had: BoardPad | null } | null>(null);
  const kit = own.kit();
  const tap = (slot: number) => {
    if (placed) own.write(placed.slot, placed.had);
    if (placed?.slot === slot) return setPlaced(null);
    setPlaced({ slot, had: kit[slot] ?? null });
    onPlace(slot);
  };
  return (
    <div className="keep-pads" data-keep-pads>
      <div className="smp-modes" role="group" aria-label="Bank">
        {"ABCDEFGH".split("").map((b, n) => (
          <button key={b} className={bank === n ? "active" : ""} onClick={() => setBank(n)}>
            {b}
          </button>
        ))}
      </div>
      <div className="keep-grid">
        {Array.from({ length: KIT_BANK_PADS }, (_, s) => {
          const slot = bank * KIT_BANK_PADS + s;
          const p = kit[slot];
          return (
            <button key={slot} className={`${p ? "set" : ""} ${placed?.slot === slot ? "kept" : ""}`} aria-pressed={placed?.slot === slot} data-slot={slot} title={`Your pad ${"ABCDEFGH"[bank]}${s + 1}${p?.name ? `: ${p.name}` : ""}`} onClick={() => tap(slot)}>
              <span>{p ? p.name || "Sample" : s + 1}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
