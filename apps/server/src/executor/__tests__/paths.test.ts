import { describe, expect, it } from "vitest";
import { isDrivePath, msysToDrive, toWirePath } from "../paths.ts";

describe("a Windows path on the wire", () => {
  it("has forward slashes and an uppercase drive", () => {
    expect(toWirePath("c:\\Users\\me\\work", "win32")).toBe("C:/Users/me/work");
    expect(toWirePath("D:/x", "win32")).toBe("D:/x");
  });

  it("is left alone off Windows, where a backslash is part of a name", () => {
    expect(toWirePath("/home/me/a\\b", "linux")).toBe("/home/me/a\\b");
  });

  it("knows a drive path in either spelling, and nothing else", () => {
    expect(isDrivePath("C:\\x")).toBe(true);
    expect(isDrivePath("c:/x")).toBe(true);
    expect(isDrivePath("C:x")).toBe(false);
    expect(isDrivePath("/c/x")).toBe(false);
    expect(isDrivePath("//server/share")).toBe(false);
  });

  it("reads Git Bash's /c/… as the drive it names", () => {
    expect(msysToDrive("/c/Users/me")).toBe("C:/Users/me");
    expect(msysToDrive("/d")).toBe("D:/");
    expect(msysToDrive("/home/me")).toBeNull();
    expect(msysToDrive("/cc/x")).toBeNull();
  });
});
