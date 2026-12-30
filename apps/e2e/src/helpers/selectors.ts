/**
 * The one place that knows how a `testID` becomes a selector on each platform.
 *
 * React Native surfaces `testID` differently per target — react-native-web
 * renders it as `data-testid`, iOS maps it to `accessibilityIdentifier`, and
 * Android exposes it as an (unprefixed) `resource-id`. Keeping that mapping
 * here is what lets the smoke suite be written once against plain testIDs and
 * run unchanged on every platform.
 *
 * See apps/mobile/AGENTS.md ("testIDs") for the naming convention.
 */
import { $, browser } from '@wdio/globals';

export type E2EPlatform = 'web' | 'electron' | 'ios' | 'android';

export function platform(): E2EPlatform {
  const p = process.env.E2E_PLATFORM;
  if (p === 'web' || p === 'electron' || p === 'ios' || p === 'android') return p;
  throw new Error(`E2E_PLATFORM must be web|electron|ios|android (got: ${p ?? 'unset'})`);
}

export function testIdSelector(id: string): string {
  switch (platform()) {
    case 'web':
    case 'electron':
      return `[data-testid="${id}"]`;
    case 'ios':
      // XCUITest's "accessibility id" strategy, which reads accessibilityIdentifier.
      return `~${id}`;
    case 'android':
      // Not Appium's `id` strategy: that prepends "<appPackage>:id/", which
      // never matches a testID-derived resource-id.
      return `android=new UiSelector().resourceId("${id}")`;
  }
}

export function byTestId(id: string): ReturnType<typeof $> {
  return $(testIdSelector(id));
}

export async function isVisible(id: string): Promise<boolean> {
  return await byTestId(id).isDisplayed();
}

export async function tap(id: string): Promise<void> {
  const el = byTestId(id);
  await el.waitForDisplayed();
  await waitUntilStill(id);
  await el.click();
}

/**
 * Waits for an element to stop moving. Sheets and dialogs slide and fade in,
 * and "displayed" is true from their first frame, so a click aimed at a control
 * inside one could land on whatever was under that point mid-animation — the
 * composer beneath a plan panel's close button, a settings row beneath a modal
 * — and do something else entirely, depending on the machine's speed. Web and
 * Electron only: native taps go through the platform's own hit testing, which
 * already waits for the view hierarchy to settle.
 */
async function waitUntilStill(id: string): Promise<void> {
  const p = platform();
  if (p !== 'web' && p !== 'electron') return;
  let last = '';
  await browser
    .waitUntil(
      async () => {
        const rect = await browser.execute((selector: string) => {
          const r = document.querySelector(selector)?.getBoundingClientRect();
          return r ? [r.x, r.y, r.width, r.height].join(',') : '';
        }, testIdSelector(id));
        const still = rect !== '' && rect === last;
        last = rect;
        return still;
      },
      { timeout: 3_000, interval: 60 },
    )
    // A control that never settles (a spinner beside it, a live counter) is
    // clicked anyway, as before; this only removes the race, never a tap.
    .catch(() => undefined);
}

/**
 * Two taps in quick succession, the second landing before anything the first
 * started has answered. XCUITest has its own gesture; elsewhere, one pointer
 * pressed twice in one action sequence.
 */
export async function doubleTap(id: string): Promise<void> {
  const el = byTestId(id);
  await el.waitForDisplayed();
  if (platform() === 'ios') {
    await browser.execute('mobile: doubleTap', { elementId: await el.elementId });
    return;
  }
  const pointerType = platform() === 'android' ? 'touch' : 'mouse';
  await browser
    .action('pointer', { parameters: { pointerType } })
    .move({ origin: el })
    .down()
    .up()
    .pause(80)
    .down()
    .up()
    .perform();
}

/**
 * Taps an item of an open ⋮ menu. On iOS gluestack's popover content is a
 * single accessible element (its `accessible={true}` is hard-coded), so
 * XCUITest sees one element labelled "Item A, Item B, …" and none of the
 * items' testIDs: the item is tapped by its row in that element, found from
 * its `label`. Everywhere else, by its testID.
 */
const MENU_INSET_PT = 5;

/**
 * Whether `text` is shown on the same row as the element `id`, to its left
 * as far as the element `fromId` begins: any displayed element containing it
 * whose vertical span overlaps `id`'s and which starts at or right of
 * `fromId`. For "said once" checks, where the words are the subject and a
 * testID cannot catch a second, untagged copy of them. The left bound keeps
 * a list beside the pane (a thread list on a wide window) out of the row.
 */
export async function isTextBeside(id: string, text: string, fromId: string): Promise<boolean> {
  const anchor = byTestId(id);
  await anchor.waitForDisplayed();
  const top = (await anchor.getLocation()).y;
  const bottom = top + (await anchor.getSize()).height;
  const from = byTestId(fromId);
  await from.waitForDisplayed();
  const left = (await from.getLocation()).x;
  for await (const el of $$(containsTextSelector(text))) {
    if (!(await el.isDisplayed().catch(() => false))) continue;
    const { x, y } = await el.getLocation();
    const h = (await el.getSize()).height;
    if (x >= left && y < bottom && y + h > top) return true;
  }
  return false;
}

export async function tapMenuItem(id: string, label: string): Promise<void> {
  if (platform() !== 'ios') {
    await tap(id);
    return;
  }
  const quoted = JSON.stringify(label);
  const menu = $(`-ios predicate string:type == "XCUIElementTypeOther" AND label CONTAINS ${quoted} AND label CONTAINS "scroll bar"`);
  await menu.waitForDisplayed();
  // The items come first in the label, then each scroll bar's own two
  // fragments ("Vertical scroll bar", "1 page"); only those exact ones go.
  const items = ((await menu.getAttribute('label')) ?? '')
    .split(', ')
    .filter((part) => !/^(?:Vertical|Horizontal) scroll bar$|^\d+ pages?$/.test(part));
  const index = items.indexOf(label);
  if (index < 0) throw new Error(`[e2e] menu has no "${label}": ${items.join(' | ')}`);
  const { x, y } = await menu.getLocation();
  const { width, height } = await menu.getSize();
  // The rows sit inside the menu's own padding and border (`p-1` plus 1pt in
  // components/ui/menu), which is not theirs to share out.
  const row = (height - 2 * MENU_INSET_PT) / items.length;
  await browser
    .action('pointer', { parameters: { pointerType: 'touch' } })
    .move({ x: Math.round(x + width / 2), y: Math.round(y + MENU_INSET_PT + row * (index + 0.5)) })
    .down()
    .up()
    .perform();
}

/**
 * Long-press, which is how the thread list exposes its row actions on every
 * platform — web's hover-only actions have no touch fallback, so the app uses
 * long-press → actionsheet everywhere.
 *
 * Three implementations, because one does not work everywhere:
 *
 * - **iOS** needs XCUITest's own `mobile: touchAndHold`. A W3C pointer
 *   sequence is delivered, but XCUITest does not synthesise the long-press
 *   recogniser from it, so the actionsheet never opens and the failure looks
 *   like a missing element rather than an ignored gesture.
 * - **Android** works with the W3C sequence via WebdriverIO's action builder.
 * - **Web/Electron** have no gesture at all: a WebDriver click is
 *   instantaneous, so react-native-web's responder never reaches its
 *   long-press delay. The press is held open with a mouse pointer sequence.
 *
 * The builder is used rather than a hand-written `performActions` payload —
 * the raw protocol wants an element *reference* as its origin and rejects a
 * WDIO element object with "invalid argument".
 */
export async function longPress(id: string, durationMs = 800): Promise<void> {
  const el = byTestId(id);
  await el.waitForDisplayed();

  if (platform() === 'ios') {
    // Seconds, and deliberately generous: at 0.8s the hold was delivered but
    // React Native's responder still resolved it as a tap (the row selected,
    // no actionsheet). XCUITest's synthesized hold needs comfortably longer
    // than RN's own 500ms threshold to be recognised as a long press.
    await browser.execute('mobile: touchAndHold', {
      elementId: await el.elementId,
      duration: Math.max(2, durationMs / 1000),
    });
    return;
  }

  const pointerType = platform() === 'android' ? 'touch' : 'mouse';
  await browser
    .action('pointer', { parameters: { pointerType } })
    .move({ origin: el })
    .down()
    .pause(durationMs)
    .up()
    .perform();
}

export async function typeInto(id: string, text: string): Promise<void> {
  const el = byTestId(id);
  await el.waitForDisplayed();

  // On web and Electron, `setValue` types character by character into what is
  // usually a React-controlled input: the component re-renders between
  // keystrokes and quietly eats some of them ("https://typo.example.com"
  // arrived as "tp:/yoeapecm"). Retrying does not help and can make it worse —
  // `clearValue` blanks the DOM but not React's state, so the next render
  // restores the old value and the retype appends onto it. Setting the value
  // through React's own native input setter and dispatching a real `input`
  // event is the one approach that survives both.
  if (platform() === 'web' || platform() === 'electron') {
    await el.click();
    await browser.execute(
      (selector: string, value: string) => {
        const node = document.querySelector(selector);
        if (!node) throw new Error(`typeInto: no element matched ${selector}`);
        // Named failures, because this now backs signUp/signIn for every web
        // and Electron spec. A testID that landed on a wrapper (the common
        // gluestack shape — several .web.tsx overrides render a raw div or
        // span) used to throw an opaque "Illegal invocation" from inside the
        // page; a missing setter used to dispatch `input` with the *old*
        // value and report success, surfacing much later as an unrelated
        // timeout in whatever the text was supposed to unlock.
        if (!(node instanceof HTMLInputElement) && !(node instanceof HTMLTextAreaElement)) {
          throw new Error(`typeInto: ${selector} is a <${node.tagName.toLowerCase()}>, not an input or textarea`);
        }
        const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
        // Called straight off the descriptor rather than lifted into a
        // variable first: the setter is only meaningful bound to `node`. A
        // missing setter is not checked for separately — the read-back below
        // catches it, since the value would still be the old one.
        Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set?.call(node, value);
        node.dispatchEvent(new Event('input', { bubbles: true }));
      },
      testIdSelector(id),
      text,
    );
    // Read back — but not inside the execute above. A controlled input's DOM
    // value is reset to the *old* state synchronously after the event and
    // only becomes the new one once React commits, so a synchronous check
    // saw "" every time. Waiting on the value is the honest read-back: a
    // missing setter or a value that genuinely did not take still fails,
    // and fails here with the selector named, rather than as an unrelated
    // timeout in whatever the text was supposed to unlock.
    await browser.waitUntil(async () => (await el.getValue()) === text, {
      timeout: 2_000,
      timeoutMsg: `typeInto: ${testIdSelector(id)} did not take the value ${JSON.stringify(text)}`,
    });
    return;
  }

  await el.setValue(text);
  // XCUITest typing on the iOS 26 simulator can drop characters (see the
  // maxTypingFrequency note in wdio.ios.ts). Read the field back and retype
  // when it disagrees — except secure fields, whose value reads as bullets.
  if (platform() !== 'ios') return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = await el.getValue().catch(() => '');
    if (value === text || /^[•*]+$/.test(value)) return;
    await el.clearValue();
    await el.setValue(text);
  }
  throw new Error(`typeInto(${id}): field still disagrees with the intended text after 3 attempts`);
}

/**
 * Types `text` one real key at a time, `offset` characters into the one-line
 * text the field already holds. `typeInto` cannot test this: it replaces the
 * whole value in one step. Lower-case letters only, which every lane can press.
 *
 * On iOS the field must already have focus (`typeInto` leaves it so), and
 * `offset` must be 0: an iPhone has no keys that move the cursor
 * (`mobile: keys` does nothing off an iPad), and a tap puts it only at the
 * edge of a word.
 */
export async function typeInside(id: string, offset: number, text: string): Promise<void> {
  if (!/^[a-z]+$/.test(text)) throw new Error(`typeInside types a-z only (got ${JSON.stringify(text)})`);
  const el = byTestId(id);
  await el.waitForDisplayed();
  switch (platform()) {
    case 'web':
    case 'electron':
      await el.click();
      // Not the Home key, which on a Mac scrolls and leaves the cursor alone.
      await browser.execute(
        (selector: string, at: number) => {
          document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.setSelectionRange(at, at);
        },
        testIdSelector(id),
        offset,
      );
      for (const key of text) await browser.keys(key);
      return;
    case 'android': {
      const MOVE_HOME = 122;
      const DPAD_RIGHT = 22;
      const A = 29;
      await el.click();
      await browser.pressKeyCode(MOVE_HOME);
      for (let i = 0; i < offset; i++) await browser.pressKeyCode(DPAD_RIGHT);
      for (const key of text) await browser.pressKeyCode(A + key.charCodeAt(0) - 'a'.charCodeAt(0));
      return;
    }
    case 'ios': {
      if (offset !== 0) throw new Error('typeInside can only type at the start of a field on iOS');
      // The left edge of the first line. One tap and no click before it: two
      // close together select a word.
      const { height } = await el.getSize();
      await browser.execute('mobile: tap', { elementId: await el.elementId, x: 2, y: Math.min(height / 2, 16) });
      // Typing into a field that has focus does not tap it, so the cursor stays.
      for (const key of text) await el.addValue(key);
    }
  }
}

/**
 * What a text field holds. UiAutomator2 has no `value` attribute, so Android
 * reads the field's text. An empty field reads as its placeholder on both
 * native platforms.
 */
export async function fieldValue(id: string): Promise<string> {
  const el = byTestId(id);
  return platform() === 'android' ? el.getText() : el.getValue();
}

/**
 * Brings the element carrying `id` on screen, scrolling whatever holds it.
 * A row below a modal's or a screen's fold is not "displayed" to XCUITest or
 * UiAutomator2, so a tap on it times out on a phone while working in a
 * browser. On the web the element exists either way; it is scrolled into
 * view so a screenshot shows it.
 */
/**
 * Puts a phone's software keyboard away, so what it covers can be tapped:
 * XCUITest reports a button under the keyboard as not displayed. Android has
 * a command for it. iOS's WebDriverAgent cannot close every keyboard (a number
 * pad has no key that does), so a short drag does it instead — which needs the
 * scroll view under it to dismiss on drag (`keyboardDismissMode="on-drag"`),
 * as a person's own swipe would. Nothing on the web or in Electron.
 */
export async function closeKeyboard(): Promise<void> {
  const p = platform();
  if (p === 'web' || p === 'electron') return;
  if (!(await browser.isKeyboardShown().catch(() => false))) return;
  if (p === 'android') {
    // Escape first, which only the keyboard takes. Appium's hideKeyboard ends
    // in a Back press when the keyboard still reports itself shown, and one
    // closing on its own by then lets that Back reach the app — which left the
    // Agent screen for Chat, and the next message went to the wrong thread.
    await browser.pressKeyCode(111).catch(() => undefined);
    const closed = await browser
      .waitUntil(async () => !(await browser.isKeyboardShown().catch(() => false)), { timeout: 3_000 })
      .then(() => true, () => false);
    if (!closed) await browser.hideKeyboard().catch(() => undefined);
  } else {
    const { width, height } = await browser.getWindowSize();
    await browser
      .action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x: Math.round(width / 2), y: Math.round(height * 0.4) })
      .down()
      .pause(100)
      .move({ duration: 300, x: Math.round(width / 2), y: Math.round(height * 0.45) })
      .up()
      .perform();
  }
  await browser
    .waitUntil(async () => !(await browser.isKeyboardShown().catch(() => false)), { timeout: 5_000 })
    .catch(() => undefined);
  // The layout moves back as the keyboard goes; a tap during that lands on
  // whatever was under it a moment ago.
  await browser.pause(400);
}

export async function scrollTo(id: string, timeout = 20_000, across = 0.5, starts = [0.55]): Promise<void> {
  const p = platform();
  if (p === 'web' || p === 'electron') {
    await byTestId(id).waitForExist({ timeout });
    await browser.execute((selector: string) => {
      document.querySelector(selector)?.scrollIntoView({ block: 'center' });
    }, testIdSelector(id));
    return;
  }
  // A drag through the middle of the screen moves whatever is there — an open
  // sheet's body, or the screen itself. `across` moves the drag sideways for a
  // screen with two scrolling panes side by side (the admin screen), where
  // the middle is the line between them. `starts` are the heights the drags
  // begin at, in turn: a drag that begins in a multi-line text box scrolls that
  // and not the page, so a page with one needs two heights further apart than
  // the box is tall. (Never the screen's edge: a slow drag there is Android's
  // Back.) XCUITest's own `mobile: scroll` with a
  // predicate gave up after one page inside a modal; UiScrollable picks the
  // first scrollable, which can be the screen behind the sheet.
  // A keyboard left up by the last field covers the bottom of the screen. On
  // iOS a number pad has no key that closes it and WebDriverAgent cannot
  // either, so the drags below stay above it — and a scroll view that
  // dismisses the keyboard on drag (the host-model settings sheet does) puts
  // it away with the first one.
  if (p === 'android' && (await browser.isKeyboardShown().catch(() => false))) await browser.hideKeyboard().catch(() => undefined);
  const { width, height } = await browser.getWindowSize();
  const drag = async (fromY: number, toY: number) => {
    await browser
      .action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x: Math.round(width * across), y: Math.round(height * fromY) })
      .down()
      .pause(100)
      .move({ duration: 400, x: Math.round(width * across), y: Math.round(height * toY) })
      .up()
      .perform();
    await browser.pause(300);
  };
  for (const down of [true, false]) {
    for (let i = 0; i < 12; i++) {
      if (await isVisible(id).catch(() => false)) return;
      const low = starts[i % starts.length];
      await (down ? drag(low, low - 0.3) : drag(low - 0.3, low));
    }
  }
  await byTestId(id).waitForDisplayed({ timeout });
}

/**
 * `scrollTo`, then on a phone brings the element towards the middle of the
 * screen. XCUITest calls an element under a fixed header "displayed" while it
 * is found and "not displayed" when it is tapped, so the edge of the scrolled
 * area is not a place to leave it.
 */
export async function scrollToMiddle(id: string): Promise<void> {
  await scrollTo(id);
  const p = platform();
  if (p === 'web' || p === 'electron') return;
  const { width, height } = await browser.getWindowSize();
  for (let i = 0; i < 4; i++) {
    const { y } = await byTestId(id).getLocation();
    const at = y / height;
    if (at > 0.3 && at < 0.7) return;
    const shift = Math.max(-0.3, Math.min(0.3, 0.5 - at));
    const from = shift > 0 ? 0.35 : 0.65;
    await browser
      .action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x: Math.round(width / 2), y: Math.round(height * from) })
      .down()
      .pause(100)
      .move({ duration: 400, x: Math.round(width / 2), y: Math.round(height * (from + shift)) })
      .up()
      .perform();
    await browser.pause(300);
  }
}

export async function waitForVisible(id: string, timeout = 20_000): Promise<void> {
  await byTestId(id).waitForDisplayed({ timeout });
}

/**
 * Closes a sheet by its close button and waits until it has gone. Pressed
 * again while it is still there: Android drops a tap made while a sheet slides
 * in, and one made while it slides out lands on the sheet, not on what is
 * already drawn under it.
 */
export async function closeSheet(closeId: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Tolerant: a sheet on its way out can go between the look and the tap.
    if (await isVisible(closeId).catch(() => false)) await byTestId(closeId).click().catch(() => undefined);
    if (await waitForAbsent(closeId, 5_000).then(() => true, () => false)) return;
  }
  await waitForAbsent(closeId);
}

export async function waitForGone(id: string, timeout = 60_000): Promise<void> {
  await byTestId(id).waitForDisplayed({ timeout, reverse: true });
}

/**
 * Waits until nothing carrying `id` is displayed, querying afresh on every
 * poll. `waitForGone` keeps asking the element it found first, and under
 * UiAutomator2 a view found inside a sheet or modal goes on reporting
 * `displayed` after it has been removed: a page source taken at the timeout
 * had no such element at all. Use this for anything inside an overlay that
 * has just been dismissed.
 */
export async function waitForAbsent(id: string, timeout = platform() === 'android' ? 30_000 : 10_000): Promise<void> {
  // Longer on Android, where one call can take over ten seconds beside a
  // spinner (UiAutomator2's wait for an idle screen, unless the spec turned
  // it off): at ten, the look before the element went was the only one.
  // `isVisible` builds a new `$` on each call, which is the whole point.
  await browser.waitUntil(async () => !(await isVisible(id)), {
    timeout,
    timeoutMsg: `${id} was still displayed after ${String(timeout)}ms`,
  });
}

/**
 * Fails if any of `ids` is in the tree at any point during `forMs`. For "this
 * screen does not have X": checked over a while rather than once, so a part
 * that arrives with a later request is still caught. Android only reports what
 * is on screen; scroll through the screen and call this at each stop.
 */
export async function expectNeverPresent(ids: string[], forMs = 3_000): Promise<void> {
  const until = Date.now() + forMs;
  do {
    for (const id of ids) {
      if (await byTestId(id).isExisting()) throw new Error(`${id} was on screen`);
    }
    await browser.pause(250);
  } while (Date.now() < until);
}

/**
 * Whether the Switch carrying `id` is on. Each platform reports it its own
 * way: gluestack's web Switch stamps `data-checked` on the element with the
 * testID, UiAutomator2 exposes a `checked` attribute, and XCUITest a `value`
 * of "1" or "0".
 */
export async function isSwitchOn(id: string): Promise<boolean> {
  const el = byTestId(id);
  await el.waitForDisplayed();
  switch (platform()) {
    case 'web':
    case 'electron':
      return (await el.getAttribute('data-checked')) === 'true';
    case 'android':
      return (await el.getAttribute('checked')) === 'true';
    case 'ios':
      return (await el.getAttribute('value')) === '1';
  }
}

/** Whether the segment carrying `id` is the selected one (`aria-selected`,
 * which React Native turns into the selected accessibility state). */
export async function isSelected(id: string): Promise<boolean> {
  const el = byTestId(id);
  await el.waitForDisplayed();
  switch (platform()) {
    case 'web':
    case 'electron':
      return (await el.getAttribute('aria-selected')) === 'true';
    case 'android':
    case 'ios':
      return (await el.getAttribute('selected')) === 'true';
  }
}

/** Whether the control carrying `id` is disabled. On the web a pressable is a
 * `div`, which WebDriver always calls enabled: read `aria-disabled` there. */
export async function isDisabled(id: string): Promise<boolean> {
  const el = byTestId(id);
  await el.waitForExist();
  switch (platform()) {
    case 'web':
    case 'electron':
      return (await el.getAttribute('aria-disabled')) === 'true';
    case 'android':
    case 'ios':
      return !(await el.isEnabled());
  }
}

/** Waits until the segment carrying `id` is the selected one. */
export async function waitForSelected(id: string, timeout = 20_000): Promise<void> {
  await browser.waitUntil(() => isSelected(id), {
    timeout,
    timeoutMsg: `${id} was not selected within ${String(timeout)}ms`,
  });
}

/** Waits until the Switch carrying `id` reads `on` — a toggle saves before it
 * settles, and a read taken mid-flip would see the old value. */
export async function waitForSwitch(id: string, on: boolean, timeout = 10_000): Promise<void> {
  await browser.waitUntil(async () => (await isSwitchOn(id)) === on, {
    timeout,
    timeoutMsg: `${id} did not turn ${on ? 'on' : 'off'} within ${String(timeout)}ms`,
  });
}

/**
 * A selector matching any element whose visible text contains `text`.
 *
 * Native only — the web/Electron path doesn't need it (see waitForTextIn).
 */
function containsTextSelector(text: string): string {
  // JSON.stringify gives a correctly quoted-and-escaped string literal for
  // both the Java (UiSelector) and NSPredicate syntaxes.
  const quoted = JSON.stringify(text);
  switch (platform()) {
    case 'android':
      return `android=new UiSelector().textContains(${quoted})`;
    case 'ios':
      // Which attribute carries the string depends on how the element was
      // built, so accept any of the three rather than betting on one.
      return `-ios predicate string:label CONTAINS ${quoted} OR name CONTAINS ${quoted} OR value CONTAINS ${quoted}`;
    case 'web':
    case 'electron':
      return `//*[contains(text(), ${quoted})]`;
  }
}

/**
 * Asserts `text` appears nowhere on the current screen — the same
 * cross-platform text lookup as `waitForTextIn`, inverted.
 *
 * A text probe rather than a testID one, deliberately: proving a control is
 * *gone* means there is no testID left to select, so its rendered label is the
 * only thing left to look for.
 */
export async function expectTextAbsent(text: string): Promise<void> {
  // Iterated with `for await`, the same way firstGridCell() consumes `$$` —
  // the chainable array is not awaited directly.
  for await (const el of $$(containsTextSelector(text))) {
    if (await el.isDisplayed().catch(() => false)) {
      throw new Error(`expected no visible element containing "${text}", but one was rendered`);
    }
  }
}

/**
 * Waits for `text` to appear inside the element identified by `containerId`.
 *
 * Never indexes into the message list to find a reply: the list is inverted
 * *and* virtualised, so position is not a stable way to identify a message.
 *
 * The two branches exist because "the text under this container" means
 * genuinely different things per platform. On the web, `getText()` returns the
 * DOM's concatenated `textContent`, so a substring search over the container
 * holds even when the markdown renderer splits a reply across several nodes.
 * On native there is no such concatenation — `getText()` on a ViewGroup returns
 * that view's own (empty) text — so the search has to go to the leaf that
 * actually carries the string.
 */
export async function waitForTextIn(
  containerId: string,
  text: string,
  timeout = 60_000,
): Promise<void> {
  const container = byTestId(containerId);
  await container.waitForDisplayed({ timeout });

  const p = platform();
  if (p === 'web' || p === 'electron') {
    await browser.waitUntil(async () => (await container.getText()).includes(text), {
      timeout,
      interval: 500,
      timeoutMsg: `expected "${text}" to appear in [${containerId}] within ${String(timeout)}ms`,
    });
    return;
  }

  // Any match on screen, not the first in the tree: that can be the same words
  // in the thread behind an open sheet, which never becomes visible.
  await browser.waitUntil(
    async () => {
      for (const el of await $$(containsTextSelector(text)).getElements()) {
        if (await el.isDisplayed().catch(() => false)) return true;
      }
      return false;
    },
    { timeout, timeoutMsg: `expected an element containing "${text}" within ${String(timeout)}ms` },
  );
}

/**
 * Wait for text in an element, looking the element up afresh each time.
 *
 * `waitForTextIn` holds one element reference. When the node under a testID is
 * replaced — a download's in-progress line becoming the finished row's pill, a
 * plan panel reopening on a revision — a reference taken before never sees the
 * new text.
 */
export async function waitForFreshText(id: string, text: string, timeout = 30_000): Promise<void> {
  await browser.waitUntil(
    async () => {
      const el = $(testIdSelector(id));
      return (await el.isExisting()) && (await el.getText()).includes(text);
    },
    { timeout, interval: 300, timeoutMsg: `expected "${text}" in [${id}] within ${String(timeout)}ms` },
  );
}

/**
 * Wait for an element's whole text to be exactly `text`, looking it up afresh
 * each time: for a label whose shorter form is a prefix of a longer one ("Will
 * fit" and "Will fit (estimate)"), where a substring match passes on either.
 */
export async function waitForExactText(id: string, text: string, timeout = 30_000): Promise<void> {
  let last = '';
  await browser.waitUntil(
    async () => {
      const el = $(testIdSelector(id));
      if (!(await el.isExisting())) return false;
      last = (await el.getText()).trim();
      return last === text;
    },
    { timeout, interval: 300, timeoutMsg: `expected [${id}] to read exactly "${text}" within ${String(timeout)}ms (last: "${last}")` },
  );
}

/**
 * `waitForFreshText`, ignoring case: for text styled `uppercase` (the model
 * picker's group headers), which `getText()` returns as rendered.
 */
export async function waitForFreshTextCaseless(id: string, text: string, timeout = 30_000): Promise<void> {
  const want = text.toLowerCase();
  await browser.waitUntil(
    async () => {
      const el = $(testIdSelector(id));
      return (await el.isExisting()) && (await el.getText()).toLowerCase().includes(want);
    },
    { timeout, interval: 300, timeoutMsg: `expected "${text}" (any case) in [${id}] within ${String(timeout)}ms` },
  );
}
