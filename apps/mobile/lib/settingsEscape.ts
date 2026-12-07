/**
 * Whose Escape it is, on the web, while the settings panel is open.
 *
 * The panel can open over a dialog that was already up (the routine form,
 * whose model picker opens Settings), and its pages open dialogs, menus and
 * popovers of their own. Only an overlay stacked above the panel takes the
 * Escape; one left underneath must not, since nobody can see it close.
 */

/** Overlays that close on Escape themselves. */
export const ESCAPE_OWNERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

// Node.DOCUMENT_POSITION_FOLLOWING, spelled out: native has no `Node`.
const FOLLOWING = 4;

/**
 * True when one of `overlays` sits after the panel in document order: mounted
 * after it opened (portals append in mount order) or inside it. Either way it
 * is drawn above the panel and the Escape is its own.
 */
export function overlayAbovePanel<T extends { compareDocumentPosition(other: T): number }>(
  panel: T | null,
  overlays: Iterable<T>,
): boolean {
  if (!panel) return false;
  for (const o of overlays) {
    if (o !== panel && (panel.compareDocumentPosition(o) & FOLLOWING) !== 0) return true;
  }
  return false;
}

/**
 * True when Escape was pressed in a text field that holds something typed
 * (the GitHub token, a command pattern, the server address): going back would
 * throw it away, so the panel leaves that Escape alone.
 */
export function escapeInDraft(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const { tagName, value } = target as { tagName?: unknown; value?: unknown };
  return (tagName === 'INPUT' || tagName === 'TEXTAREA') && typeof value === 'string' && value !== '';
}
