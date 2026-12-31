import { describe, expect, it } from "vitest";
import type { StreamEventKind } from "@loxaic/types";
import { StreamBroker } from "../broker.ts";
import { MemoryStreamLogDriver } from "../memory.ts";

/** A device that joins while a long tool call is being written is told so, as
 * one that was there is; and nothing is left of it once the call is whole. */
describe("foldSnapshot carries the call being written", () => {
  const broker = new StreamBroker(new MemoryStreamLogDriver(86400), 0);
  const fold = (...events: StreamEventKind[]) => broker.foldSnapshot(events.map((event, i) => ({ seq: i + 1, ts: 0, event }))).messages[0];
  const start: StreamEventKind = { kind: "message.start", message_id: "m1", author_type: "assistant", parent_id: null };
  const writing = (chars: number): StreamEventKind => ({ kind: "tool.writing", message_id: "m1", tool: "fs_write", chars });

  it("keeps the newest size", () => {
    expect(fold(start, writing(900), writing(4_000)).writing).toEqual({ tool: "fs_write", chars: 4_000 });
  });
  it("drops it when the call arrives, and when the reply ends without one", () => {
    expect(fold(start, writing(900), { kind: "tool.call", message_id: "m1", call_id: "c", tool: "fs_write", args: {} })).not.toHaveProperty("writing");
    expect(fold(start, writing(900), { kind: "message.end", message_id: "m1", status: "cancelled" })).not.toHaveProperty("writing");
  });
});
