/**
 * The pinned chat list in a short window: the list scrolls under its search
 * field, never over it.
 *
 * The header, the search field and the list share one column. With more chats
 * than fit, the list used to squeeze the two rows above it to nothing and draw
 * its first rows over the search field. Web and Electron only: the list is
 * pinned beside the chat only on a wide layout, and only a desktop window can
 * be made this short.
 */
import { browser, expect } from '@wdio/globals';
import { provisionUser, uniqueCreds } from '../../helpers/auth.ts';
import { shot } from '../../helpers/screenshot.ts';
import { byTestId, waitForVisible } from '../../helpers/selectors.ts';
import { createChats, goToSurface, listConversations, openThreadList, signIn } from '../../helpers/app.ts';
import { getWindowSize, setWindowSize } from '../../helpers/window.ts';

async function rect(id: string): Promise<{ top: number; bottom: number; height: number }> {
  const { y } = await byTestId(id).getLocation();
  const { height } = await byTestId(id).getSize();
  return { top: y, bottom: y + height, height };
}

describe('the chat list in a short window', () => {
  const creds = uniqueCreds();
  let original = { width: 0, height: 0 };
  let top = '';

  before(async () => {
    original = await getWindowSize();
    await provisionUser(creds);
    await createChats(creds, Array.from({ length: 30 }, (_, i) => `Short window chat ${String(i)}`));
    // The list's own top row, in the server's order: chats created back to
    // back can share a timestamp, so the last one created need not be first.
    top = (await listConversations(creds))[0]?.id ?? '';
    await setWindowSize(1280, 800);
    await signIn(creds);
    await goToSurface('chat');
    await openThreadList('chat');
  });

  after(async () => {
    await setWindowSize(original.width, original.height);
  });

  it('keeps the header and search field whole, with the rows below them', async () => {
    const tallHeader = await rect('threadList.header');
    const tallSearch = await rect('threadList.search');

    await setWindowSize(1280, 330);
    await waitForVisible(`threadList.item.${top}`);

    // The list really is longer than its space here, or this proves nothing.
    const overflows = await browser.execute((sel: string) => {
      let el = document.querySelector(sel)?.parentElement ?? null;
      while (el) {
        const y = getComputedStyle(el).overflowY;
        if ((y === 'auto' || y === 'scroll') && el.scrollHeight > el.clientHeight) return true;
        el = el.parentElement;
      }
      return false;
    }, `[data-testid="threadList.item.${top}"]`);
    expect(overflows).toBe(true);

    const header = await rect('threadList.header');
    const search = await rect('threadList.search');
    const first = await rect(`threadList.item.${top}`);
    await shot('thread-list-short-window');

    expect(header.height).toBe(tallHeader.height);
    expect(search.height).toBe(tallSearch.height);
    expect(header.bottom).toBeLessThanOrEqual(search.top);
    expect(first.top).toBeGreaterThanOrEqual(search.bottom);
  });
});
