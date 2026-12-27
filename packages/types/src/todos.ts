import type { Todo } from "./stream-protocol";

/** The reminder servers sent before `todoStaleReminder`, fixed text and with
 * no `todo_reminder` on the result. Kept so stored results still read clean. */
export const TODO_STALE_REMINDER =
  "\n\n<todo-reminder>Your todo list has not changed in a while and still has unfinished items. If you have " +
  "started or finished any of them since, update it with todo_write before you carry on.</todo-reminder>";

const REMINDER_START = "\n\n<todo-reminder>";
const REMINDER_END = "</todo-reminder>";
/** The most of a list a reminder repeats. */
const REMINDER_MAX_ITEMS = 30;
const REMINDER_MAX_ITEM_CHARS = 120;

/**
 * Appended by the server to a tool result when the run's todo list has gone
 * stale: unfinished items, and ten tool iterations without a `todo_write`
 * (apps/server/src/streams/runs/todo-staleness.ts). It repeats the list, and
 * asks which items are done: told only that "the list has not changed in a
 * while", a model ignored fifteen reminders in a row with eight of its nine
 * items done and the first still marked in progress.
 *
 * On a tool result rather than a new message, so the prompt that carries it is
 * the one stored and replayed — the prefix the backend caches never changes
 * under it. The person never asked for it and it says nothing about the tool,
 * so clients leave it out of the card: the result's `todo_reminder` says how
 * much of its end it is. `required` when the next request may call nothing but
 * `todo_write`.
 */
export function todoStaleReminder(todos: readonly Todo[], steps: number, required: boolean): string {
  const line = (t: Todo, i: number) => {
    const text = t.text.replace(/\s+/g, " ").trim();
    return `${String(i + 1)}. [${t.status}] ${text.length > REMINDER_MAX_ITEM_CHARS ? `${text.slice(0, REMINDER_MAX_ITEM_CHARS)}…` : text}`;
  };
  const more = todos.length - REMINDER_MAX_ITEMS;
  return [
    `${REMINDER_START}You have not updated your todo list for ${String(steps)} steps. This is what the person watching sees:`,
    ...todos.slice(0, REMINDER_MAX_ITEMS).map(line),
    ...(more > 0 ? [`… and ${String(more)} more`] : []),
    "Which of these have you finished, and which one are you on now? " +
      (required
        ? "Your next call must be todo_write: "
        : "If the list is out of date, call todo_write now, before anything else: ") +
      `send the full list with every finished item completed and only the current one in_progress. Then carry on.${REMINDER_END}`,
  ].join("\n");
}

/** Whether a tool result, as the model is given it, ends in a reminder. */
export function endsWithTodoReminder(output: string): boolean {
  return output.endsWith(REMINDER_END) && output.includes(REMINDER_START);
}

/**
 * A tool result as the person should see it: without the reminder at its end.
 * `reminderChars` is the result's `todo_reminder`. Never found by its tags: a
 * page or a command that printed them could then hide text from the person.
 */
export function stripTodoReminder(output: string, reminderChars?: number): string {
  if (reminderChars !== undefined && reminderChars > 0) return output.slice(0, -reminderChars);
  return output.endsWith(TODO_STALE_REMINDER) ? output.slice(0, -TODO_STALE_REMINDER.length) : output;
}

/**
 * The list a `todo_write` call's arguments describe, or null when they do not
 * describe one (no `todos` array — the call the tool refuses). The executor
 * accepts a call with exactly this function, and the client reads a stored
 * call with it, so the list on screen is always the one the agent was told it
 * wrote: an entry without an id is numbered by position, a number or boolean
 * as its text is written out, and a status that is not one of the three reads
 * as pending.
 */
export function parseTodoList(args: unknown): Todo[] | null {
  const raw = args && typeof args === "object" ? (args as { todos?: unknown }).todos : undefined;
  if (!Array.isArray(raw)) return null;
  return raw.map((t: unknown, i) => {
    const item = (t ?? {}) as Record<string, unknown>;
    const status = item.status;
    return {
      id: typeof item.id === "string" ? item.id : String(i + 1),
      text:
        typeof item.text === "string" ? item.text
        : typeof item.text === "number" || typeof item.text === "boolean" ? String(item.text)
        : "",
      status: status === "completed" || status === "in_progress" ? status : "pending",
    };
  });
}

/** Whether a list still has work in it. */
export function hasUnfinishedTodos(todos: readonly Todo[]): boolean {
  return todos.some((t) => t.status !== "completed");
}
