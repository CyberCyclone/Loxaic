import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextOverflowError } from "../../../inference/context-overflow.ts";
import { RequestRefusedError } from "../../../inference/request-refused.ts";
import type { ChatMessage, StreamEvent, StreamOptions } from "../../../inference/provider.ts";

/** What each request in turn does: the events it sends, then how it fails. */
const script = vi.hoisted(() => ({ turns: [] as { events: unknown[]; error?: Error }[], choices: [] as unknown[] }));
vi.mock("../../../inference/provider.ts", () => ({
  // eslint-disable-next-line @typescript-eslint/require-await -- a stream, as the real one is
  streamCompletion: async function* (_model: string, _messages: ChatMessage[], options: StreamOptions) {
    script.choices.push(options.toolChoice);
    const turn = script.turns.shift();
    if (!turn) throw new Error("asked once too often");
    for (const e of turn.events) yield e;
    if (turn.error) throw turn.error;
  },
}));
const { streamForcingTool } = await import("../forced-tool.ts");

const delta = { type: "delta", content: "x" };
const cache = { type: "cache", cache: {} };
const refused: string[] = [];

async function run(turns: typeof script.turns, options: StreamOptions = {}): Promise<StreamEvent[]> {
  script.turns = turns;
  const events: StreamEvent[] = [];
  for await (const e of streamForcingTool("m", [], options, "todo_write", (reason) => refused.push(reason))) events.push(e);
  return events;
}

describe("a request made to call one tool", () => {
  afterEach(() => {
    script.choices.length = 0;
    refused.length = 0;
  });

  it("names the tool, and is sent once when the backend takes it", async () => {
    expect(await run([{ events: [delta] }])).toEqual([delta]);
    expect(script.choices).toEqual([{ name: "todo_write" }]);
    expect(refused).toEqual([]);
  });

  it("is sent again as any other request when refused, saved cache restored or not", async () => {
    expect(await run([{ events: [cache], error: new RequestRefusedError("Invalid tool_choice") }, { events: [delta] }])).toEqual([cache, delta]);
    expect(script.choices).toEqual([{ name: "todo_write" }, undefined]);
    expect(refused).toEqual(["Invalid tool_choice"]);
  });

  it.each([
    ["with nothing to show for it", []],
    ["while the prompt was read", [{ type: "progress", progress: {} }]],
  ])("is not sent again after any other failure, %s", async (_when, events) => {
    await expect(run([{ events, error: new Error("the backend died") }])).rejects.toThrow("the backend died");
    expect(script.choices).toHaveLength(1);
    expect(refused).toEqual([]);
  });

  it("is not sent again after a stop, or when the prompt does not fit", async () => {
    await expect(run([{ events: [], error: new RequestRefusedError("no") }], { signal: AbortSignal.abort() })).rejects.toThrow("no");
    await expect(run([{ events: [], error: new ContextOverflowError("too long") }])).rejects.toBeInstanceOf(ContextOverflowError);
    expect(script.choices).toHaveLength(2);
    expect(refused).toEqual([]);
  });

  it("fails with the second request's reason when both fail", async () => {
    await expect(run([{ events: [], error: new RequestRefusedError("first") }, { events: [], error: new Error("second") }])).rejects.toThrow("second");
  });
});
