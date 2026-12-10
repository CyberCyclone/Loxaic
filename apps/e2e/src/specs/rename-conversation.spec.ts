/**
 * Renaming a conversation: the name sticks, and every device sees it.
 *
 * It used to be a client-side edit to one React array: the row carried the new
 * name until its list was next fetched — then came back named after its first
 * message — and no other device ever heard there had been a rename at all. So
 * the assertions here are the two that were false: that the *server* holds the
 * name (and still holds it after signing out and back in), and that a device
 * which merely has the row in its sidebar follows a rename made elsewhere
 * without a reload.
 *
 * Two ways in, both covered: long-pressing a row in the thread list, and the
 * open thread's ⋮ menu. iOS is driven by the menu route only — XCUITest's
 * synthesized hold does not reach React Native's long-press recogniser here
 * (sharing.spec.ts documents the same skip), so the row sheet's Rename item is
 * exercised on web, Electron and Android.
 */
import { browser } from '@wdio/globals';
import { BASE_URL } from '../../scripts/standup.ts';
import { apiToken, provisionUser, uniqueCreds, type Credentials } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  closeKeyboard,
  fieldValue,
  longPress,
  platform,
  tap,
  tapMenuItem,
  testIdSelector,
  typeInto,
  expectNeverPresent,
  waitForAbsent,
  waitForFreshText,
  waitForGone,
  waitForVisible,
} from '../helpers/selectors.ts';
import {
  goToSurface,
  listConversations,
  openThreadList,
  selectThread,
  sendAndAwaitReply,
  signIn,
  signOut,
  mockEcho,
  startNewThread,
  tapOverlayBackdrop,
  waitForComposerReady,
} from '../helpers/app.ts';
import { cutServer, restoreServer } from '../helpers/outage.ts';

const CHAT_PROMPT = 'a thread worth naming';
/** Short enough to survive the header's truncation on every lane, and long
 * enough that no message could be mistaken for it. */
const NAME = 'Quarterly billing postmortem';
const SECOND_NAME = 'Billing postmortem, final';

/** `PATCH /v1/conversations/:id {title}` as another device would send it. */
async function renameViaApi(
  creds: Pick<Credentials, 'email' | 'password'>,
  id: string,
  title: string,
): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error(`[e2e] rename failed (${String(res.status)}): ${await res.text()}`);
}

/** The name the server holds for a conversation. */
async function storedTitle(
  creds: Pick<Credentials, 'email' | 'password'>,
  id: string,
): Promise<string | undefined> {
  return (await listConversations(creds)).find((c) => c.id === id)?.title;
}

/** Whether Save can be pressed, as the app's own disabled state says. Web and
 * Electron only: react-native-web renders a disabled Pressable as
 * `aria-disabled` (the same check plan-questions.spec.ts uses). */
async function saveDisabled(): Promise<boolean> {
  return browser.execute(
    (selector: string) => document.querySelector(selector)?.getAttribute('aria-disabled') === 'true',
    testIdSelector('rename.save'),
  );
}

/**
 * Types a new name over the one the field opened holding, and saves.
 *
 * `typeInto` replaces the value outright on web/Electron (React's own setter)
 * and sets it on native, so the seeded title never has to be cleared by hand;
 * the read-back it performs is the first assertion that the field took the
 * name. Return in the field would save too; the button is the route every
 * platform has.
 */
async function renameThroughDialog(name: string): Promise<void> {
  await typeInto('rename.input', name);
  await closeKeyboard();
  await tap('rename.save');
  await waitForAbsent('rename.modal', 30_000);
}

/** Renames through the open thread's ⋮ menu, on every platform. */
async function renameFromMenu(area: 'chat' | 'agent', name: string): Promise<void> {
  await tap(`${area}.header.menu`);
  await waitForVisible(`${area}.header.rename`);
  await tapMenuItem(`${area}.header.rename`, 'Rename');
  await waitForVisible('rename.modal');
  await renameThroughDialog(name);
}

/** Opens the rename dialog for a row through the row sheet (non-iOS). */
async function openRenameForRow(convId: string): Promise<void> {
  await openThreadList('chat');
  await longPress(`threadList.item.${convId}`);
  await waitForVisible('threadList.actions');
  await waitForVisible('threadList.rename');
  await shot('rename-thread-actions-sheet');
  await tap('threadList.rename');
  await waitForGone('threadList.actions');
  await waitForVisible('rename.modal');
}

describe('renaming a conversation', () => {
  const creds = uniqueCreds();
  let convId = '';

  before(async () => {
    await provisionUser(creds);
    await signIn(creds);
    await goToSurface('chat');
    await startNewThread('chat');
    await sendAndAwaitReply(CHAT_PROMPT, mockEcho(CHAT_PROMPT));
    const convs = await listConversations(creds);
    convId = convs[0]?.id ?? '';
    expect(convId).not.toBe('');
    // Titled from the message, which is what the rename has to beat.
    expect(await storedTitle(creds, convId)).toBe(CHAT_PROMPT);
  });

  after(async () => {
    await restoreServer();
  });

  it('stores the name on the server, in the row and in the header', async function () {
    this.timeout(180_000);
    if (platform() === 'ios') {
      // The row sheet is unreachable to XCUITest's synthesized hold; the menu
      // route below covers the same dialog on iOS.
      await renameFromMenu('chat', NAME);
    } else {
      await openRenameForRow(convId);
      // The field opens holding the name it was given, not blank.
      expect(await fieldValue('rename.input')).toBe(CHAT_PROMPT);
      await renameThroughDialog(NAME);
    }
    // Both places the name shows, read from their own anchors — and the
    // server's own answer, which is the half that used to be missing.
    await waitForFreshText(`threadList.item.${convId}.title`, NAME);
    await waitForFreshText('shell.header.title', NAME);
    expect(await storedTitle(creds, convId)).toBe(NAME);
    await shot('rename-row-and-header');
  });

  it('keeps the chosen name through another turn', async () => {
    // The auto-titler names a thread from its first message; a thread the
    // person has named must not be re-named by the next thing they type.
    const followUp = 'and what about the refund line';
    await sendAndAwaitReply(followUp, mockEcho(followUp));
    expect(await storedTitle(creds, convId)).toBe(NAME);
    await waitForFreshText(`threadList.item.${convId}.title`, NAME);
  });

  it('follows a rename made on another device, with no reload', async function () {
    this.timeout(60_000);
    await renameViaApi(creds, convId, SECOND_NAME);
    // The row, seen from the sidebar — the case the old per-thread event
    // channel could not reach, because a socket looking at its list never
    // subscribes to the rows in it.
    await openThreadList('chat');
    await waitForFreshText(`threadList.item.${convId}.title`, SECOND_NAME);
    await shot('rename-followed-other-device');
  });

  it('is still the chosen name after signing out and back in', async () => {
    await signOut();
    await signIn(creds);
    await openThreadList('chat');
    await waitForFreshText(`threadList.item.${convId}.title`, SECOND_NAME);
    expect(await storedTitle(creds, convId)).toBe(SECOND_NAME);
  });

  it('tells another open page of the same conversation', async function () {
    if (platform() !== 'web') this.skip();
    // A second tab of the same account: the first renames, the second — whose
    // only claim on the thread is the sidebar watch — follows. A fresh page
    // load would prove nothing about the live path, so this asserts the
    // second page was showing the *previous* name first, then the new one,
    // with no reload between.
    const first = await browser.getWindowHandle();
    await browser.newWindow(`${BASE_URL}/chat`);
    await waitForVisible('shell.header.title', 60_000).catch(async () => {
      await goToSurface('chat');
    });
    const second = await browser.getWindowHandle();
    await selectThread(convId, 'chat');
    await waitForFreshText(`threadList.item.${convId}.title`, SECOND_NAME);

    // Renamed from the first page…
    await browser.switchToWindow(first);
    await waitForComposerReady();
    const fromFirst = 'Renamed in the first page';
    await renameViaApi(creds, convId, fromFirst);

    // …the second page's sidebar follows without a reload.
    await browser.switchToWindow(second);
    await waitForFreshText(`threadList.item.${convId}.title`, fromFirst);
    await shot('rename-other-page');
    await browser.closeWindow();
    await browser.switchToWindow(first);
    await waitForComposerReady();
  });

  it('renames the open chat from its ⋮ menu', async function () {
    // On iOS this is the only route taken (the first case uses it here for the
    // same reason); elsewhere it proves the menu offers it at all, which the
    // row sheet does not.
    await selectThread(convId, 'chat');
    const viaMenu = 'Named from the menu';
    await renameFromMenu('chat', viaMenu);
    await waitForFreshText('shell.header.title', viaMenu);
    await waitForFreshText(`threadList.item.${convId}.title`, viaMenu);
    expect(await storedTitle(creds, convId)).toBe(viaMenu);
  });

  it('refuses a name the server would refuse, before asking', async function () {
    // The dialog checks before asking on every platform; reading the Save
    // button's disabled state is a react-native-web `aria-disabled` read, so
    // the button assertions run on web and Electron only.
    await tap('chat.header.menu');
    await tapMenuItem('chat.header.rename', 'Rename');
    await waitForVisible('rename.modal');
    // Blank: nothing to save, and nothing claimed as a name.
    await typeInto('rename.input', ' ');
    if (platform() === 'web' || platform() === 'electron') {
      if (!(await saveDisabled())) throw new Error('Save was offered for a blank name');
    }
    // Too long: said under the field, and Save stays down.
    await typeInto('rename.input', 'x'.repeat(200));
    await waitForVisible('rename.error');
    await waitForFreshText('rename.error', 'characters');
    if (platform() === 'web' || platform() === 'electron') {
      if (!(await saveDisabled())) throw new Error('Save was offered for an over-long name');
    }
    // Cancelled: the row still says what it said.
    await tap('rename.cancel');
    await waitForAbsent('rename.modal');
    expect(await storedTitle(creds, convId)).toBe('Named from the menu');
  });

  it('says why it cannot save while the server is away, and changes nothing', async function () {
    if (platform() !== 'web' && platform() !== 'electron') this.skip();
    await tap('chat.header.menu');
    await tapMenuItem('chat.header.rename', 'Rename');
    await waitForVisible('rename.modal');
    await typeInto('rename.input', 'Named while offline');
    await closeKeyboard();
    await cutServer();
    await waitForVisible('rename.disconnected', 30_000);
    if (!(await saveDisabled())) throw new Error('Save stayed pressable with the server unreachable');
    await shot('rename-disconnected');
    // Coming back: the name saves after all, which is the promise the note
    // makes ("once it's back"). The monitor re-probes on its own backoff; the
    // banner's Retry is the deterministic nudge if the wait is still open.
    await restoreServer();
    await waitForAbsent('rename.disconnected', 30_000).catch(async () => {
      await tap('shell.offlineRetry');
      await waitForAbsent('rename.disconnected', 30_000);
    });
    await tap('rename.save');
    await waitForAbsent('rename.modal', 30_000);
    await waitForFreshText('shell.header.title', 'Named while offline');
    expect(await storedTitle(creds, convId)).toBe('Named while offline');

    await tap('chat.header.menu');
    await tapMenuItem('chat.header.rename', 'Rename');
    await waitForVisible('rename.modal');
    await tap('rename.cancel');
    await waitForAbsent('rename.modal');
    expect(await storedTitle(creds, convId)).toBe('Named while offline');
  });

  it('does not offer Rename to someone the conversation is shared with', async function () {
    // The server's own refusal of an editor's rename is pinned byte-for-byte
    // by conversations-rename.test.ts; what is checked here is that the app
    // does not offer what the server would refuse — the ⋮ is gone entirely
    // for a non-owner (chat.tsx gates it on isOwner), so there is no Rename
    // to press.
    const guest = uniqueCreds();
    await provisionUser(guest);
    const guestRow = await fetch(`${BASE_URL}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: guest.email, password: guest.password }),
    });
    if (!guestRow.ok) throw new Error('[e2e] guest sign-in failed');
    const { user: guestUser } = (await guestRow.json()) as { user?: { id: string } };
    if (!guestUser) throw new Error('[e2e] guest sign-in returned no user');

    const ownerToken = await apiToken(creds);
    const share = await fetch(`${BASE_URL}/v1/conversations/${convId}/shares`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: guestUser.id, role: 'editor' }),
    });
    expect(share.status).toBe(200);

    // Signed in as the editor: the row is there (an editor can use the
    // thread), but nothing in the shell offers a rename.
    await signOut();
    await signIn(guest);
    await selectThread(convId, 'chat');
    await waitForComposerReady();
    // The whole ⋮ is owner-only in chat.tsx, so there is no Rename to press;
    // watched over a window, since the header lands with the thread.
    await expectNeverPresent(['chat.header.menu']);
    if (platform() !== 'ios') {
      await openThreadList('chat');
      await longPress(`threadList.item.${convId}`);
      await waitForVisible('threadList.actions');
      // Share and Delete are absent for a non-owner too; Rename most of all.
      await expectNeverPresent(['threadList.rename']);
      await tapOverlayBackdrop();
      await waitForAbsent('threadList.actions');
    }
    await shot('rename-not-offered-to-editor');
    // Back to the owner for a clean tail (and to leave the share harmless).
    await signOut();
    await signIn(creds);
    await waitForComposerReady();
  });
});
