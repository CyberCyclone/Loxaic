import { INVISIBLE_CHARS } from "./text";

/**
 * A conversation's title: the same check on the server and on every client, so
 * a rename dialog can say what is wrong before asking, and cannot believe it
 * stored something the server would refuse.
 *
 * The cap matches the auto-title a run derives from a first message
 * (`conversationTitle` in `apps/server/src/streams/runs/chatRun.ts`): 80
 * characters, so a title a person types cannot be longer than one the server
 * picks, and cannot turn a sidebar row into a paragraph.
 */
export const MAX_CONVERSATION_TITLE_CHARS = 80;

/**
 * A conversation title as it is stored (trimmed), or what is wrong with it.
 *
 * Control characters are refused rather than stripped, so what is stored is
 * exactly what the person sees they typed. An empty title is refused, not
 * fallen back to anything: unlike `POST /v1/conversations`, where an empty
 * title means "name it after its first message", a rename that arrives empty
 * says nothing anyone wanted stored, and keeping the old title while answering
 * 200 is the failure this refuses to be.
 */
export function checkConversationTitle(value: unknown): { title: string } | { error: string } {
  if (typeof value !== "string") return { error: "Type a name for this conversation." };
  const title = value.trim();
  if (!title) return { error: "Type a name for this conversation." };
  if (title.length > MAX_CONVERSATION_TITLE_CHARS) {
    return { error: `Keep it to ${String(MAX_CONVERSATION_TITLE_CHARS)} characters.` };
  }
  if (INVISIBLE_CHARS.test(title)) return { error: "That name has characters that can't be shown." };
  return { title };
}
