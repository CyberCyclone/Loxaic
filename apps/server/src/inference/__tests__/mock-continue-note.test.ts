import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPACTION_CONTINUE_NUDGE, RUN_ANSWER_AGAIN_NUDGE, RUN_CONTINUE_NUDGE } from "@loxaic/types";
import { streamCompletion, type ChatMessage, type OpenAiTool } from "../provider.ts";
import { __resetMockScenariosForTest } from "../mock-scenarios.ts";

/**
 * A retry after a step writes a note asking the model to continue the task.
 * A real model carries on with the task it was given, so the mock carries on
 * with the turn's scenario at its next step rather than reading the note as a
 * prompt of its own — what lets an e2e run a long scenario past a retry.
 */
const todoTool: OpenAiTool = {
  type: "function",
  function: { name: "todo_write", description: "write todos", parameters: { type: "object" } },
};

const step = (text: string) => ({ tool: "todo_write", args: { todos: [{ id: "1", text, status: "pending" }] } });

async function callsFor(messages: ChatMessage[]): Promise<{ name: string; arguments: string }[]> {
  let calls: { function: { name: string; arguments: string } }[] = [];
  for await (const event of streamCompletion("mock-model", messages, { tools: [todoTool] })) {
    if (event.type === "done") calls = event.result.toolCalls;
  }
  return calls.map((c) => c.function);
}

describe("the mock after a retry's note", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "mock-continue-note-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.stubEnv("MOCK_INFERENCE", "true");
    const file = path.join(dir, "scenarios.json");
    writeFileSync(file, JSON.stringify([
      { match: "walk three steps", steps: [step("one"), step("two"), step("three")], finalText: "[Mock] walked.\n" },
      { match: "compacted into the summary", steps: [step("after compaction")] },
    ]));
    process.env.MOCK_SCENARIOS_FILE = file;
    __resetMockScenariosForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.MOCK_SCENARIOS_FILE;
    __resetMockScenariosForTest();
  });

  const firstStep: ChatMessage[] = [
    { role: "user", content: "walk three steps" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "todo_write", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Todo list updated:" },
  ];

  it("carries on with the scenario at its next step after a continue note", async () => {
    const calls = await callsFor([...firstStep, { role: "user", content: RUN_CONTINUE_NUDGE }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].arguments).toContain('"two"');
  });

  it("reads any other message after the step as a prompt", async () => {
    expect(await callsFor([...firstStep, { role: "user", content: RUN_ANSWER_AGAIN_NUDGE }])).toHaveLength(0);
  });

  it("reads a compaction's nudge as a prompt: it is no retry's note", async () => {
    const calls = await callsFor([...firstStep, { role: "user", content: COMPACTION_CONTINUE_NUDGE }]);
    expect(calls.map((c) => c.arguments)).toEqual([expect.stringContaining('"after compaction"')]);
  });

  it("reads a message someone typed with the same words in it as a prompt", async () => {
    const typed = "walk three steps, then continue the task from where it left off";
    const calls = await callsFor([...firstStep, { role: "user", content: typed }]);
    // A new turn: the scenario starts again at its first step.
    expect(calls.map((c) => c.arguments)).toEqual([expect.stringContaining('"one"')]);
  });
});
