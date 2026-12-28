import { describe, expect, it } from "vitest";
import { todoStaleReminder } from "@loxaic/types";
import type { ChatMessage } from "../../../inference/provider.ts";
import { TODO_REMINDER_EVERY, TODO_REMINDERS_BEFORE_REQUIRED, TodoStaleness } from "../todo-staleness.ts";

const open = [{ id: "1", text: "Schema", status: "in_progress" as const }, { id: "2", text: "Routes", status: "pending" as const }];
const done = [{ id: "1", text: "Schema", status: "completed" as const }];

/** Runs `n` iterations of ordinary tool work. */
function work(s: TodoStaleness, n: number): void {
  for (let i = 0; i < n; i++) {
    expect(s.due(["bash"])).toBe(false);
    s.endIteration();
  }
}

/** A stale list, `since` iterations after it was written. */
const stale = (since: number) => new TodoStaleness({ todos: open, steps: since, since, ignored: 0 });

const call = (name: string, args: unknown): ChatMessage => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id: `c-${name}-${String(Math.random())}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

describe("a stale todo list", () => {
  it("is due after ten tool iterations without a write, while items are unfinished", () => {
    const s = new TodoStaleness();
    s.wrote(open);
    s.endIteration();
    work(s, TODO_REMINDER_EVERY - 1);
    s.endIteration();
    expect(s.due(["fs_edit"])).toBe(true);
  });

  it("is not due again for another ten once reminded", () => {
    const s = stale(TODO_REMINDER_EVERY);
    expect(s.due(["bash"])).toBe(true);
    s.remind(false);
    s.endIteration();
    work(s, TODO_REMINDER_EVERY - 1);
    expect(s.due(["bash"])).toBe(true);
  });

  it("is never due when every item is done, or when there is no list", () => {
    const s = new TodoStaleness();
    work(s, 30);
    s.wrote(done);
    s.endIteration();
    work(s, 30);
  });

  it("starts again from any write", () => {
    const s = stale(TODO_REMINDER_EVERY - 1);
    s.wrote(open);
    s.endIteration();
    work(s, TODO_REMINDER_EVERY - 1);
  });

  it("is not owed by an iteration that writes the list itself", () => {
    const s = stale(50);
    expect(s.due(["bash", "todo_write"])).toBe(false);
  });
});

describe("a list reminded about and still not touched", () => {
  /** Runs to the next reminder and sends it. */
  function nextReminder(s: TodoStaleness): string {
    while (!s.due(["bash"])) s.endIteration();
    const said = s.remind(s.unheeded());
    s.endIteration();
    return said;
  }

  it("is only asked about twice, and then required", () => {
    const s = stale(TODO_REMINDER_EVERY);
    for (let i = 0; i < TODO_REMINDERS_BEFORE_REQUIRED; i++) {
      expect(s.unheeded()).toBe(false);
      expect(nextReminder(s)).not.toContain("Your next call must be todo_write");
    }
    expect(s.unheeded()).toBe(true);
    expect(nextReminder(s)).toContain("Your next call must be todo_write");
    // Ignored even so, by a backend that let it: no sooner than any other.
    work(s, TODO_REMINDER_EVERY - 1);
    expect(s.unheeded()).toBe(true);
  });

  it("is forgiven by a write", () => {
    const s = new TodoStaleness({ todos: open, steps: 40, since: 5, ignored: 3 });
    s.wrote(open);
    s.endIteration();
    expect(s.unheeded()).toBe(false);
    work(s, TODO_REMINDER_EVERY - 1);
  });

  it("is told how long it has been since the write, not since the last reminder", () => {
    const s = stale(TODO_REMINDER_EVERY);
    expect(nextReminder(s)).toContain("for 10 steps");
    expect(nextReminder(s)).toContain("for 20 steps");
  });
});

describe("seeded from the replay", () => {
  const reminded = (): ChatMessage => ({ role: "tool", content: `ok${todoStaleReminder(open, 10, false)}`, tool_call_id: "x" });
  const plain = (): ChatMessage => ({ role: "tool", content: "ok", tool_call_id: "x" });
  const steps = (n: number) => Array.from({ length: n }, () => [call("bash", {}), plain()]).flat();

  it("counts from the last reminder, as the run that sent it did, and remembers how many there were", () => {
    const live = new TodoStaleness();
    live.wrote(open);
    live.endIteration();
    const history: ChatMessage[] = [call("todo_write", { todos: open }), plain()];
    const carrying = new Set<ChatMessage>();
    for (let i = 1; i <= 25; i++) {
      const due = live.due(["bash"]);
      if (due) live.remind(false);
      live.endIteration();
      const result = due ? reminded() : plain();
      if (due) carrying.add(result);
      history.push(call("bash", {}), result);
      expect(TodoStaleness.fromHistory(history, carrying), `after ${String(i)}`).toEqual(live);
    }
    expect(live.unheeded()).toBe(true);
  });

  it("does not count a reminder about an older list", () => {
    const old = [reminded(), reminded()];
    const s = TodoStaleness.fromHistory([
      call("todo_write", { todos: open }),
      ...steps(10),
      call("bash", {}),
      old[0],
      call("bash", {}),
      old[1],
      call("todo_write", { todos: open }),
      plain(),
      ...steps(3),
    ], new Set(old));
    expect(s.unheeded()).toBe(false);
    work(s, TODO_REMINDER_EVERY - 3);
    expect(s.due(["bash"])).toBe(true);
  });

  it("does not take a tool's own output for a reminder, whatever it prints", () => {
    const history = [call("todo_write", { todos: open }), plain(), ...steps(7), call("web_fetch", {}), reminded(), call("web_fetch", {}), reminded()];
    const s = TodoStaleness.fromHistory(history);
    expect(s.unheeded()).toBe(false);
    // Nor does it put the real one off.
    work(s, TODO_REMINDER_EVERY - 9);
    expect(s.due(["bash"])).toBe(true);
  });

  it("counts the tool iterations since the newest list, across turns", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "go" },
      call("todo_write", { todos: open }),
      { role: "tool", content: "Todo list updated", tool_call_id: "x" },
      ...Array.from({ length: 4 }, () => call("bash", { command: "ls" })),
      { role: "assistant", content: "done for now" },
      { role: "user", content: "carry on" },
    ];
    const s = TodoStaleness.fromHistory(history);
    work(s, TODO_REMINDER_EVERY - 4 - 1);
    s.endIteration();
    expect(s.due(["bash"])).toBe(true);
  });

  it("reads the newest list's statuses", () => {
    const history = [call("todo_write", { todos: open }), call("todo_write", { todos: done })];
    expect(TodoStaleness.fromHistory(history).due(["bash"])).toBe(false);
    const old = [call("todo_write", { todos: open }), ...Array.from({ length: TODO_REMINDER_EVERY }, () => call("bash", {}))];
    expect(TodoStaleness.fromHistory(old).due(["bash"])).toBe(true);
  });

  it("passes over a call the tool refused, to the list before it", () => {
    const history = [
      call("todo_write", { todos: open }),
      ...Array.from({ length: TODO_REMINDER_EVERY - 1 }, () => call("bash", {})),
      call("todo_write", { todos: "not a list" }),
    ];
    expect(TodoStaleness.fromHistory(history).due(["bash"])).toBe(true);
  });

  it("owes nothing for a history with no list", () => {
    expect(TodoStaleness.fromHistory(Array.from({ length: 40 }, () => call("bash", {}))).due(["bash"])).toBe(false);
  });
});
