/**
 * The thinking level, picked in the composer's `+` menu.
 *
 * It used to be four chips in the model picker that did nothing: a new chat
 * dropped the press, and no request carried the level, so every request went
 * out with none and the model's template chose — Qwen3.8's chooses its
 * highest. Every assertion that matters here is therefore made against what
 * the backend was sent: the mock names the thinking fields it received when a
 * prompt asks for its "thinking level", the fake llama.cpp router logs them,
 * and the mock provider records them. A menu that only *looks* right would
 * pass none of these.
 *
 * Mock models (apps/server/src/inference/models.ts): llama-3.1-8b-instruct
 * takes graded levels, qwen2.5-14b-instruct is on/off only. The mock
 * provider's models take none.
 */
import { browser } from '@wdio/globals';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { BASE_URL, mockHf, mockProviderApiBase } from '../../scripts/standup.ts';
import { VALID_KEY } from '../../scripts/mock-provider.ts';
import { shot } from '../helpers/screenshot.ts';
import { byTestId, isVisible, platform, tap, waitForAbsent, waitForSelected, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  chooseScratchWorkspace,
  chooseThinkingLevel,
  closePlusMenu,
  closeSettingsPanel,
  deleteProvidersWithBaseUrl,
  getMessageTexts,
  getPrefsFor,
  goToSurface,
  listConversations,
  mockProviderRequests,
  mockThinking,
  openDefaults,
  openPlusMenu,
  openThinkingFromPlusMenu,
  sendAndAwaitReply,
  sendMessage,
  signIn,
  signOut,
  startNewAgentRun,
  startNewThread,
  thinkingRowValue,
} from '../helpers/app.ts';
import { adminApi, downloadMockModel, downloadTinyModel, patchModel, removeMockModels, routerEvents, routerName } from '../helpers/hostModels.ts';

const GRADED = 'llama-3.1-8b-instruct';
const TOGGLE = 'qwen2.5-14b-instruct';
const PROMPT = 'what thinking level is this';

/** Waits on an element inside the modal, with waitForAbsent: under UiAutomator2
 * a dismissed modal's root (and an element found earlier) goes on reporting
 * `displayed` — settings-every-screen.spec.ts does the same. */
async function pickModel(id: string): Promise<void> {
  await tap('composer.model');
  await waitForVisible(`models.row.${id}`);
  await tap(`models.row.${id}`);
  await waitForAbsent('models.search', 10_000);
}

describe('the thinking level in the + menu', () => {
  const creds = uniqueCreds();

  before(async () => {
    // The admin API adds the provider and downloads the host model below.
    await provisionAdmin();
    await provisionUser(creds);
    await signIn(creds);
    await goToSurface('chat');
  });

  it('is no longer in the model picker', async () => {
    await tap('composer.model');
    await waitForVisible('models.dialog');
    for (const level of ['None', 'Low', 'Medium', 'High']) {
      expect(await isVisible(`models.thinking.${level}`)).toBe(false);
    }
    await tap(`models.row.${GRADED}`);
    await waitForAbsent('models.search', 10_000);
  });

  it('starts a new chat at the default, Medium, and sends it', async () => {
    await startNewThread('chat');
    expect(await thinkingRowValue()).toBe('Medium');
    await sendAndAwaitReply(PROMPT, mockThinking('reasoning_effort=medium'));
  });

  it("carries a level chosen on a new chat, before it exists, on that chat's first message", async () => {
    await startNewThread('chat');
    await chooseThinkingLevel('High');
    // Shown as chosen — this is the press that used to be dropped.
    await openPlusMenu();
    await waitForTextIn('composer.plus.thinking.value', 'High', 10_000);
    await openThinkingFromPlusMenu();
    if (platform() === 'web' || platform() === 'electron') {
      expect(await byTestId('composer.thinking.level.High').getAttribute('aria-selected')).toBe('true');
    }
    await shot('thinking-submenu-high');
    await closePlusMenu();
    await sendAndAwaitReply(PROMPT, mockThinking('reasoning_effort=high'));
    // Still High once the chat exists on the server.
    expect(await thinkingRowValue()).toBe('High');
  });

  it('sends a level changed mid-conversation on the next message', async () => {
    await chooseThinkingLevel('Low');
    await sendAndAwaitReply(`${PROMPT} now`, mockThinking('reasoning_effort=low'));
    await chooseThinkingLevel('None');
    expect(await thinkingRowValue()).toBe('Off');
    await sendAndAwaitReply(`${PROMPT} once more`, mockThinking('reasoning_effort=none, enable_thinking=false'));
  });

  it('offers an on/off model only Off and On, and switches it with enable_thinking', async () => {
    await startNewThread('chat');
    await pickModel(TOGGLE);
    await openPlusMenu();
    await openThinkingFromPlusMenu();
    await waitForVisible('composer.thinking.level.None');
    expect(await isVisible('composer.thinking.level.Low')).toBe(false);
    expect(await isVisible('composer.thinking.level.High')).toBe(false);
    await shot('thinking-submenu-toggle');
    await tap('composer.thinking.level.Medium');
    await sendAndAwaitReply(PROMPT, mockThinking('enable_thinking=true'));
    await chooseThinkingLevel('None');
    await sendAndAwaitReply(`${PROMPT} now`, mockThinking('reasoning_effort=none, enable_thinking=false'));
  });

  it('works on the agent screen too', async () => {
    await goToSurface('agent');
    try {
      await startNewAgentRun();
      await chooseScratchWorkspace();
      await pickModel(GRADED);
      await chooseThinkingLevel('Low');
      await sendMessage(PROMPT);
      // Read from the server: the agent screen's message list is not readable
      // by XCUITest text queries (#89), and the stored reply is the stronger
      // proof anyway.
      const expected = mockThinking('reasoning_effort=low');
      await browser.waitUntil(
        async () => {
          const agent = (await listConversations(creds)).find((c) => c.kind === 'agent');
          return agent !== undefined && (await getMessageTexts(creds, agent.id)).some((t) => t.includes(expected));
        },
        { timeout: 30_000, interval: 500, timeoutMsg: `[e2e] the agent run never replied "${expected}"` },
      );
    } finally {
      await goToSurface('chat');
    }
  });

  it("shows a stored Off default, which the page no longer offers, and moves off it", async () => {
    // The page stopped offering None as a default (it would switch thinking off
    // everywhere), but a value stored before that still applies — and must stay
    // visible and changeable, not a setting with no row.
    const token = await apiToken(creds);
    const saved = await fetch(`${BASE_URL}/v1/prefs`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ defaultThinkingLevel: 'None' }),
    });
    expect(saved.ok).toBe(true);
    await openDefaults();
    await waitForSelected('defaults.thinking.None');
    await tap('defaults.thinking.Low');
    await waitForSelected('defaults.thinking.Low');
    expect((await getPrefsFor(creds)).defaultThinkingLevel).toBe('Low');
    await closeSettingsPanel();
  });

  it("applies the account's default, set in Settings, to an open screen without a reload", async () => {
    await openDefaults();
    // Saved on tap, to the account: no Save to press.
    await tap('defaults.thinking.Low');
    await waitForSelected('defaults.thinking.Low');
    await closeSettingsPanel();
    await startNewThread('chat');
    await pickModel(GRADED);
    expect(await thinkingRowValue()).toBe('Low');
    await sendAndAwaitReply(PROMPT, mockThinking('reasoning_effort=low'));
  });

  it('keeps that default on the account, so a fresh sign-in starts with it', async () => {
    // Read back through the account, not this device's storage: signing out
    // clears nothing the account keeps, and another device would read this.
    expect((await getPrefsFor(creds)).defaultThinkingLevel).toBe('Low');
    await signOut();
    await signIn(creds);
    await startNewThread('chat');
    await pickModel(GRADED);
    expect(await thinkingRowValue()).toBe('Low');
    // Back to the default for the cases after this one.
    await openDefaults();
    await tap('defaults.thinking.Medium');
    await waitForSelected('defaults.thinking.Medium');
    await closeSettingsPanel();
  });

  it('opens the submenu at phone width in place of the menu, on a press but never on a hover', async function () {
    if (platform() !== 'web') this.skip();
    // A viewport, not the window: Chrome will not size a window below 500 px,
    // where the submenu still fits beside the menu.
    const before = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await browser.setViewport({ width: 375, height: 812 });
    try {
      await chooseThinkingLevel('Medium');
      await openPlusMenu();
      // Hovering the row must not swap the menu out from under the pointer:
      // the submenu would open in the menu's place with a level row beneath
      // it, for the next click to choose.
      await byTestId('composer.plus.thinking').moveTo();
      await browser.pause(400);
      expect(await isVisible('composer.thinking.submenu')).toBe(false);
      expect(await isVisible('composer.plus.thinking')).toBe(true);
      // A press opens it in the menu's place.
      await tap('composer.plus.thinking');
      await waitForVisible('composer.thinking.back');
      expect(await byTestId('composer.thinking.submenu').getAttribute('data-placement')).toBe('replace');
      expect(await byTestId('composer.thinking.level.Medium').getAttribute('aria-selected')).toBe('true');
      // Reachable, not merely displayed: every level row inside the viewport.
      const inside = await browser.execute(() => {
        const rows = [...document.querySelectorAll('[data-testid^="composer.thinking.level."]')];
        return rows.length > 0 && rows.every((r) => {
          const b = r.getBoundingClientRect();
          return b.top >= 0 && b.bottom <= window.innerHeight && b.left >= 0 && b.right <= window.innerWidth;
        });
      });
      expect(inside).toBe(true);
      await shot('thinking-submenu-phone-width');
      await tap('composer.thinking.back');
      await waitForVisible('composer.plus.thinking');
      await closePlusMenu();
      expect(await thinkingRowValue()).toBe('Medium');
    } finally {
      await browser.setViewport(before);
    }
  });

  describe('a model that takes no level', () => {
    const apiBase = mockProviderApiBase();
    let ref = '';

    before(async () => {
      await deleteProvidersWithBaseUrl(apiBase);
      const res = await adminApi('/v1/admin/providers', {
        method: 'POST',
        body: JSON.stringify({ name: `Thinking ${String(Date.now())}`, baseUrl: apiBase, apiKey: VALID_KEY }),
      });
      if (!res.ok) throw new Error(`[e2e] adding the mock provider failed (${String(res.status)}): ${await res.text()}`);
      const { slug } = (await res.json()) as { slug: string };
      ref = `${slug}::acme/nova-mini`;
    });

    after(async () => {
      await deleteProvidersWithBaseUrl(apiBase);
    });

    it('shows the row disabled with the reason, and sends no thinking field', async () => {
      await startNewThread('chat');
      await pickModel(ref);
      await openPlusMenu();
      await waitForTextIn('composer.plus.thinking.reason', "doesn't take a thinking level", 10_000);
      await shot('thinking-row-no-level');
      await closePlusMenu();
      await sendMessage(PROMPT);
      await waitForTextIn('chat.messageList', 'Reply from the external provider.');
      const completions = (await mockProviderRequests(apiBase)).filter((r) => r.path.endsWith('/chat/completions'));
      expect(completions.length).toBeGreaterThan(0);
      expect(completions.at(-1)?.thinkingFields).toEqual([]);
    });
  });

  describe('a Qwen4-shaped host model', () => {
    // Its template validates 'xhigh', 'high', 'low' and 'off': no medium
    // step, and off is a word of the effort itself. The picker shows the
    // template's own words and sends them; the old parse folded 'xhigh' into
    // High and sent "high" where the top effort was asked.
    let id = '';

    before(async () => {
      await removeMockModels();
      id = await downloadMockModel(mockHf().repos.qwen4, 'Q4_K_M');
      await patchModel(id, { enabled: true });
    });

    after(async () => {
      await removeMockModels();
    });

    it('offers the template\'s own words, and sends them', async () => {
      await startNewThread('chat');
      // Opening the picker fetches the list again, so the new model is in it.
      await pickModel(id);
      await openPlusMenu();
      // The template has no Medium: anchor on a level it does offer.
      await openThinkingFromPlusMenu(['None']);
      // The four levels, in the template's words: Off, low, high, xhigh.
      await waitForVisible('composer.thinking.level.None');
      await waitForVisible('composer.thinking.level.Low');
      await waitForVisible('composer.thinking.level.High');
      await waitForVisible('composer.thinking.level.Xhigh');
      expect(await isVisible('composer.thinking.level.Medium')).toBe(false);
      await shot('thinking-submenu-qwen4');
      await closePlusMenu();

      await chooseThinkingLevel('Xhigh', ['None']);
      await sendMessage('hello');
      await waitForTextIn('chat.messageList', `from ${routerName(id)}`);
      await browser.waitUntil(
        () => routerEvents().some((e) => e.event === 'chat' && e.model === routerName(id) && e.reasoning_effort === 'xhigh'),
        { timeout: 10_000, timeoutMsg: `[e2e] the router never received reasoning_effort=xhigh for ${id}` },
      );
      // Off goes as the template's own word, with the toggle kwarg a build
      // that predates it reads.
      await chooseThinkingLevel('None', ['None']);
      await sendMessage('and now');
      await browser.waitUntil(
        () =>
          routerEvents().some(
            (e) =>
              e.event === 'chat' &&
              e.model === routerName(id) &&
              e.reasoning_effort === 'off' &&
              e.chat_template_kwargs?.enable_thinking === false,
          ),
        { timeout: 10_000, timeoutMsg: `[e2e] the router never received reasoning_effort=off for ${id}` },
      );
    });
  });

  describe('a NemoChonk-shaped host model', () => {
    // Its template copies the effort into a variable of its own and validates
    // that: 'low', 'high' and 'max'. The picker used to offer 'high' alone.
    let id = '';

    before(async () => {
      await removeMockModels();
      id = await downloadMockModel(mockHf().repos.nemochonk, 'Q4_K_M');
      await patchModel(id, { enabled: true });
    });

    after(async () => {
      await removeMockModels();
    });

    it('offers every level the template accepts and no other, and sends the one picked', async () => {
      await startNewThread('chat');
      // Opening the picker fetches the list again, so the new model is in it.
      await pickModel(id);
      await openPlusMenu();
      await openThinkingFromPlusMenu(['High']);
      await waitForVisible('composer.thinking.level.Low');
      await waitForVisible('composer.thinking.level.Max');
      expect(await isVisible('composer.thinking.level.Medium')).toBe(false);
      expect(await isVisible('composer.thinking.level.None')).toBe(false);
      await shot('thinking-submenu-nemochonk');
      await closePlusMenu();

      await chooseThinkingLevel('Max', ['High']);
      expect(await thinkingRowValue()).toBe('max');
      await sendMessage('hello');
      await waitForTextIn('chat.messageList', `from ${routerName(id)}`);
      await browser.waitUntil(
        () => routerEvents().some((e) => e.event === 'chat' && e.model === routerName(id) && e.reasoning_effort === 'max'),
        { timeout: 10_000, timeoutMsg: `[e2e] the router never received reasoning_effort=max for ${id}` },
      );
    });
  });

  describe('a downloaded host model', () => {
    let id = '';

    before(async () => {
      await removeMockModels();
      id = await downloadTinyModel();
      await patchModel(id, { enabled: true });
    });

    after(async () => {
      await removeMockModels();
    });

    it('reads its levels from the chat template and sends llama.cpp its reasoning_effort', async () => {
      await startNewThread('chat');
      // Opening the picker fetches the list again, so the new model is in it.
      await pickModel(id);
      await chooseThinkingLevel('High');
      await sendMessage('hello');
      await waitForTextIn('chat.messageList', `from ${routerName(id)}`);
      await browser.waitUntil(
        () => routerEvents().some((e) => e.event === 'chat' && e.model === routerName(id) && e.reasoning_effort === 'high'),
        { timeout: 10_000, timeoutMsg: `[e2e] the router never received reasoning_effort=high for ${id}` },
      );
    });
  });
});
