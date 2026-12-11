import { describe, expect, it } from "vitest";
import { helloCapabilities } from "../protocol.ts";

describe("what an executor announces", () => {
  it("answers file reads and searches itself only on Windows, which has no rg", () => {
    expect(helloCapabilities({ platform: "win32", container: false, shell: true })).toEqual({ direct: true, container: false, shell: true, files: true, makeDir: true, repos: true, storage: true });
    // macOS and Linux keep the server's rg and awk: rg's dialect, .gitignore, linear-time matching.
    for (const platform of ["darwin", "linux"]) {
      expect(helloCapabilities({ platform, container: true, shell: true })).toEqual({ direct: true, container: true, shell: true, files: false, makeDir: true, repos: true, storage: true });
    }
  });
});
