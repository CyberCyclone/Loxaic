import { describe, it, expect } from "vitest";
import { launchSplashPageUrl, splashBackground, windowBackground } from "../launch-splash.js";

const page = (dark) => decodeURIComponent(launchSplashPageUrl(dark).replace(/^data:text\/html;charset=utf-8,/, ""));

describe("launchSplashPageUrl", () => {
  it("is a self-contained data: URL", () => {
    expect(launchSplashPageUrl(false)).toMatch(/^data:text\/html;charset=utf-8,/);
  });

  it.each([
    ["light", false, "#ffffff", "#47740e"],
    ["dark", true, "#13161a", "#a3e635"],
  ])("draws the mark in the design system's colours in %s", (_theme, dark, background, mark) => {
    expect(splashBackground(dark)).toBe(background);
    expect(page(dark)).toContain(`background:${background}`);
    expect(page(dark)).toMatch(new RegExp(`<svg viewBox="0 0 64 64"[^>]*><path fill="${mark}" d="M36 59 `));
  });

  it("gives the app's own window the page's background in the same theme", () => {
    expect(windowBackground(false)).toBe("#f9fafc");
    expect(windowBackground(true)).toBe("#13161a");
  });

  it("loads nothing from anywhere (no script, no remote resource)", () => {
    expect(page(true)).toContain("default-src 'none'");
    expect(page(true)).not.toMatch(/<script|src=|href=/i);
  });

  it("says what is happening", () => {
    expect(page(false)).toContain("Starting Loxaic…");
  });
});
