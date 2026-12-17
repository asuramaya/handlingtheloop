import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { SHEET_QUERY, useMediaQuery } from "../htl/state/usePhone";

// ★ ON A PHONE, A MENU TAKES OVER ITS SECTION (operator, 2026-11-17: the effects selector "breaks on mobile,
// the flyover and stacked menu doesn't work, it's too big, so instead it makes more sense for it to take
// over the entire section"). A caller that passes `cover` (a selector for its section: FxStrip passes its
// deck's bank) gets, on a phone, a menu laid exactly over that section instead of one hung off the cursor,
// and every flyout from it laid over the same box, one on top of the next, with a back arrow in its head
// that closes it. Drill-down, not cascade: there is no room beside a phone's menu for a second one.
// ★ ON A DESK, THE SAME PAGES IN A POPOVER (operator, 2026-11-17: "make desktop effect menu look and feel
// more like mobile but as a flyover, makes way more sense"). A covering menu on a desk opens at the cursor
// as one box of fixed size, and every page drilled into from it (a section, an effect's presets) lands in
// that same box with the same foot: back, Default, the verbs. No second window hung beside the first.
const DRILL_W = 240;
const DRILL_H = 380;
const FIT_W = 264;
let drillBox: { left: number; top: number; w: number; h: number } | null = null;
const coverRect = (sel: string | undefined) => {
  if (!sel) return null;
  const el = document.querySelector(sel);
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 ? r : null;
};
/** ★ A COVER THAT GROWS (the sample editor, 2026-12-11: its source and routing rows no longer fit a deck's
 *  section at touch size). `cover` may name fallbacks, "a || b": the menu lays over the FIRST section its
 *  content fits in, else the LAST (the largest, which a wide page then lays out in columns). Never a scroll,
 *  and never smaller than touch size to make it fit. */
const coverPick = (sel: string | undefined, natural: number, width: number) => {
  const rects = (sel ?? "").split("||").map((x) => coverRect(x.trim())).filter((r): r is DOMRect => !!r);
  // `natural` was measured at the menu's CURRENT width, so it says nothing about a narrower rect: the same
  // rows wrap, and a wide page lays out in columns. A phone on its side has the deck's section as tall as
  // the stage: measured two columns wide on the stage, the page "fit" the half-width section, moved there,
  // and overflowed in one column. Only a rect at least as wide is judged by it.
  return rects.find((r) => r.height >= natural && r.width >= width - 1) ?? rects[rects.length - 1] ?? null;
};

// ONE MENU, for every surface that opens one at a cursor. The FX preset menu, the chain menu, the
// add-a-device picker and the SAMPLER pad menu are the same widget with different contents: a head
// naming what you are editing, a row of glyph ACTS, then the body.
//
// The sampler's menu used to be a second implementation with its own backdrop, its own label
// style, its acts spelled out as sentences at the BOTTOM, and — the part that mattered — its own
// positioning: a hard-coded `Math.min(x, innerWidth - 200)` guess that neither measured nor
// flipped, so a tall menu near an edge was cut off exactly the way the FX menus used to be. Two
// implementations meant fixing that twice, and it only ever got fixed once.
//
// The acts are GLYPHS with tooltips, not sentences: they are the same three verbs everywhere —
// ＋ save this as a preset, ✎ rename, ✕ delete/remove — so the row is read once and known after.
// "✕ Remove from VOCAL AIR" spelled out was wider than the menu it sat in.
export interface MenuAct {
  glyph: string;
  /** Shown in place of the glyph: a foot that says its verbs (the chain menu; operator, 2026-12-16). */
  word?: string;
  title: string;
  danger?: boolean;
  onClick: () => void;
}
export function Menu({ x, y, head, acts, onClose, wide, innerRef, layer, chin, cover, drill: drillOnDesk, fit, className, sheet, footless, children }: { /** A page that carries its own back and verbs in its first row: no foot (the sample editor; operator, 2026-12-15: "remove footer and combine with header"). A `head` then gets the back arrow. */ footless?: boolean; x: number; y: number; /** On a desk, the drill popover is as tall as its content (to the viewport), never the fixed DRILL_H box: a page of controls that must not scroll. A number is also its width (px). */ fit?: boolean | number; /** Extra class on the menu box, for a caller that styles its own contents. */ className?: string; /** On a phone, a card that slides up from the bottom (the library's menus) instead of a popup at the tap. */ sheet?: boolean; /** On a phone, lay the menu over this section (a selector) — see coverRect. */ cover?: string; /** On a desk, open as the fixed drill-down popover (the effect menus); otherwise a desk keeps the plain menu. */ drill?: boolean; head?: React.ReactNode; acts?: MenuAct[]; onClose: () => void; wide?: boolean; innerRef?: React.Ref<HTMLDivElement>; /** Stacking tier. Omit for a menu opened from the page; 3 for one opened from INSIDE another menu or its flyout — those sit at 41 and 43, so a row menu spawned from them has to clear both or it opens underneath what spawned it. */ layer?: 3 | 4; /** ★ THE CHIN — pinned under the scroll, not carried by it. See MENU_CHIN below. */ chin?: React.ReactNode; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; flipped: boolean; w?: number; h?: number } | null>(null);
  const phone = useMediaQuery(SHEET_QUERY);
  // A phone covers the section; a desk drills in a fixed popover only where the caller asks (drill).
  const covering = !!cover && (phone || !!drillOnDesk);
  // ★ ON A PHONE THE LIBRARY'S MENUS ARE A BOTTOM CARD (operator, 2026-11-17: the playlist menu and a track's
  // tap / long-tap menu "should not take up the whole screen, make them move like a flyover card that
  // appears from the bottom, like the share session / QR code pattern"). Pinned to the bottom edge, full
  // width, as tall as its rows (to 70 % of the screen, then the rows scroll), with the share sheet's grab
  // handle: drag it down, tap it, or tap the dimmed page above to close.
  const sheeting = phone && !!sheet && !covering;
  const grab = useRef<{ y: number; dy: number } | null>(null);
  const [dragY, setDragY] = useState(0);
  // ★ FLIP, THEN CLAMP. A menu opens at the cursor, and a cursor near the right edge of a deck
  // column (or near the bottom of the viewport) puts most of the menu somewhere it cannot be
  // read — the COMP bank ran off the screen with half its presets past the edge. So: measure
  // after layout, flip to the other side of the cursor if that side has room, and clamp to the
  // viewport either way. Position is applied in one pass before paint (useLayoutEffect), so the
  // menu never appears in the wrong place first.
  // ★ THE PRESS THAT OPENED THE MENU MUST NOT ALSO ACT ON IT.
  // A touch long-press opens this menu at 460ms with the finger STILL DOWN, so the menu and its
  // full-screen backdrop mount underneath a live press. Everything that press emits afterwards
  // then lands on a target that did not exist when it started:
  //   · finger up -> a synthesised `click` on the backdrop -> onClose. The menu flickers and dies.
  //   · Android also fires its OWN `contextmenu` at ~500ms — either onto the backdrop (the same
  //     instant close) or back onto the opener, which re-opens the menu at a new position.
  // A timer would only guess at how long to stay deaf. The precise test is CAUSAL, not temporal:
  // the opening press went down before this menu existed, so anything it emits arrives with no
  // pointerdown seen since mount. One real pointerdown — a fresh tap, on an item or outside —
  // disarms the guard for good, so a fast right-click-then-click on desktop is never eaten (its
  // click is preceded by its own pointerdown) and dismissal is not delayed by a millisecond.
  //   · the lift ITSELF. On a phone a covering menu lands where the finger already is, and Chrome turns
  //     the end of that press into a tap at the lift point: on a small phone (an SE) the pad you held
  //     sits exactly under the pad menu's LEVEL slider, so letting go set the level to 5 %. Cancelling the
  //     opening press's touchend stops the browser making a tap of it; its listeners (the long-press
  //     timer, the audio unlock) still hear it.
  const settled = useRef(false);
  useEffect(() => {
    const onDown = () => { settled.current = true; };
    const lift = (e: Event) => {
      if (!settled.current && e.cancelable) e.preventDefault();
    };
    const swallow = (e: Event) => {
      if (settled.current) return;
      e.stopPropagation();
      e.preventDefault();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("click", swallow, true);
    window.addEventListener("contextmenu", swallow, true);
    window.addEventListener("touchend", lift, { capture: true, passive: false });
    return () => {
      window.removeEventListener("touchend", lift, true);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("click", swallow, true);
      window.removeEventListener("contextmenu", swallow, true);
    };
  }, []);

  // ★ THE BOTTOM CARD ON AN iPHONE (operator, 2026-11-23: "on iphone with filter on i noticed the load
  // song menu glitches out and does not fully open"). Two things stood between the card and the bottom
  // of the screen there, neither of which a desktop Chromium shows:
  //   · the keyboard. A tap on a row does not blur the library's filter field on iOS, so the keyboard
  //     stayed up and the card, pinned to the bottom of the LAYOUT viewport, slid in underneath it. The
  //     card now drops focus as it opens, and until the keyboard is gone it sits on top of whatever the
  //     visual viewport says is hidden (`--sheet-lift`).
  //   · the library's own layers (`container-type`, its stacking tier). The card is portalled to <body>,
  //     as the filter panel already is, so `position: fixed` means the screen and nothing else.
  const [lift, setLift] = useState(0);
  useEffect(() => {
    if (!sheeting) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) a.blur();
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => setLift(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, [sheeting]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (sheeting) return setPos({ left: 0, top: 0, flipped: false });
    const body0 = el.querySelector<HTMLElement>(".fx-menu-body");
    const need = body0 ? el.offsetHeight - body0.clientHeight + body0.scrollHeight : el.getBoundingClientRect().height;
    const sec = covering && phone ? coverPick(cover, need, el.getBoundingClientRect().width) : null;
    if (sec) return setPos({ left: sec.left, top: sec.top, flipped: false, w: sec.width, h: sec.height });
    // On a desk a row's own menu (layer 3/4) is a page of the open box, not a second card at the cursor.
    if (covering && !phone && layer && drillBox) return setPos({ left: drillBox.left, top: drillBox.top, flipped: false, w: drillBox.w, h: drillBox.h });
    const vw = window.innerWidth, vh = window.innerHeight;
    const M = 6; // never touch the edge
    const drill = covering && !phone;
    const measured = el.getBoundingClientRect();
    // The popover is as tall as its content needs (operator, 2026-11-17: "menu smaller"), capped: the
    // body's full scroll height plus everything around it, measured the same whether or not it is sized.
    const body = el.querySelector<HTMLElement>(".fx-menu-body");
    const natural = body ? el.offsetHeight - body.clientHeight + body.scrollHeight : measured.height;
    // ★ A PAGE OF CONTROLS DOES NOT SCROLL (operator, 2026-12-11, the sampler menus: "and no scroll?"). A
    // `fit` page is a little wider and exactly as tall as it is, so its last slider is never below a fold.
    const r = drill ? { width: Math.min(typeof fit === "number" ? fit : fit ? FIT_W : DRILL_W, vw - 2 * M), height: Math.min(fit ? Infinity : DRILL_H, natural, vh - 2 * M) } : measured;
    let left = x;
    const flipped = x + r.width > vw - M;
    if (flipped) left = x - r.width; // flip to the cursor's left
    left = Math.max(M, Math.min(left, vw - r.width - M));
    let top = y;
    if (y + r.height > vh - M) top = y - r.height; // flip above the cursor
    top = Math.max(M, Math.min(top, vh - r.height - M));
    if (drill) {
      // A row's own menu (layer 3/4) opens over a page; it must not move the box the pages land in.
      if (!layer) drillBox = { left, top, w: r.width, h: r.height };
      return setPos({ left, top, flipped, w: r.width, h: r.height });
    }
    setPos({ left, top, flipped });
  }, [x, y, children, covering, cover, phone, sheeting, fit]);
  const menu = (
    <>
      <div className={`fx-menu-backdrop ${layer ? `layer-${layer}` : ""} ${sheeting ? "fx-sheet-scrim" : ""}`} onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        ref={(n) => {
          box.current = n;
          if (typeof innerRef === "function") innerRef(n);
          else if (innerRef) (innerRef as React.MutableRefObject<HTMLDivElement | null>).current = n;
        }}
        className={`fx-palette fx-preset-menu ${wide ? "fx-chain-menu" : ""} ${layer ? `layer-${layer}` : ""} ${pos?.flipped ? "flip-left" : ""} ${covering ? "fx-menu-cover" : ""} ${sheeting ? "fx-menu-sheet" : ""} ${className ?? ""}`}
        role="menu"
        // Hidden for the one frame between mount and measurement — an unplaced menu flashing at
        // the cursor before jumping is the same flicker this is meant to remove.
        style={
          sheeting
            ? { transform: dragY ? `translateY(${dragY}px)` : undefined, bottom: lift || undefined }
            : pos ? { left: pos.left, top: pos.top, ...(pos.w ? { width: pos.w, height: pos.h } : {}) } : { left: x, top: y, visibility: "hidden" }
        }
      >
        {sheeting && (
          <div
            className="fx-sheet-grab"
            role="button"
            aria-label="Close"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              grab.current = { y: e.clientY, dy: 0 };
            }}
            onPointerMove={(e) => {
              const g = grab.current;
              if (!g) return;
              g.dy = Math.max(0, e.clientY - g.y);
              setDragY(g.dy);
            }}
            onPointerUp={() => {
              const g = grab.current;
              grab.current = null;
              setDragY(0);
              if (!g || g.dy > 60 || g.dy < 6) onClose(); // a real pull down, or a plain tap on the handle
            }}
            onPointerCancel={() => { grab.current = null; setDragY(0); }}
          >
            <span className="fx-sheet-handle" />
          </div>
        )}
        {/* ★ THE HEAD IS THE VERBS, NOT A CAPTION. "EQ PRESETS" over a list of EQ presets you
            opened by right-clicking EQ restates three things you already knew; "CHAIN 2" names the
            chip you just clicked, which is lit. So the title is optional and mostly absent — the
            glyph row is the head. It survives where it carries something you cannot see anywhere
            else (the flyout names the preset it is previewing). */}
        {(head || (!covering && acts && acts.length > 0)) && (
        <div className={`fx-preset-head ${head ? "" : "no-title"}`}>
          {head && footless && covering && (
            <button className="fx-act fx-menu-back" aria-label="Back" title="Back" onClick={onClose}>
              ‹
            </button>
          )}
          {head && <span className="fx-preset-title">{head}</span>}
          {!covering && acts && acts.length > 0 && (
            <span className="fx-menu-acts">
              {acts.map((a) => (
                <button key={a.glyph + a.title} className={`fx-act ${a.danger ? "danger" : ""} ${a.word ? "fx-act-word" : ""}`} title={a.title} aria-label={a.title} role="menuitem" onClick={a.onClick}>
                  {a.word ?? a.glyph}
                </button>
              ))}
            </span>
          )}
        </div>
        )}
        {covering ? (
          <>
            <div className="fx-menu-body">{children}</div>
            {/* ★ THE FOOT HOLDS THE VERBS (operator, 2026-11-17: "move the top row of 4 buttons to the footer
                and let the default button take half the space on the left, spread the rest equally"). */}
            {/* ★ THE FOOT IS ON EVERY PAGE, back arrow first (operator, 2026-11-17: "back arrow and footer strip
                need to be global"): on the first page back closes the menu, on a drilled page it returns. */}
            {!footless && (
              <div className="fx-menu-foot">
                <button className="fx-act fx-menu-back" aria-label="Back" title="Back" onClick={onClose}>
                  ‹
                </button>
                {chin != null && <div className="fx-menu-chin">{chin}</div>}
                {acts && acts.length > 0 && (
                  <span className="fx-menu-acts">
                    {acts.map((a) => (
                      <button key={a.glyph + a.title} className={`fx-act ${a.danger ? "danger" : ""} ${a.word ? "fx-act-word" : ""}`} title={a.title} aria-label={a.title} role="menuitem" onClick={a.onClick}>
                        {a.word ?? a.glyph}
                      </button>
                    ))}
                  </span>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {chin == null ? children : <div className="fx-menu-body">{children}</div>}
            {chin != null && <div className="fx-menu-chin">{chin}</div>}
          </>
        )}
      </div>
    </>
  );
  return sheeting ? createPortal(menu, document.body) : menu;
}

// ★ THE CHIN. A menu that scrolls carries EVERYTHING away, including the one row that is not part
// of the list — DEFAULT is the device's own reset state, not a preset, and it was stranded at the
// bottom of a 240px scroll behind twenty rows of bank. The way out of a list must not be inside it.
// So a menu with a chin stops being the scroller: the BODY scrolls and the chin is pinned under it,
// which is also why `chin` is a prop rather than one more child — a child cannot opt out of the box
// that clips it.


// THE SECOND WINDOW — the flyout that opens beside a menu row (effect presets on the add picker,
// a chain's contents on the chain menu). It was a bespoke box before: its own width, its own
// chrome, and — because it never said `flex-direction: column` — its own LAYOUT, which let the
// preset names flow inline and wrap into a ragged second column that looked like a bug because it
// was one. It is the menu panel now. Same chrome, same column, same scroll, and it takes the
// opening menu's measured width so the pair reads as one object rather than two guesses.
export function MenuFly({
  anchor,
  head,
  onEnter,
  onLeave,
  inert,
  layer,
  chin,
  cover,
  drill: drillOnDesk,
  children,
}: {
  /** On a phone, lay this window over the same section as its menu, with a back arrow (onLeave). */
  cover?: string;
  /** On a desk, land in the drill popover's box (the effect menus). */
  drill?: boolean;
  /** The row that opened it, in viewport coordinates. */
  anchor: { left: number; right: number; top: number; dir?: "left" | "right" };

  head: React.ReactNode;
  onEnter?: () => void;
  onLeave?: () => void;
  /** ★ TRANSPARENT TO THE POINTER — set while a drag is running. The drop hit-test is
   *  elementFromPoint, which returns whatever is ON TOP, and this window flips to the LEFT of its
   *  menu whenever the right side has no room (a right-hand deck, always). It then sits directly
   *  over the list being dragged in, and every hit-test reads the flyout instead of the row
   *  underneath — the drag simply stops landing anywhere. Its own drag keeps working: that runs on
   *  window listeners, and insertion inside it is decided from snapshotted centres, not from
   *  what the pointer is over. */
  inert?: boolean;
  /** Stacking tier, same meaning as Menu's: 3 for a flyout opened from INSIDE another flyout. The
   *  first window sits at 41 and its flyout at 43, so a THIRD has to clear both. */
  layer?: 3 | 4;
  /** Pinned under the scroll — the same chin the first window has, for the same reason. */
  chin?: React.ReactNode;
  children: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; leftward: boolean; w?: number; h?: number } | null>(null);
  const phone = useMediaQuery(SHEET_QUERY);
  const covering = !!cover && (phone || !!drillOnDesk);
  // Same flip-then-clamp as Menu, for the same reason: a deck column is ~450 px and there are two
  // of them, so the side with room is frequently the LEFT one. ★ The PREFERRED side is the one the
  // parent window went (anchor.dir): a cascade that has turned left keeps fanning left, away from
  // the menu it came out of, instead of doubling back over it. The other side is the fallback.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const sec = covering && phone ? coverRect(cover) : null;
    if (sec) return setPos({ left: sec.left, top: sec.top, leftward: false, w: sec.width, h: sec.height });
    // On a desk, a covering page lands in the box its menu opened (drillBox).
    if (covering && !phone && drillBox) return setPos({ left: drillBox.left, top: drillBox.top, leftward: false, w: drillBox.w, h: drillBox.h });
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const M = 6, GAP = 4;
    const rightAt = anchor.right + GAP, leftAt = anchor.left - r.width - GAP;
    const rightFits = rightAt + r.width <= vw - M, leftFits = leftAt >= M;
    const leftward = anchor.dir === "left" ? leftFits || !rightFits : !rightFits && leftFits;
    let left = leftward ? leftAt : rightAt;
    left = Math.max(M, Math.min(left, vw - r.width - M));
    const top = Math.max(M, Math.min(anchor.top - 6, vh - r.height - M));
    setPos({ left, top, leftward });
  }, [anchor.left, anchor.right, anchor.top, anchor.dir, children, covering, cover, phone]);
  return (
    <div
      ref={box}
      className={`fx-palette fx-preset-menu fx-menu-fly ${layer ? `layer-${layer}` : ""} ${inert ? "inert" : ""} ${pos?.leftward ? "fly-left" : ""} ${covering ? "fx-menu-cover" : ""}`}
      role="menu"
      onMouseEnter={onEnter}
      onMouseLeave={covering ? undefined : onLeave}
      style={
        // ★ IT SIZES TO ITS OWN CONTENT. It used to carry `minWidth: <the opening menu's measured
        // width>` so the pair "read as one object at two sizes" — but a window of three short chain
        // names forced to the width of a menu of long ones is not one object, it is one object and
        // a gap. `.fx-preset-menu`'s max-width still caps it, so a long name truncates exactly as
        // it did; what changes is that a short list stops paying for a long one.
        pos ? { left: pos.left, top: pos.top, ...(pos.w ? { width: pos.w, height: pos.h } : {}) } : { left: anchor.right + 4, top: anchor.top, visibility: "hidden" }
      }
    >
      <div className="fx-preset-head">
        <span className="fx-preset-title">{head}</span>
      </div>
      {covering ? (
        <>
          <div className="fx-menu-body">{children}</div>
          {/* ★ BACK LIVES IN THE FOOT, left of Default, always in reach (operator, 2026-11-17: "make the back
              return arrow persistent on the footer too, to the left of default"). */}
          <div className="fx-menu-foot">
            {onLeave && (
              <button className="fx-act fx-menu-back" aria-label="Back" title="Back" onClick={onLeave}>
                ‹
              </button>
            )}
            {chin != null && <div className="fx-menu-chin">{chin}</div>}
          </div>
        </>
      ) : (
        <>
          {chin == null ? children : <div className="fx-menu-body">{children}</div>}
          {chin != null && <div className="fx-menu-chin">{chin}</div>}
        </>
      )}
    </div>
  );
}
