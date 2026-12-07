import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachDirectory } from "../host-provider.ts";
import { NO_SHELL_MESSAGE } from "../../executor/shell.ts";

/**
 * A directory on the user's own machine with the shell the executor found for
 * it (executor/shell.ts): on Windows, Git Bash. Stood in for here by Node
 * itself, which proves the mapping on any OS without needing Git installed.
 */
describe("a folder with its machine's shell", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-host-shell-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs a bash or sh command with that shell and its environment", async () => {
    const handle = attachDirectory(dir, { shell: { path: process.execPath, env: { LOXAIC_SHELL_PROBE: "from-shell" } } });
    const script = "console.log(process.env.LOXAIC_SHELL_PROBE + ':' + process.env.LOXAIC_CMD_PROBE)";
    const res = await handle.exec(["bash", "-e", script], { env: { LOXAIC_CMD_PROBE: "from-command" } });
    expect(res.stdout.trim()).toBe("from-shell:from-command");
    const sh = await handle.exec(["sh", "-e", "console.log('sh too')"]);
    expect(sh.stdout.trim()).toBe("sh too");
  });

  it("runs anything else as given", async () => {
    const handle = attachDirectory(dir, { shell: { path: "no-such-shell", env: {} } });
    const res = await handle.exec([process.execPath, "-e", "console.log('direct')"]);
    expect(res.stdout.trim()).toBe("direct");
  });

  it("refuses a bash command, saying what to install, when the machine has no shell", async () => {
    const handle = attachDirectory(dir, { shell: null });
    await expect(handle.exec(["bash", "-lc", "ls"])).rejects.toThrow(NO_SHELL_MESSAGE);
    // Anything else still runs: git, for one, needs no bash.
    await expect(handle.exec([process.execPath, "-e", "1"])).resolves.toMatchObject({ exitCode: 0 });
  });

  it.runIf(process.platform === "win32")("ends a stopped command's whole tree on Windows", async () => {
    const pidFile = path.join(dir, "grandchild.pid");
    // The command starts a grandchild that would outlive a kill of the
    // command alone, and says where it is.
    const script = [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      "setTimeout(() => {}, 60000);",
    ].join(" ");
    const handle = attachDirectory(dir);
    const controller = new AbortController();
    const running = handle.exec([process.execPath, "-e", script], { signal: controller.signal, timeoutMs: 60_000 });
    let grandchild = 0;
    for (let i = 0; i < 100 && !grandchild; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        grandchild = Number(readFileSync(pidFile, "utf8"));
      } catch {
        // Not written yet.
      }
    }
    expect(grandchild).toBeGreaterThan(0);
    controller.abort();
    await expect(running).resolves.toMatchObject({ exitCode: 130 });
    await new Promise((r) => setTimeout(r, 1000));
    expect(() => process.kill(grandchild, 0)).toThrow();
  }, 30_000);
});
