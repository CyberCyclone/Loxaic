/**
 * What a searchable picker shows: a few of what could be hundreds (a token's
 * repositories, a repository's branches), the best matches first, and a line
 * saying how many more there are rather than dropping them unseen.
 */

/** One row of a picker. */
export interface PickerItem {
  key: string;
  /** What is searched, and the row's first line. */
  title: string;
  detail?: string;
  testID: string;
  /** Listed first when nothing is typed, and first among equal matches. */
  pinned?: boolean;
}

/** Rows shown at once. Enough to pick from without scrolling on a phone. */
export const PICK_LIMIT = 6;

export interface PickList<T> {
  shown: T[];
  /** How many match the query (all of them when there is none). */
  matching: number;
  /** Said under the rows: how many are hidden, or that nothing matched. */
  note: string | null;
}

/**
 * The rows for a query. With no query: the pinned ones first, then the rest
 * in the order given (repositories come most recently pushed first). With
 * one: those containing it, case ignored, an exact name before one that
 * starts with it before one that merely contains it; pinned, then the order
 * given, break ties. A name's last `/` segment counts as a name of its own, so
 * "loxaic" finds "owner/loxaic" as exactly as "owner/loxaic" does.
 */
export function pickList<T>(
  items: T[],
  query: string,
  opts: { text: (item: T) => string; pinned?: (item: T) => boolean; limit?: number },
): PickList<T> {
  const limit = opts.limit ?? PICK_LIMIT;
  const q = query.trim().toLowerCase();
  const pinned = (item: T) => (opts.pinned?.(item) ? 0 : 1);
  const ranked = items
    .map((item, index) => ({ item, index, rank: q === '' ? 0 : rankOf(opts.text(item).toLowerCase(), q) }))
    .filter((r) => r.rank < 3)
    .sort((a, b) => a.rank - b.rank || pinned(a.item) - pinned(b.item) || a.index - b.index);
  const shown = ranked.slice(0, limit).map((r) => r.item);
  const matching = ranked.length;
  const note =
    matching === 0
      ? q === ''
        ? null
        : 'No matches.'
      : matching > shown.length
        ? `Showing ${String(shown.length)} of ${String(matching)}. Type to narrow.`
        : null;
  return { shown, matching, note };
}

/** 0 exact, 1 starts with, 2 contains, 3 no match. */
function rankOf(text: string, q: string): number {
  const leaf = text.slice(text.lastIndexOf('/') + 1);
  if (text === q || leaf === q) return 0;
  if (text.startsWith(q) || leaf.startsWith(q)) return 1;
  if (text.includes(q)) return 2;
  return 3;
}

/** A picker's rows for a query: `pickList` over its items, with the chosen
 * one pinned too, so an open list always shows what is chosen. */
export function pickerRows(items: PickerItem[], query: string, selectedKey: string | null): PickList<PickerItem> {
  return pickList(items, query, { text: (i) => i.title, pinned: (i) => i.pinned === true || i.key === selectedKey });
}
