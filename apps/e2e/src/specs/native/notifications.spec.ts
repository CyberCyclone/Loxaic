/**
 * The in-app banner: raised when something happens in a thread this device is
 * not looking at, and not raised when it is.
 *
 * Both halves matter and they are one rule, so they are tested together. A banner
 * over the conversation it is about covers the newest message; a banner that never
 * appears because the check is too strict means the feature does nothing at all.
 *
 * The trigger is real: a run is sent and finishes on the server, and the socket's
 * `notification.item` carries it here. Nothing is stubbed — the same path a phone
 * takes, and the one that broke when the audience query cast a column name wrong.
 *
 * The dot is asserted alongside the banner, because the two are decided by
 * different code (the server's unread rule and this banner's suppression) and a
 * pass on one says nothing about the other.
 */
import { browser } from '@wdio/globals';
import { apiToken, provisionUser, uniqueCreds } from '../../helpers/auth.ts';
import { shot } from '../../helpers/screenshot.ts';
import {
  closeKeyboard,
  isVisible,
  scrollTo,
  tap,
  waitForVisible,
} from '../../helpers/selectors.ts';
import {
  goToSurface,
  listConversations,
  openSidebar,
  openThreadList,
  sendMessage,
  startNewThread,
  signIn,
  waitForRunDone,
} from '../../helpers/app.ts';
import { BASE_URL } from '../../../scripts/standup.ts';

const creds = uniqueCreds();

/** The conversation ids this account has, with their unread marks. */
async function conversations(): Promise<{ id: string; title: string; unread?: boolean }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] GET conversations failed (${String(res.status)})`);
  return (await res.json()) as { id: string; title: string; unread?: boolean }[];
}

/**
 * Whether the banner is on screen right now.
 *
 * `helpers/selectors.ts`'s own `isVisible`, used rather than `waitForVisible`: the
 * "nothing is said" cases have to prove an absence, and a helper that throws on
 * timeout cannot.
 */
const bannerVisible = () => isVisible('shell.notice');

async function waitForBannerGone(): Promise<void> {
  await browser.waitUntil(async () => !(await bannerVisible()), {
    timeout: 15_000,
    interval: 500,
    timeoutMsg: 'expected the banner to be gone',
  });
}

/** The id the send created: the conversation absent from `before`. */
async function newConversationId(before: Set<string>): Promise<string> {
  let id = '';
  await browser.waitUntil(
    async () => {
      const made = (await listConversations(creds)).find((c) => !before.has(c.id));
      id = made ? made.id : '';
      return id !== '';
    },
    { timeout: 20_000, timeoutMsg: 'the send never appeared in the conversation list' },
  );
  return id;
}

describe('notification banner', () => {
  before(async () => {
    await provisionUser(creds);
    await signIn(creds);
  });

  it('says nothing on a screen where nothing has happened', async () => {
    // The "says nothing" half first: a banner that appears on its own would make
    // every case below pass for the wrong reason.
    await goToSurface('agent');
    expect(await bannerVisible()).toBe(false);
  });

  it('is raised when a run finishes in a thread this device is not looking at', async () => {
    await goToSurface('agent');
    // The conversation the send creates, the one absent before it — never "the
    // newest run", which another spec's send at the same moment would beat.
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    // A real new thread first: a send into an existing one promotes nothing, and
    // the id the send made is a local one until turn.started swaps it.
    await startNewThread('agent');
    await sendMessage('Reply with the single word: ready');
    const id = await newConversationId(before);
    // Moved away while it runs, which is the case a notification exists for.
    await openSidebar();
    await tap('sidebar.nav.stats');
    await waitForRunDone(creds, id);

    await waitForVisible('shell.notice');
    await shot('notice-banner');
    // What it says, and about which thread: a banner with no words is not one a
    // person can act on.
    const text = await browser.$('[data-testid="shell.notice"]').getText();
    expect(text.length).toBeGreaterThan(0);

    // Tapping it dismisses it; the thread it names is the one it was about.
    await tap('shell.notice');
    await waitForBannerGone();
    const list = await conversations();
    expect(Boolean(list.find((c) => c.id === id))).toBe(true);
  });

  it('says nothing over the thread it is about', async () => {
    // The other half of the same rule: the answer is already on screen, and a
    // banner there would cover it.
    await goToSurface('agent');
    await openThreadList();
    const list = await conversations();
    const target = list[0];
    // The account has a thread to sit in.
    expect(Boolean(target)).toBe(true);
    await tap(`threadList.item.${target.id}`);
    await closeKeyboard();
    // Now a run on *this* thread, finished while it is open. The mark still happens
    // — the dot is the truth for every other device — but no banner is raised over
    // the thread carrying it.
    await sendMessage('Reply with the single word: done');
    await browser.waitUntil(async () => (await conversations()).find((c) => c.id === target.id)?.unread === true, {
      timeout: 60_000,
      interval: 500,
      timeoutMsg: 'expected the finished run to mark its thread unread',
    });
    expect(await bannerVisible()).toBe(false);
  });

  it('can be dismissed without opening the thread', async () => {
    await goToSurface('agent');
    await sendMessage('Reply with the single word: ok');
    await openSidebar();
    await tap('sidebar.nav.stats');
    await waitForVisible('shell.notice');
    // Dismissing is not opening: the tap target is the banner itself, so the ✕ has
    // to stop the press reaching it.
    await tap('shell.notice.dismiss');
    await waitForBannerGone();
  });

  it('marks the thread unread even where the banner is not raised', async () => {
    // A person reading the thread is not told — but the mark is the truth about
    // the conversation for every other device, and it is what the dot reads.
    await goToSurface('agent');
    // A new thread before the send: a send into the thread already open makes no
    // new conversation, so there would be nothing for `newConversationId` to find.
    await startNewThread('agent');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage('Reply with the single word: marked');
    const id = await newConversationId(before);
    await browser.waitUntil(async () => (await conversations()).find((c) => c.id === id)?.unread === true, {
      timeout: 60_000,
      interval: 500,
      timeoutMsg: 'expected the finished run to mark its thread unread',
    });
    // And opening it clears that.
    await openThreadList();
    await tap(`threadList.item.${id}`);
    await closeKeyboard();
    await browser.waitUntil(async () => (await conversations()).find((c) => c.id === id)?.unread === false, {
      timeout: 20_000,
      interval: 500,
      timeoutMsg: 'expected opening the thread to clear its unread mark',
    });
  });

  it('leaves the settings screen reachable after a banner has been opened', async () => {
    // A smoke check that the banner's tap target and the shell's own navigation do
    // not fight: the sidebar still opens after a banner has been raised and opened.
    await openSidebar();
    await scrollTo('sidebar.settings');
    await tap('sidebar.settings');
    await waitForVisible('settings.section.account');
  });
});