import { describe, expect, it } from "vitest";
import { crossSiteWrite } from "./security";

describe("crossSiteWrite — CSRF beyond SameSite=Lax", () => {
  const R = (method: string, headers: Record<string, string> = {}) =>
    new Request("https://handlingtheloop.com/api/me/follow", { method, headers });

  it("lets the app's own pages write", () => {
    expect(crossSiteWrite(R("POST", { Origin: "https://handlingtheloop.com", "Sec-Fetch-Site": "same-origin" }))).toBe(false);
  });

  it("refuses a write from another origin, even a sibling subdomain the Lax cookie still rides to", () => {
    expect(crossSiteWrite(R("POST", { Origin: "https://evil.example" }))).toBe(true);
    expect(crossSiteWrite(R("POST", { Origin: "https://user.handlingtheloop.com", "Sec-Fetch-Site": "same-site" }))).toBe(true);
    expect(crossSiteWrite(R("DELETE", { Origin: "https://evil.example" }))).toBe(true);
  });

  it("allows the listed faces (APP_HOST / SITE_HOST / embedders)", () => {
    expect(crossSiteWrite(R("POST", { Origin: "https://app.handlingtheloop.com" }), ["https://app.handlingtheloop.com"])).toBe(false);
  });

  it("falls back to Fetch Metadata when there is no Origin, and refuses an opaque one", () => {
    expect(crossSiteWrite(R("POST", { "Sec-Fetch-Site": "cross-site" }))).toBe(true);
    expect(crossSiteWrite(R("POST", { Origin: "null" }))).toBe(true);
  });

  it("leaves reads and non-browser clients alone", () => {
    expect(crossSiteWrite(R("GET", { Origin: "https://evil.example" }))).toBe(false);
    expect(crossSiteWrite(R("POST"))).toBe(false); // curl / native: no cookie to borrow by accident
  });
});
