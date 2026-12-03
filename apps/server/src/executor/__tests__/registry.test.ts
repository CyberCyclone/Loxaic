import { afterEach, describe, expect, it } from "vitest";
import {
  __resetExecutorsForTest,
  callExecutor,
  ExecutorCallError,
  ExecutorOfflineError,
  ExecutorTimeoutError,
  getExecutor,
  handleExecutorResult,
  listExecutors,
  registerExecutor,
  RunModelsError,
  setExecutorRunModels,
  updateExecutorNode,
  updateExecutorRoots,
  type ExecutorConnection,
} from "../registry.ts";
import type { ServerToExecutor } from "../protocol.ts";

/** A connection whose "executor" is a function: what it answers, or not. */
function fakeConnection(
  overrides: Partial<ExecutorConnection> & { onCall?: (call: Extract<ServerToExecutor, { type: "call" }>) => void },
): ExecutorConnection & { closed: { code: number; reason: string } | null; sent: ServerToExecutor[] } {
  const conn = {
    executorId: "machine-a",
    userId: "user-1",
    name: "Casey's laptop",
    platform: "darwin",
    capabilities: { direct: true, container: false },
    roots: ["/Users/casey/code"],
    closed: null as { code: number; reason: string } | null,
    sent: [] as ServerToExecutor[],
    send(message: ServerToExecutor) {
      conn.sent.push(message);
      if (message.type === "call") overrides.onCall?.(message);
    },
    close(code: number, reason: string) {
      conn.closed = { code, reason };
    },
    ...overrides,
  };
  return conn;
}

afterEach(() => {
  __resetExecutorsForTest();
});

describe("registration", () => {
  it("lists a user's connected machines, and only theirs", () => {
    registerExecutor(fakeConnection({}));
    registerExecutor(fakeConnection({ executorId: "machine-b", userId: "user-2", name: "Other" }));
    expect(listExecutors("user-1").map((e) => e.executorId)).toEqual(["machine-a"]);
    expect(listExecutors("user-2").map((e) => e.executorId)).toEqual(["machine-b"]);
    expect(listExecutors("nobody")).toEqual([]);
    expect(getExecutor("machine-a")?.name).toBe("Casey's laptop");
  });

  it("forgets a machine when its socket closes, but still knows its name for the offline message", async () => {
    const unregister = registerExecutor(fakeConnection({}));
    unregister?.();
    expect(getExecutor("machine-a")).toBeNull();
    await expect(callExecutor("machine-a", "ping", {})).rejects.toThrow(/Your machine Casey's laptop is offline/);
  });

  it("names no machine it has never seen", async () => {
    await expect(callExecutor("never", "ping", {})).rejects.toThrow(/The machine this workspace lives on is offline/);
  });

  it("replaces an older connection with the same id and closes it", () => {
    const first = fakeConnection({});
    const unregisterFirst = registerExecutor(first);
    const second = fakeConnection({ name: "Casey's laptop (restarted)" });
    registerExecutor(second);
    expect(first.closed?.code).toBe(4000);
    expect(getExecutor("machine-a")?.name).toBe("Casey's laptop (restarted)");
    // The stale socket's own close must not unregister the newer one.
    unregisterFirst?.();
    expect(getExecutor("machine-a")?.name).toBe("Casey's laptop (restarted)");
  });

  it("refuses a connection claiming another user's executor id, and keeps the real one", () => {
    // Replacement is for the same user's restarted desktop. The id is a UUID
    // in a config file, not a secret; a stranger who learned it could
    // otherwise evict the machine and receive its owner's commands.
    const real = fakeConnection({});
    registerExecutor(real);
    const impostor = fakeConnection({ userId: "user-2", name: "Impostor" });
    expect(registerExecutor(impostor)).toBeNull();
    expect(impostor.closed?.code).toBe(4003);
    expect(real.closed).toBeNull();
    expect(getExecutor("machine-a")?.userId).toBe("user-1");
  });

  it("takes a roots update", () => {
    registerExecutor(fakeConnection({}));
    updateExecutorRoots("machine-a", ["/a", "/b"]);
    expect(getExecutor("machine-a")?.roots).toEqual(["/a", "/b"]);
  });
});

describe("calls", () => {
  it("round-trips a call to its result by correlation id", async () => {
    registerExecutor(
      fakeConnection({
        onCall: (call) => {
          // Answer out of order to prove correlation is by id, not arrival.
          setTimeout(() => { handleExecutorResult("machine-a", { type: "result", id: call.id, ok: true, value: { echoed: call.params } }); }, 5);
        },
      }),
    );
    const [a, b] = await Promise.all([
      callExecutor("machine-a", "ping", { n: 1 }),
      callExecutor("machine-a", "ping", { n: 2 }),
    ]);
    expect(a).toEqual({ echoed: { n: 1 } });
    expect(b).toEqual({ echoed: { n: 2 } });
  });

  it("surfaces the executor's own refusal as the error message", async () => {
    registerExecutor(
      fakeConnection({
        onCall: (call) => {
          handleExecutorResult("machine-a", { type: "result", id: call.id, ok: false, error: "/etc is not inside a folder you have chosen for Loxaic" });
        },
      }),
    );
    await expect(callExecutor("machine-a", "readFile", {})).rejects.toBeInstanceOf(ExecutorCallError);
    await expect(callExecutor("machine-a", "readFile", {})).rejects.toThrow(/not inside a folder you have chosen/);
  });

  it("times out a call the executor never answers, naming the machine", async () => {
    registerExecutor(fakeConnection({}));
    await expect(callExecutor("machine-a", "exec", {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(ExecutorTimeoutError);
    await expect(callExecutor("machine-a", "exec", {}, { timeoutMs: 20 })).rejects.toThrow(/Casey's laptop did not answer \(exec\)/);
  });

  it("fails in-flight calls when the machine disconnects, rather than leaving them hanging", async () => {
    const unregister = registerExecutor(fakeConnection({}));
    const pending = callExecutor("machine-a", "exec", {}, { timeoutMs: 60_000 });
    unregister?.();
    await expect(pending).rejects.toThrow(/disconnected before this call completed/);
  });

  it("ignores a late answer to a call that already timed out", async () => {
    let seen: string | null = null;
    registerExecutor(fakeConnection({ onCall: (call) => { seen = call.id; } }));
    await expect(callExecutor("machine-a", "ping", {}, { timeoutMs: 10 })).rejects.toBeInstanceOf(ExecutorTimeoutError);
    expect(() => { handleExecutorResult("machine-a", { type: "result", id: seen ?? "", ok: true, value: 1 }); }).not.toThrow();
  });

  it("is an offline error, not a timeout, when nothing is connected", async () => {
    await expect(callExecutor("machine-a", "ping", {})).rejects.toBeInstanceOf(ExecutorOfflineError);
  });
});

describe("cancelling a call", () => {
  it("sends the call before the cancel that names it, for a signal already aborted", async () => {
    // A cancel that arrived first landed in an empty map on the executor
    // and was dropped; the call then ran to completion on the user's
    // machine — the batch-Stop case, still open on this path.
    const controller = new AbortController();
    controller.abort();
    const conn = fakeConnection({});
    registerExecutor(conn);
    const pending = callExecutor("machine-a", "exec", { command: ["sleep", "5"] }, { timeoutMs: 50, signal: controller.signal });
    expect(conn.sent.map((m) => m.type)).toEqual(["call", "exec.cancel"]);
    const call = conn.sent[0];
    const cancel = conn.sent[1];
    expect(cancel.type === "exec.cancel" && call.type === "call" && cancel.id === call.id).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(ExecutorTimeoutError);
  });

  it("sends exec.cancel naming the call, and still settles on the executor's own answer", async () => {
    // Cancellation deliberately does not settle the promise here: the
    // executor kills the command and then answers the original call, so the
    // partial output it produced still comes back rather than being thrown
    // away for a synthetic "cancelled" result (#119).
    const controller = new AbortController();
    let callId = "";
    const conn = fakeConnection({ onCall: (call) => { callId = call.id; } });
    registerExecutor(conn);

    const pending = callExecutor("machine-a", "exec", { command: ["sleep", "5"] }, {
      timeoutMs: 5_000,
      signal: controller.signal,
    });

    controller.abort();
    const cancel = conn.sent.find((m) => m.type === "exec.cancel");
    expect(cancel).toEqual({ type: "exec.cancel", id: callId });

    // The executor answers as it always would; the caller sees that result.
    handleExecutorResult("machine-a", { type: "result", id: callId, ok: true, value: { exitCode: 130, stdout: "partial" } });
    await expect(pending).resolves.toEqual({ exitCode: 130, stdout: "partial" });
  });

  it("does nothing for a signal that aborts after the call has answered", async () => {
    const controller = new AbortController();
    let callId = "";
    const conn = fakeConnection({ onCall: (call) => { callId = call.id; } });
    registerExecutor(conn);

    const pending = callExecutor("machine-a", "exec", {}, { timeoutMs: 5_000, signal: controller.signal });
    handleExecutorResult("machine-a", { type: "result", id: callId, ok: true, value: "done" });
    await expect(pending).resolves.toBe("done");

    // The listener is removed when the call settles, so a later abort — the
    // run ending for some other reason — cannot send a cancel for an id the
    // executor has already forgotten.
    controller.abort();
    expect(conn.sent.some((m) => m.type === "exec.cancel")).toBe(false);
  });
});

describe("the owner's remote node switch (#371)", () => {
  const on = { available: true, enabled: true };
  const off = { available: true, enabled: false };

  function nodeSets(conn: { sent: ServerToExecutor[] }) {
    return conn.sent.filter((m) => m.type === "node.set");
  }

  it("keeps the desktop's switch from its hello, and copies it out", () => {
    registerExecutor(fakeConnection({ node: off }));
    const listed = listExecutors("user-1")[0];
    expect(listed.node).toEqual(off);
    if (listed.node) listed.node.enabled = true;
    expect(getExecutor("machine-a")?.node).toEqual(off);
  });

  it("knows nothing of a switch an older executor never sent", () => {
    registerExecutor(fakeConnection({}));
    expect(getExecutor("machine-a")?.node).toBeNull();
  });

  it("asks the desktop, and answers once it reports the switch in that position", async () => {
    const conn = fakeConnection({ node: off });
    registerExecutor(conn);
    let settled = false;
    const done = setExecutorRunModels("machine-a", true).then((info) => {
      settled = true;
      return info;
    });
    expect(nodeSets(conn)).toEqual([{ type: "node.set", enabled: true }]);
    // Still off (a report about something else): not an answer.
    updateExecutorNode("machine-a", off);
    await Promise.resolve();
    expect(settled).toBe(false);
    updateExecutorNode("machine-a", on);
    expect((await done).node).toEqual(on);
  });

  it("lets the last of two quick opposite requests win, and fails the one it replaced", async () => {
    // Off; "on" is on its way to the desktop when "off" arrives. The switch
    // still reads off, but "off" must reach the desktop after "on" does.
    const conn = fakeConnection({ node: off });
    registerExecutor(conn);
    const first = setExecutorRunModels("machine-a", true);
    let settled = false;
    const second = setExecutorRunModels("machine-a", false).then((info) => {
      settled = true;
      return info;
    });
    await expect(first).rejects.toMatchObject({ reason: "superseded", message: expect.stringMatching(/newer request turned "Run models" off/) as unknown });
    expect(nodeSets(conn)).toEqual([
      { type: "node.set", enabled: true },
      { type: "node.set", enabled: false },
    ]);
    // The desktop applies them in order: "on" is no answer to "off".
    updateExecutorNode("machine-a", on);
    await Promise.resolve();
    expect(settled).toBe(false);
    updateExecutorNode("machine-a", off);
    expect((await second).node).toEqual(off);
  });

  it("answers at once, asking nothing, when the switch is already there", async () => {
    const conn = fakeConnection({ node: on });
    registerExecutor(conn);
    expect((await setExecutorRunModels("machine-a", true)).node).toEqual(on);
    expect(nodeSets(conn)).toEqual([]);
  });

  it("refuses a desktop that cannot run models for this server, or never said", async () => {
    const unavailable = fakeConnection({ node: { available: false, enabled: false } });
    registerExecutor(unavailable);
    await expect(setExecutorRunModels("machine-a", true)).rejects.toMatchObject({ reason: "unavailable" });
    expect(nodeSets(unavailable)).toEqual([]);

    const silent = fakeConnection({ executorId: "machine-b" });
    registerExecutor(silent);
    await expect(setExecutorRunModels("machine-b", true)).rejects.toMatchObject({ reason: "unavailable" });
    expect(nodeSets(silent)).toEqual([]);
  });

  it("ends the wait when the desktop says the switch went unavailable", async () => {
    registerExecutor(fakeConnection({ node: off }));
    const done = setExecutorRunModels("machine-a", true);
    updateExecutorNode("machine-a", { available: false, enabled: false });
    await expect(done).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("fails a wait when the desktop disconnects or is replaced", async () => {
    const unregister = registerExecutor(fakeConnection({ node: off }));
    const dropped = setExecutorRunModels("machine-a", true);
    unregister?.();
    await expect(dropped).rejects.toMatchObject({ reason: "offline" });

    registerExecutor(fakeConnection({ node: off }));
    const replaced = setExecutorRunModels("machine-a", true);
    registerExecutor(fakeConnection({ node: off }));
    await expect(replaced).rejects.toMatchObject({ reason: "offline" });
  });

  it("says a machine that is not connected is offline", async () => {
    await expect(setExecutorRunModels("machine-a", true)).rejects.toBeInstanceOf(RunModelsError);
    await expect(setExecutorRunModels("machine-a", true)).rejects.toMatchObject({ reason: "offline" });
  });

  it("gives up when the desktop never answers", async () => {
    registerExecutor(fakeConnection({ node: off }));
    await expect(setExecutorRunModels("machine-a", true, 30)).rejects.toMatchObject({
      reason: "timeout",
      message: expect.stringMatching(/did not answer/) as unknown,
    });
  });
});
