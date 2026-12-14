import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeThenOpen, SHEET_EXIT_MS } from './sheetExit';

describe('closeThenOpen', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('closes the sheet at once and opens the other only once the sheet has gone', () => {
    const calls: string[] = [];
    const link = closeThenOpen(() => { calls.push('close'); }, (page: string) => { calls.push(`open ${page}`); });
    link('sandboxes');
    expect(calls).toEqual(['close']);
    vi.advanceTimersByTime(SHEET_EXIT_MS - 1);
    expect(calls).toEqual(['close']);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['close', 'open sandboxes']);
  });

  it('passes every argument through to the opener', () => {
    const open = vi.fn();
    closeThenOpen(vi.fn(), open, 10)('mcp', { id: 'a' });
    vi.advanceTimersByTime(10);
    expect(open).toHaveBeenCalledWith('mcp', { id: 'a' });
  });
});
