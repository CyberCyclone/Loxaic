import { hasUnfinishedTodos, parseTodoList, todoStaleReminder, type Todo } from "@loxaic/types";
import type { ChatMessage } from "../../inference/provider.ts";

/** Tool iterations without a `todo_write` before a list with unfinished items
 * is called stale, and again between reminders. */
export const TODO_REMINDER_EVERY = 10;

/** Reminders a model may ignore before the next one also makes the request
 * after it call `todo_write`. */
export const TODO_REMINDERS_BEFORE_REQUIRED = 2;

interface Seed {
  todos: readonly Todo[];
  /** Tool iterations since the list was written. */
  steps: number;
  /** The same, since it was written or last reminded about. */
  since: number;
  /** Reminders since it was written. */
  ignored: number;
}

/**
 * Whether the run's todo list has gone stale, and so whether this iteration's
 * first tool result should carry a reminder (`todoStaleReminder`), and whether
 * the request after it should be made to answer one.
 *
 * Stale means: the newest list still has unfinished items, and the agent has
 * run `TODO_REMINDER_EVERY` tool iterations since it last wrote one or was last
 * reminded. Nothing is said about a run that never wrote a list — nobody is
 * reading one — or about a list whose every item is done.
 *
 * Pure, and seeded from the history the run replays, so a list written in an
 * earlier turn still counts, and so do the reminders it was given: a turn is
 * often where the list was made and the next one where the work happens. The
 * seed only reaches back as far as the replay does (to the newest compaction),
 * and the engine seeds it again after a compaction inside the run; a list older
 * than that is in the summary, not in front of the model, and is not reminded
 * about.
 */
export class TodoStaleness {
  private todos: readonly Todo[];
  private steps: number;
  private since: number;
  private ignored: number;
  private wroteThisIteration = false;

  constructor(seed: Seed = { todos: [], steps: 0, since: 0, ignored: 0 }) {
    this.todos = seed.todos;
    this.steps = seed.steps;
    this.since = seed.since;
    this.ignored = seed.ignored;
  }

  /** The newest list in `messages`, how many tool iterations have run since it
   * was written, counted in assistant messages that called tools, and the
   * reminders among their results: `reminded`, never the text of one, which a
   * page or a command could print. */
  static fromHistory(messages: readonly ChatMessage[], reminded: ReadonlySet<ChatMessage> = new Set()): TodoStaleness {
    let steps = 0;
    let since = 0;
    let ignored = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "tool") {
        // Its own iteration still counts, as it does live: the one before it
        // is where the count since a reminder ends.
        if (reminded.has(m)) {
          if (ignored === 0) since = steps + 1;
          ignored++;
        }
        continue;
      }
      if (m.role !== "assistant" || !m.tool_calls?.length) continue;
      const writes = m.tool_calls.filter((c) => c.function.name === "todo_write");
      const last = writes.at(-1);
      if (last) {
        const todos = parseTodoList(safeParse(last.function.arguments));
        // A call the tool refused is not a list; keep looking further back.
        if (todos) return new TodoStaleness({ todos, steps, since: ignored > 0 ? since : steps, ignored });
      }
      steps++;
    }
    return new TodoStaleness();
  }

  /** Whether this iteration should remind — asked before its calls run. An
   * iteration that writes the list itself needs no reminder. */
  due(callNames: readonly string[]): boolean {
    return hasUnfinishedTodos(this.todos) && this.since >= TODO_REMINDER_EVERY && !callNames.includes("todo_write");
  }

  /** Whether the model has ignored enough reminders for the next one to be
   * more than a request. */
  unheeded(): boolean {
    return this.ignored >= TODO_REMINDERS_BEFORE_REQUIRED;
  }

  /** The reminder to send now. The count starts again, so it repeats at most
   * every `TODO_REMINDER_EVERY` iterations rather than on every one. */
  remind(required: boolean): string {
    this.since = 0;
    this.ignored++;
    return todoStaleReminder(this.todos, this.steps, required);
  }

  /** A `todo_write` the tool accepted. */
  wrote(todos: readonly Todo[]): void {
    this.todos = todos;
    this.steps = 0;
    this.since = 0;
    this.ignored = 0;
    this.wroteThisIteration = true;
  }

  /** An iteration's tools have all run. */
  endIteration(): void {
    if (!this.wroteThisIteration) {
      this.steps++;
      this.since++;
    }
    this.wroteThisIteration = false;
  }
}

/** The newest todo list in `messages`, or null for none. */
export function newestTodos(messages: readonly ChatMessage[]): Todo[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const last = m.tool_calls?.filter((c) => c.function.name === "todo_write").at(-1);
    // A call the tool refused is not a list; keep looking further back.
    const todos = last ? parseTodoList(safeParse(last.function.arguments)) : null;
    if (todos) return todos;
  }
  return null;
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
