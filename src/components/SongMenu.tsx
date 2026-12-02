import { Menu } from "./ContextMenu";
import { SONG_KEY_LABEL, type SongKey } from "./songEdit";
import type { LaneView } from "@htl/studio/arrangement";

// THE SONG'S RIGHT-CLICK MENUS (operator, 2026-12-01: "lack of right clicking and keyboard shortcuts
// during the song mode"). Three, by what is under the pointer — a CLIP, a TRACK's header, the empty
// TIMELINE — each row naming its key (SONG_KEY_LABEL: the same table the keys are read from), so the
// menu is also how the keys are learned. The shared app menu (ContextMenu.Menu), on its top tier: it
// must clear the song's own dock.

type Act = Record<
  | "edit"
  | "split"
  | "duplicate"
  | "copy"
  | "cut"
  | "del"
  | "loop"
  | "more"
  | "fewer"
  | "quantize"
  | "overdub"
  | "toSession"
  | "toScene"
  | "rename"
  | "mute"
  | "solo"
  | "arm"
  | "removeTrack"
  | "newBeat"
  | "newTrack"
  | "paste"
  | "playFrom"
  | "loopHere"
  | "selectAll",
  () => void
>;

export function SongMenu({
  menu,
  close,
  locked,
  single,
  selCount,
  canSplit,
  canPaste,
  lane,
  armed,
  chopDecks = [],
  onChop,
  outs = [],
  onOut,
  act,
}: {
  /** Where a track can play (the song bus, a deck's channel, one chain of a deck's rack) — the track menu's OUTPUT rows. */
  outs?: { value: string; label: string }[];
  onOut?: (out: string) => void;
  /** Decks that can be CHOPPED (a track with its audio here): "Chop deck A" rows. */
  chopDecks?: ("A" | "B")[];
  onChop?: (d: "A" | "B") => void;
  menu: { x: number; y: number; kind: "clip" | "track" | "timeline" };
  close: () => void;
  locked: boolean;
  single: { kind: "audio" | "pads"; srcBpm?: number; lengthTicks: number; loopTicks?: number } | null;
  selCount: number;
  canSplit: boolean;
  canPaste: boolean;
  lane: LaneView | null;
  armed: boolean;
  act: Act;
}) {
  const row = (label: string, key: SongKey | null, fn: () => void, opts: { off?: boolean; danger?: boolean; on?: boolean } = {}) => (
    <button
      key={label}
      className={`fx-palette-item song-menu-row ${opts.danger ? "danger" : ""}`}
      role="menuitem"
      disabled={opts.off || locked}
      onClick={() => {
        if (locked) return;
        fn();
        close();
      }}
    >
      <span>
        {opts.on !== undefined ? (opts.on ? "✓ " : " ") : ""}
        {label}
      </span>
      {key && SONG_KEY_LABEL[key] ? <kbd>{SONG_KEY_LABEL[key]}</kbd> : null}
    </button>
  );
  const sep = (k: string) => <div key={k} className="ctx-sep" />;

  let rows: React.ReactNode[];
  if (menu.kind === "clip") {
    const editable = !!single && (single.kind === "pads" || !!single.srcBpm);
    const repeats = !!single;
    rows = [
      editable && row(single!.kind === "pads" ? "Edit hits" : "Warp", "edit", act.edit),
      row("Split at playhead", "split", act.split, { off: !canSplit }),
      row("Duplicate", "duplicate", act.duplicate),
      row("Copy", "copy", act.copy),
      row("Cut", "cut", act.cut),
      sep("a"),
      row(selCount > 1 ? "Loop these" : "Loop it", "loop", act.loop),
      repeats && row("One more repeat", null, act.more),
      repeats && row("One repeat fewer", null, act.fewer, { off: !single || single.lengthTicks <= (single.loopTicks ?? single.lengthTicks) }),
      single?.kind === "pads" && row("Record into it", "overdub", act.overdub),
      single?.kind === "pads" && row("Quantize", "quantize", act.quantize),
      sep("b"),
      row("Delete", "delete", act.del, { danger: true }),
    ];
  } else if (menu.kind === "track") {
    rows = [
      row("Rename", "rename", act.rename),
      row("Mute", "mute", act.mute, { on: !!lane?.mute }),
      row("Solo", "solo", act.solo, { on: !!lane?.solo }),
      row("Arm for recording", null, act.arm, { on: armed }),
      sep("o"),
      // OUTPUT: through the song bus, or LIVE through a deck's channel / one of its chains (its effects).
      ...outs.map((o) => row(o.label, null, () => onOut?.(o.value), { on: (lane?.out ?? "master") === o.value })),
      sep("a"),
      row("New beat here", "newBeat", act.newBeat),
      ...chopDecks.map((d) => row(`Chop deck ${d} into a beat`, null, () => onChop?.(d))),
      row("New track", "newTrack", act.newTrack),
      sep("b"),
      row("Delete track", null, act.removeTrack, { danger: true }),
    ];
  } else {
    rows = [
      row("Paste here", "paste", act.paste, { off: !canPaste }),
      row("New beat here", "newBeat", act.newBeat),
      ...chopDecks.map((d) => row(`Chop deck ${d} into a beat`, null, () => onChop?.(d))),
      row("New track", "newTrack", act.newTrack),
      sep("a"),
      row("Play from here", null, act.playFrom),
      row("Loop 4 bars from here", null, act.loopHere),
      row("Select all", "selectAll", act.selectAll),
    ];
  }
  return (
    <Menu layer={4} x={menu.x} y={menu.y} onClose={close}>
      {rows.filter(Boolean)}
    </Menu>
  );
}
