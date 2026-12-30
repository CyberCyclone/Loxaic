import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseTheme, loadTheme } from "../theme-store.js";

let dir;
let nativeTheme;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "loxaic-theme-"));
  nativeTheme = { themeSource: "system" };
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("the theme kept for the launch splash", () => {
  it("is the system's until one is chosen", () => {
    expect(loadTheme(dir)).toBe("system");
  });

  it.each(["light", "dark"])("applies %s and keeps it for the next launch, and gives it up again", (theme) => {
    for (const next of [theme, "system"]) {
      chooseTheme(nativeTheme, dir, next);
      expect(nativeTheme.themeSource).toBe(next);
      expect(loadTheme(dir)).toBe(next);
    }
  });

  it("writes nothing for a page that only reports the default", () => {
    const missing = path.join(dir, "not-made");
    chooseTheme(nativeTheme, missing, "system");
    expect(existsSync(missing)).toBe(false);
  });

  it("applies a choice that cannot be kept, and says so", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    nativeTheme.themeSource = "dark";
    // A folder where the file belongs: unreadable as a choice, and every write
    // fails, whoever runs the test.
    mkdirSync(path.join(dir, "theme.json"));
    chooseTheme(nativeTheme, dir, "light");
    expect(nativeTheme.themeSource).toBe("light");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("could not keep the theme"));
  });

  it("refuses anything that is not a theme, and keeps the one it has", () => {
    chooseTheme(nativeTheme, dir, "dark");
    for (const bad of ["solarized", "", null, undefined, { theme: "light" }]) chooseTheme(nativeTheme, dir, bad);
    expect(nativeTheme.themeSource).toBe("dark");
    expect(JSON.parse(readFileSync(path.join(dir, "theme.json"), "utf8"))).toEqual({ theme: "dark" });
  });

  it.each(["not json", "null", '{"theme":"solarized"}'])("falls back to the system's on a damaged file: %s", (text) => {
    writeFileSync(path.join(dir, "theme.json"), text);
    expect(loadTheme(dir)).toBe("system");
  });
});
