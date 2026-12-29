// Operator, 2026-12-29: "color discrepancies in shifting and pressing". One meaning per colour on the
// board: SHIFT's colour says "this does something else now", never "on"; every press answers the same.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const css = readdirSync("src/styles").filter((f) => f.endsWith(".css")).map((f) => readFileSync(`src/styles/${f}`, "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim().replace(/\s+/g, " "), body: m[2] }));
const bodyOf = (sel: string) => rules.filter((r) => r.sel.split(/,\s*(?![^(]*\))/).includes(sel)).map((r) => r.body).join("\n");
const deck = readFileSync("src/components/DeckControls.tsx", "utf8");

describe("one meaning per colour on the board", () => {
  test("ON is the deck's colour (SYNC had no look at all, ⌗ and KEY wore SHIFT's)", () => {
    for (const sel of [".hw-btn.sync.on", ".hw-btn.key.on", ".jog-btn.mag.on", ".pad-mode button.on"]) {
      expect(bodyOf(sel), sel).toContain("var(--accent)");
      expect(bodyOf(sel), sel).not.toContain("--shift");
    }
    expect(bodyOf(".loop-btn.armed")).not.toContain("--shift");
  });
  test("a finger and the controller press alike, in SHIFT's colour while SHIFT is on", () => {
    const press = rules.find((r) => r.sel.startsWith("[data-hw-down],"));
    expect(press?.sel).toContain(".bank button:active");
    expect(press?.body).toContain("var(--act, var(--accent))");
    expect(bodyOf(".bank.shifted")).toContain("--act: var(--shift)");
  });
  test("a hover never sticks after a tap on a phone", () => {
    for (const sel of [".hw-btn", ".jog-btn", ".loop-btn", ".pad-mode button", ".keylock-btn"])
      expect(css, sel).toMatch(new RegExp(`@media \\(hover: hover\\) \\{\\s*${sel.replace(/[.]/g, "\\.")}:hover`));
  });
  test("what SHIFT leaves alone is not tinted: the beat-loop sizes, and IN / OUT / EXIT in ROLL or FX 2", () => {
    expect(css).not.toMatch(/\.bank\.shifted \.loop-sizes/);
    expect(css).not.toMatch(/\.bank\.in-shifted-mode \.loop-btn/);
  });
  test("SHIFT on KEY and SYNC does on screen what SHIFT + A / F do", () => {
    expect(deck).toMatch(/shift \|\| e\.shiftKey\) zero\("pitch"\);[^\n]*\n\s*else onKey\(\)/);
    expect(deck).toMatch(/shift \|\| e\.shiftKey\) zero\("tempo"\);[^\n]*\n\s*else onSync\(\)/);
  });
});
