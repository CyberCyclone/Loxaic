import { checkConversationTitle, MAX_CONVERSATION_TITLE_CHARS } from "@loxaic/types";

/**
 * A conversation's title as the server checks it — `checkConversationTitle`
 * (`@loxaic/types`), the same function the route runs. Kept here under the
 * name the dialog and its tests use, so the mobile package never restates a
 * rule the server owns.
 */
export const MAX_TITLE_CHARS = MAX_CONVERSATION_TITLE_CHARS;

/**
 * The rename dialog's check, before asking: null while the field still holds
 * nothing worth complaining about (blank, or exactly the name it already has),
 * so a dialog that just opened does not start with an error. Anything the
 * server would refuse is said here instead, with its own words.
 */
export function renameProblem(draft: string, current: string): string | null {
  if (!draft.trim()) return null;
  if (draft.trim() === current.trim()) return null;
  const checked = checkConversationTitle(draft);
  return "error" in checked ? checked.error : null;
}

/** Whether Save may ask: the field holds a name, it is not the one it has,
 * and nothing is wrong with it. */
export function renameReady(draft: string, current: string): boolean {
  return !!draft.trim() && draft.trim() !== current.trim() && renameProblem(draft, current) === null;
}
