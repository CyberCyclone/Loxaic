import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A child whose events this file orders by hand. The real order needs two
 * children reaped by one SIGCHLD on Linux, and never happens on macOS.
 */
class FakeChild extends EventEmitter {
  pid = undefined;
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn();
}
let child: FakeChild;
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: () => child,
}));

const { attachDirectory } = await import("../host-provider.ts");

beforeEach(() => {
  child = new FakeChild();
});

describe("a host command's output, when it exits before its pipes are read", () => {
  it("is returned whole", async () => {
    const result = attachDirectory("/tmp").exec(["git", "rev-list"]);
    child.emit("exit", 0, null);
    await sleep(20);
    child.stdout.end("0\t0\n");
    child.stderr.end("a warning\n");
    await sleep(20);
    child.emit("close", 0, null);
    expect(await result).toMatchObject({ exitCode: 0, stdout: "0\t0\n", stderr: "a warning\n", timedOut: false });
  });

  it("is not waited for without end while a background process holds the pipes", async () => {
    const result = attachDirectory("/tmp").exec(["bash", "-lc", "npm run dev &"]);
    child.stdout.write("started\n");
    child.emit("exit", 0, null);
    // No `close`: the dev server still has stdout.
    expect(await result).toMatchObject({ exitCode: 0, stdout: "started\n", timedOut: false });
  }, 5_000);

  it("keeps the exit code of a command that finished inside its budget", async () => {
    const result = attachDirectory("/tmp").exec(["true"], { timeoutMs: 50 });
    child.emit("exit", 0, null);
    await sleep(120);
    child.emit("close", 0, null);
    expect(await result).toMatchObject({ exitCode: 0, timedOut: false });
  });
});
