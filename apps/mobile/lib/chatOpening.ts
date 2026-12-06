/**
 * Which conversation a chat screen opens once a list arrives (the server's,
 * or the cache's), or null to leave things as they are.
 *
 * Nothing is opened over a conversation already on screen, nor over a new
 * chat the user asked for: "no active id" alone cannot tell "nothing chosen
 * yet" from "a fresh chat, on purpose", so the second is passed as `fresh`.
 * Otherwise the scope's wanted id if it is listed, else the newest.
 */
export function openingOnLoad(input: {
  activeId: string | null;
  fresh: boolean;
  listIds: readonly string[];
  wanted?: string | null;
}): string | null {
  const { activeId, fresh, listIds, wanted } = input;
  if (activeId || fresh || listIds.length === 0) return null;
  return wanted && listIds.includes(wanted) ? wanted : listIds[0];
}
