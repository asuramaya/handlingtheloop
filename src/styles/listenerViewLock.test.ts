import { describe, test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// What a listener can touch, asserted against the stylesheets themselves — the same trick
// phoneBoardLayout.test.ts uses, because these are layout facts no unit test can reach.
//
// THE MODEL (operator, 2026-11-14): a listener is a co-DJ with no hands. They see every change
// live and can look anywhere — which deck, which chain, which effect, the phone's FX page — and
// change nothing. There used to be an invisible shield over the whole control third, which also
// took away looking: on a phone the FX page opens only from a tab tap, so a listener never saw the
// host's effects. Now the locked bank is inert by default and a WHITELIST of look-only controls
// takes input back.
const css = (f: string) => readFileSync(resolve(__dirname, f), "utf8");
const setup = css("setup.css");
const fx = css("fx.css");
const board = css("board.css");
const app = readFileSync(resolve(__dirname, "../App.tsx"), "utf8");

describe("a listener looks but does not drive", () => {
  test("no full-surface shield: it swallowed looking along with driving", () => {
    expect(fx).not.toMatch(/\.stage-lock\s*\{/);
    expect(app).not.toMatch(/className="stage-lock"/);
  });

  test("a locked bank is inert by default", () => {
    expect(setup).toMatch(/\.bank\.locked,\s*\n\.xfader-bar\.locked \{[^}]*pointer-events:\s*none/);
  });

  test("ONLY the look-only controls take input back inside a locked bank", () => {
    const back = Array.from(setup.matchAll(/((?:\.bank\.locked [^,{]+,?\s*)+)\{\s*pointer-events:\s*auto;?\s*\}/g))
      .flatMap((m) => m[1].split(",").map((s) => s.trim()).filter(Boolean));
    // Each one changes what THIS device shows, never the deck. Adding to this list is a decision
    // about what a listener may do: check that the handler refuses on `locked` first.
    expect(back.sort()).toEqual(
      [".bank.locked .fx-chains", ".bank.locked .fx-chain:not(.add)", ".bank.locked .fx-tab:not(.fx-tab-add)", ".bank.locked .fx-page-close"].sort(),
    );
  });

  test("the board bar has no look-only control, so a listener's is inert whole", () => {
    expect(setup).toMatch(/\.decks-third\.listening \.board-bar \{[^}]*pointer-events:\s*none/);
    expect(app).toMatch(/decks-third \$\{room\.enabled && !room\.controlling \? "listening" : ""\}/);
  });

  test("the phone really does hide the unfocused deck — which is why looking had to be freed", () => {
    // (still hidden, except while it holds an open menu: Tab must not take an open editor away)
    expect(board).toMatch(/\.bank:not\(\.focused\)(:not\(:has\(\.fx-preset-menu\)\))?\s*\{\s*display:\s*none/);
  });
});
