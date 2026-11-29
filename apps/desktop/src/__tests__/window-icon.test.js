import { describe, expect, it } from "vitest";
import { windowIconOptions } from "../window-icon.js";

describe("windowIconOptions", () => {
  it("gives a packaged Linux app's windows the shipped icon", () => {
    expect(windowIconOptions({ platform: "linux", isPackaged: true, resourcesPath: "/opt/Loxaic/resources" })).toEqual({
      icon: "/opt/Loxaic/resources/icon.png",
    });
  });

  it("leaves macOS and Windows to the bundle's icon, and an unpackaged run alone", () => {
    expect(windowIconOptions({ platform: "darwin", isPackaged: true, resourcesPath: "/x" })).toEqual({});
    expect(windowIconOptions({ platform: "win32", isPackaged: true, resourcesPath: "/x" })).toEqual({});
    expect(windowIconOptions({ platform: "linux", isPackaged: false, resourcesPath: "/x" })).toEqual({});
  });
});
