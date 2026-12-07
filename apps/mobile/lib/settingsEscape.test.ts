import { describe, expect, it } from 'vitest';
import { overlayAbovePanel } from './settingsEscape';

// A stand-in for DOM nodes: each knows its place in document order.
function node(order: number) {
  const n = {
    order,
    compareDocumentPosition(other: { order: number }) {
      if (other.order > n.order) return 4; // FOLLOWING
      if (other.order < n.order) return 2; // PRECEDING
      return 0;
    },
  };
  return n;
}

describe('whose Escape it is', () => {
  const panel = node(5);

  it('belongs to the panel with no overlay up', () => {
    expect(overlayAbovePanel(panel, [])).toBe(false);
  });

  it('belongs to the panel over a dialog left underneath it', () => {
    // The routine form, opened before Settings.
    expect(overlayAbovePanel(panel, [node(2)])).toBe(false);
  });

  it('belongs to a dialog, menu or popover a page opened above the panel', () => {
    expect(overlayAbovePanel(panel, [node(2), node(9)])).toBe(true);
  });

  it('belongs to nobody but the dialog when the panel is not found', () => {
    expect(overlayAbovePanel(null, [node(9)])).toBe(false);
  });
});
