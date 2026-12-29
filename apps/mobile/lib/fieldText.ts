/**
 * The text a field shows while the app's copy of it catches up.
 *
 * Every field is controlled: it reports an edit, the screen stores it, and it
 * comes back as `value`. Inside a gluestack overlay (every Modal and
 * Actionsheet) it comes back one commit late, because the overlay's contents
 * are handed to its portal from an effect. For that commit the field is told
 * its previous text, and both platforms write it in: the cursor moves, so what
 * is typed next lands in the wrong place, and quick letters are lost.
 *
 * So a field shows what was typed in it, and tells apart two kinds of new
 * `value`: one of its own edits coming back, which changes nothing, and text
 * the app put there (cleared after a send, a form opened on another row),
 * which it takes.
 */
export interface FieldText {
  /** What the field shows. */
  shown: string;
  /** The app's `value`, as last seen. */
  value: string;
  /** Edits reported to the app that have not come back yet, oldest first. */
  pending: readonly string[];
}

/** How long an edit may take to come back before the app's value wins. */
export const SETTLE_MS = 250;

export function fieldText(value: string): FieldText {
  return { shown: value, value, pending: [] };
}

/** The person edited the field. */
export function edited(state: FieldText, text: string): FieldText {
  return { ...state, shown: text, pending: [...state.pending, text] };
}

/** The app's `value` on this render. */
export function received(state: FieldText, value: string): FieldText {
  if (value === state.value) return state;
  const at = state.pending.indexOf(value);
  if (at < 0) return fieldText(value);
  // Edits before it were stored together with it and will not come back.
  return { ...state, value, pending: state.pending.slice(at + 1) };
}

/** Nothing has come back for a while: the app's value is the answer, so an
 * edit it refused is undone. */
export function settled(state: FieldText): FieldText {
  return state.pending.length === 0 ? state : fieldText(state.value);
}
