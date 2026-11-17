import { describe, expect, it } from "vitest";
import { EDGE_PX, inEdge, onDragSurface } from "./edgeSwipeGuard";

type Fake = { ta: string; parentElement: Fake | null; ownerDocument: null };
const chain = (...tas: string[]): Fake => {
  // first is the target, last is the outermost ancestor
  let parent: Fake | null = null;
  for (let i = tas.length - 1; i >= 0; i--) parent = { ta: tas[i], parentElement: parent, ownerDocument: null };
  return parent!;
};
const ta = (e: Element) => (e as unknown as Fake).ta;

describe("edge swipe guard", () => {
  it("knows the edge zones on both sides of the screen", () => {
    expect(inEdge(0, 390)).toBe(true);
    expect(inEdge(EDGE_PX, 390)).toBe(true);
    expect(inEdge(EDGE_PX + 1, 390)).toBe(false);
    expect(inEdge(195, 390)).toBe(false);
    expect(inEdge(390 - EDGE_PX, 390)).toBe(true);
    expect(inEdge(389, 390)).toBe(true);
  });

  it("claims a touch only on a drag surface (touch-action: none on it or an ancestor)", () => {
    // an EQ handle inside the curve that declares touch-action: none
    expect(onDragSurface(chain("auto", "none", "auto") as unknown as Element, ta)).toBe(true);
    // the fader itself
    expect(onDragSurface(chain("none") as unknown as Element, ta)).toBe(true);
    // a plain button or a scrolling list: left to the browser, so taps and scrolls still work
    expect(onDragSurface(chain("manipulation", "auto", "pan-y") as unknown as Element, ta)).toBe(false);
    expect(onDragSurface(null, ta)).toBe(false);
  });
});
