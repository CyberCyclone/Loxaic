/**
 * Typing in the middle of text that is already in a field.
 *
 * Inside a Modal or sheet the app's copy of a field's text comes back one
 * commit late (gluestack renders an overlay's contents from an effect). The
 * field was told its old text for that commit, so the cursor moved after every
 * letter: on Android "xyz" came out as "zyx", and on the web the cursor jumped
 * to the end and a letter was lost. The message box is in no overlay and never
 * had it, so it is here to show that the check itself is sound.
 *
 * Keys are pressed one at a time (`typeInside`); setting a field's whole value,
 * as `typeInto` does, passes either way.
 */
import { browser } from '@wdio/globals';
import { goToSurface, mockEcho, sendMessage, signUp, startNewThread, waitForComposerReady } from '../helpers/app.ts';
import { uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  closeKeyboard,
  fieldValue,
  platform,
  scrollTo,
  tap,
  typeInside,
  typeInto,
  waitForAbsent,
  waitForTextIn,
  waitForVisible,
} from '../helpers/selectors.ts';

const TEXT = 'hello world';
/** Inside a word. iOS can only reach the start (`typeInside`), where every
 * letter after the first still goes in with text on both sides of the cursor. */
const OFFSET = platform() === 'ios' ? 0 : 3;
const EDITED = `${TEXT.slice(0, OFFSET)}xyz${TEXT.slice(OFFSET)}`;

const phone = () => platform() === 'ios' || platform() === 'android';

/** How an empty multi-line field reads: Android gives its placeholder, and iOS
 * (unlike for a single-line one) nothing. */
const emptyAs = (placeholder: string) => (platform() === 'android' ? placeholder : '');

/** A new chat, with the keyboard the last send left up put away: it covers the
 * add button. The favourites do not close it on a drag, which is what
 * `closeKeyboard` does on iOS, but a tap on their heading does. */
async function openNewChat(): Promise<void> {
  await startNewThread();
  if (platform() === 'ios' && (await browser.isKeyboardShown())) {
    const { width, height } = await browser.getWindowSize();
    await browser.execute('mobile: tap', { x: Math.round(width / 2), y: Math.round(height * 0.18) });
    await browser.waitUntil(async () => !(await browser.isKeyboardShown()), { timeout: 5_000 });
  }
  await closeKeyboard();
}

/** Waits for the field to hold `text`, then checks it stays that way: the
 * app's answer to an edit lands after the edit. */
async function expectField(id: string, text: string): Promise<void> {
  await browser
    .waitUntil(async () => (await fieldValue(id)) === text, { timeout: 5_000 })
    .catch(() => undefined);
  await browser.pause(500);
  expect(await fieldValue(id)).toBe(text);
}

describe('typing in the middle of a field', () => {
  before(async () => {
    await signUp(uniqueCreds());
  });

  it('inserts in the message box, and a send still empties it', async () => {
    await waitForComposerReady();
    await typeInto('composer.input', TEXT);
    await typeInside('composer.input', OFFSET, 'xyz');
    await expectField('composer.input', EDITED);

    await typeInto('composer.input', 'hello from the middle');
    await closeKeyboard();
    await tap('composer.send');
    await waitForTextIn('chat.messageList', mockEcho('hello from the middle'));
    await expectField('composer.input', emptyAs('Message Loxaic...'));
    await sendMessage('and again');
    await waitForTextIn('chat.messageList', mockEcho('and again'));
  });

  it('inserts in a multi-line field inside a dialog, which opens blank the next time', async () => {
    await openNewChat();
    if (phone()) await scrollTo('favourites.add');
    await tap('favourites.add');
    await waitForVisible('favourites.modal.input');
    await typeInto('favourites.modal.input', TEXT);
    await typeInside('favourites.modal.input', OFFSET, 'xyz');
    await expectField('favourites.modal.input', EDITED);
    await shot('typing-mid-text-dialog');
    await closeKeyboard();
    await tap('favourites.modal.cancel');
    await waitForAbsent('favourites.modal.input');

    if (phone()) await scrollTo('favourites.add');
    await tap('favourites.add');
    await waitForVisible('favourites.modal.input');
    await expectField('favourites.modal.input', emptyAs('What should I cook tonight?'));
    await closeKeyboard();
    await tap('favourites.modal.cancel');
    await waitForAbsent('favourites.modal.input');
  });

  it('inserts in a single-line field inside a dialog', async function () {
    // XCUITest cannot resolve the testIDs in this form (routines.spec.ts).
    if (platform() === 'ios') this.skip();
    await goToSurface('routines');
    await tap('routines.new');
    await waitForVisible('routineModal.name');
    await typeInto('routineModal.name', TEXT);
    await typeInside('routineModal.name', OFFSET, 'xyz');
    await expectField('routineModal.name', EDITED);
  });
});
