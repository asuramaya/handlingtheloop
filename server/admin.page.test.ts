// The admin page is one HTML string with its script inline inside a TS template literal, so an
// escaping slip (a `\\d` that should be `\d` in the emitted JS) only shows up as a dead page in
// production. This renders the page through the real handler and proves its script parses.
import { describe, expect, it, vi } from "vitest";

vi.mock("./access", () => ({ verifyAccess: async () => ({ ok: true, email: "admin@example.test" }) }));
const { handleAdmin, cleanIsrc } = await import("./admin");

async function page(): Promise<string> {
  const res = await handleAdmin(new Request("https://admin.example.test/"), { DB: {} as never, AUDIO: {} as never } as never, {
    waitUntil() {},
  });
  expect(res.status).toBe(200);
  return res.text();
}

describe("admin page", () => {
  it("serves a script that parses", async () => {
    const html = await page();
    if (process.env.HTL_ADMIN_HTML) (await import("node:fs")).writeFileSync(process.env.HTL_ADMIN_HTML, html);
    const m = html.match(/<script nonce="[0-9a-f]+">([\s\S]*?)<\/script>/);
    expect(m).not.toBeNull();
    expect(() => new Function(m![1])).not.toThrow();
  });

  it("has the usage tab and ISRC-aware takedown box", async () => {
    const html = await page();
    expect(html).toContain("data-t=usage");
    expect(html).toContain("/api/usage/export?format=dsrf");
    expect(html).toMatch(/an ISRC/);
  });
});

describe("bugs tab", () => {
  it("has the Bugs tab, its routes, and the Health line that links into it", async () => {
    const html = await page();
    expect(html).toContain("data-t=bugs");
    expect(html).toContain("<section id=bugs class=hide>");
    for (const route of ["/api/bugs?", "/api/bugs/one?id=", "/api/bugs/crashes", "/api/bugs/builds", "/api/bugs/resolve", "/api/bugs/resolve-signature"]) {
      expect(html).toContain(route);
    }
    expect(html).toContain("showBugs(kind)"); // the Health links route through showBugs
    expect(html).toMatch(/New crash signatures \(24 h\)/);
    // the tab switcher knows the section, or clicking it would leave the previous tab showing
    expect(html).toMatch(/\['community',[^\]]*'bugs'\]/);
  });
});

describe("cleanIsrc", () => {
  it("accepts an ISRC with or without hyphens, any case, and returns it canonical", () => {
    expect(cleanIsrc("us-rc1-76-07839")).toBe("USRC17607839");
    expect(cleanIsrc("USRC17607839")).toBe("USRC17607839");
    expect(cleanIsrc("USRC1760783")).toBeNull();
    expect(cleanIsrc("dQw4w9WgXcQ")).toBeNull();
    expect(cleanIsrc(42)).toBeNull();
  });
});
