import { describe, expect, it } from "vitest";
import { StreamBroker } from "../broker.ts";
import { MemoryStreamLogDriver } from "../memory.ts";
import type { StreamRecord } from "../types.ts";

/**
 * Pure unit test on foldSnapshot's two waits a client reconnecting mid-run
 * must be told about: a permission check under way (`checking`), and an
 * approval nobody has answered yet. Answered means answered: the approval is
 * gone from the snapshot at `approval.resolved`, though the command it allowed
 * may run for minutes before its `tool.result`.
 */
describe("foldSnapshot's check and approval", () => {
  const broker = new StreamBroker(new MemoryStreamLogDriver(86400), 0);
  const rec = (seq: number, event: StreamRecord["event"]): StreamRecord => ({ seq, ts: Date.now(), event });
  const call = rec(1, { kind: "tool.call", message_id: "m1", call_id: "c1", tool: "bash", args: { command: "curl x" } });

  it("says which call is being checked until the check ends", () => {
    const during = broker.foldSnapshot([call, rec(2, { kind: "check.start", call_id: "c1", tool: "bash" })]);
    expect(during.checking).toEqual({ call_id: "c1", tool: "bash" });

    const after = broker.foldSnapshot([
      call,
      rec(2, { kind: "check.start", call_id: "c1", tool: "bash" }),
      rec(3, { kind: "check.end", call_id: "c1", outcome: "allow" }),
    ]);
    expect(after.checking).toBeUndefined();
  });

  it("keeps the check when another call's check ends, and drops it with its own call's result", () => {
    const other = broker.foldSnapshot([
      call,
      rec(2, { kind: "check.start", call_id: "c1", tool: "bash" }),
      rec(3, { kind: "check.end", call_id: "c0", outcome: "allow" }),
    ]);
    expect(other.checking).toEqual({ call_id: "c1", tool: "bash" });

    const result = broker.foldSnapshot([
      call,
      rec(2, { kind: "check.start", call_id: "c1", tool: "bash" }),
      rec(3, { kind: "tool.result", message_id: "m1", call_id: "c1", tool: "bash", output: "stopped", ok: false }),
    ]);
    expect(result.checking).toBeUndefined();
  });

  it("drops an approval the moment it is answered, long before the command's result", () => {
    const asked = [call, rec(2, { kind: "approval.request", call_id: "c1", tool: "bash", args: { command: "curl x" } })] as const;
    expect(broker.foldSnapshot([...asked]).pending_approval).toMatchObject({ call_id: "c1" });

    const answered = broker.foldSnapshot([...asked, rec(3, { kind: "approval.resolved", call_id: "c1", answer: "allowed" })]);
    expect(answered.pending_approval).toBeUndefined();
  });

  it("keeps an approval when a different call is answered", () => {
    const snapshot = broker.foldSnapshot([
      call,
      rec(2, { kind: "approval.request", call_id: "c1", tool: "bash", args: { command: "curl x" } }),
      rec(3, { kind: "approval.resolved", call_id: "c0", answer: "denied" }),
    ]);
    expect(snapshot.pending_approval).toMatchObject({ call_id: "c1" });
  });
});

describe("foldSnapshot's check a person can act on", () => {
  const broker = new StreamBroker(new MemoryStreamLogDriver(86400), 0);
  const rec = (seq: number, event: StreamRecord["event"]): StreamRecord => ({ seq, ts: Date.now(), event });
  const facts = { call_id: "c1", tool: "bash", args: { command: "curl x" }, mode: "auto" as const, granter_user_id: "u1" };

  it("carries what an answer needs, and where to watch it once that is said", () => {
    const first = rec(1, { kind: "check.start", ...facts });
    expect(broker.foldSnapshot([first]).checking).toEqual(facts);
    const opened = rec(2, { kind: "check.start", ...facts, conversation_id: "k", model: "m", effort: "Low" });
    expect(broker.foldSnapshot([first, opened]).checking).toEqual({ ...facts, conversation_id: "k", model: "m", effort: "Low" });
  });

  it("withdraws the question for a call that is checked again, and no other", () => {
    const asked = rec(1, { kind: "approval.request", call_id: "c1", tool: "bash", args: {} });
    expect(broker.foldSnapshot([asked, rec(2, { kind: "check.start", ...facts })])).not.toHaveProperty("pending_approval");
    expect(broker.foldSnapshot([asked, rec(2, { kind: "check.start", ...facts, call_id: "c2" })]).pending_approval).toMatchObject({ call_id: "c1" });
  });
});
