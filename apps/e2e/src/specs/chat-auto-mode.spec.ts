/**
 * Chats have the agent's Manual and Auto, and start in Auto.
 *
 * Chat used to be Manual with no way out: every command that changed
 * anything asked, and a chat on beta sat for hours on a `curl` nobody saw
 * asked about. Now the chat header has the switch (`chat.mode.*`): Auto has
 * auto mode's permission check decide each command (where the sandbox has the
 * network, so the check applies), Manual asks about every one, a switch
 * reaches a run going and a question it is waiting on, and a chat keeps its
 * mode. A routine's runs start in the routine's own mode, Auto unless its
 * editor says Manual.
 */
import { browser } from '@wdio/globals';
import { BASE_URL } from '../../scripts/standup.ts';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds, type Credentials } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { isSelected, platform, tap, waitForAbsent, waitForFreshText, waitForSelected, waitForVisible } from '../helpers/selectors.ts';
import {
  BASH_PROMPT,
  createRoutine,
  getToolResults,
  goToSurface,
  listConversations,
  openThreadList,
  patchPrefs,
  patchSandboxSettings,
  resetSandboxSettings,
  runRoutine,
  sendMessage,
  signIn,
  signOut,
  startNewThread,
  waitForRunDone,
} from '../helpers/app.ts';

const MODEL = 'llama-3.1-8b-instruct';

/** The chat a send just made: the one absent from `before`. */
async function newChat(creds: Credentials, before: Set<string>): Promise<string> {
  let id = '';
  await browser.waitUntil(
    async () => {
      id = (await listConversations(creds)).find((c) => c.kind === 'chat' && !before.has(c.id))?.id ?? '';
      return id !== '';
    },
    { timeout: 30_000, timeoutMsg: 'the new chat never appeared' },
  );
  return id;
}

/** A user's id, from the sign-in response (see sharing.spec.ts). */
async function userIdOf(creds: Credentials): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: creds.email, password: creds.password }),
  });
  const body = (await res.json()) as { user?: { id: string } };
  if (!body.user?.id) throw new Error('sign-in response carried no user');
  return body.user.id;
}

describe('a chat’s Manual and Auto', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionAdmin();
    // The check applies only where the sandbox has the network.
    await resetSandboxSettings();
    await patchSandboxSettings({ allowNetwork: true });
    await provisionUser(creds);
    await signIn(creds);
  });

  after(async () => {
    await resetSandboxSettings();
  });

  it('starts a new chat in Auto, where the check runs a command without asking', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    await waitForSelected('chat.mode.auto');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage(BASH_PROMPT);
    const convId = await newChat(creds, before);
    await waitForRunDone(creds, convId, 60_000);
    // Nothing asked; the call says the check allowed it.
    const [result] = await getToolResults(creds, convId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'classifier' } });
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, "Allowed by auto mode's check · The mock allows it.");
    await shot('chat-auto-mode-allowed');
  });

  it('asks in Manual, and a switch to Auto sends the waiting command to the check', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    await tap('chat.mode.manual');
    await waitForSelected('chat.mode.manual');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage(BASH_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    await shot('chat-auto-mode-manual-asks');

    // Mid-question: the run goes to Auto, and the question goes to the check.
    await tap('chat.mode.auto');
    await waitForAbsent('chat.approval.bar', 30_000);
    const convId = await newChat(creds, before);
    await waitForRunDone(creds, convId, 60_000);
    const [result] = await getToolResults(creds, convId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'classifier' } });
  });

  it('keeps each chat’s mode when it is opened again', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    await tap('chat.mode.manual');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage('hello there');
    const manualChat = await newChat(creds, before);
    await waitForRunDone(creds, manualChat, 60_000);

    // Away to a new chat, switched to Auto, and back.
    await startNewThread('chat');
    await tap('chat.mode.auto');
    await waitForSelected('chat.mode.auto');
    await openThreadList('chat');
    await tap(`threadList.item.${manualChat}`);
    await waitForSelected('chat.mode.manual');
    await shot('chat-auto-mode-kept');
  });

  it('keeps a pick made while the chat’s stored mode was still being read', async function () {
    this.timeout(3 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();
    await goToSurface('chat');
    await startNewThread('chat');
    // A new chat keeps the switch where the last one left it.
    await tap('chat.mode.auto');
    await waitForSelected('chat.mode.auto');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage('hello there');
    const autoChat = await newChat(creds, before);
    await waitForRunDone(creds, autoChat, 60_000);

    // The next read of this chat's row is answered as the server has it
    // (Auto), but the answer is held until the test lets it land.
    await startNewThread('chat');
    await browser.execute((id: string) => {
      const w = window as unknown as { __realFetch?: typeof fetch; __landModeRead?: () => void };
      w.__realFetch ??= window.fetch.bind(window);
      const realFetch = w.__realFetch;
      let land!: () => void;
      const landed = new Promise<void>((r) => (land = r));
      w.__landModeRead = land;
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const res = await realFetch(input, init);
        if (new URL(url, location.href).pathname === `/v1/conversations/${id}`) await landed;
        return res;
      };
    }, autoChat);
    try {
      await openThreadList('chat');
      await tap(`threadList.item.${autoChat}`);
      await waitForSelected('chat.mode.auto');
      // Picked while the read is out; then the read lands, saying Auto.
      await tap('chat.mode.manual');
      await waitForSelected('chat.mode.manual');
      await browser.execute(() => {
        (window as unknown as { __landModeRead?: () => void }).__landModeRead?.();
      });
      await browser.pause(2_000);
      expect(await isSelected('chat.mode.manual')).toBe(true);
    } finally {
      await browser.execute(() => {
        const w = window as unknown as { __realFetch?: typeof fetch; __landModeRead?: () => void };
        w.__landModeRead?.();
        if (w.__realFetch) window.fetch = w.__realFetch;
      });
    }

    // And the next message goes out in it: it asks.
    await sendMessage(BASH_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
    await waitForRunDone(creds, autoChat, 60_000);
  });

  it('runs a routine in its own mode: Auto unless told Manual', async function () {
    this.timeout(3 * 60_000);
    const auto = await createRoutine(creds, { name: `Auto routine ${String(Date.now())}`, prompt: BASH_PROMPT, model: MODEL });
    expect(auto.permissionMode).toBe('auto');
    const autoRun = await runRoutine(creds, auto.id);
    await waitForRunDone(creds, autoRun.conversationId, 60_000);
    const [allowed] = await getToolResults(creds, autoRun.conversationId);
    expect(allowed).toMatchObject({ ok: true, permission: { by: 'classifier' } });

    // The shortest window a routine's question waits, so nobody answering
    // ends it soon.
    await patchPrefs(creds, { approvalTimeoutMs: 5_000, adaptiveTimeout: false });
    const manual = await createRoutine(creds, {
      name: `Manual routine ${String(Date.now())}`,
      prompt: BASH_PROMPT,
      model: MODEL,
      permissionMode: 'manual',
    });
    const manualRun = await runRoutine(creds, manual.id);
    // Asked, so it waits; past the window nobody has answered, and the call
    // ends without running.
    await waitForRunDone(creds, manualRun.conversationId, 2 * 60_000);
    const [asked] = await getToolResults(creds, manualRun.conversationId);
    expect(asked).toMatchObject({ ok: false });
    expect(asked.permission?.by).not.toBe('classifier');
  });
  it('opens someone else’s chat in Manual, so an editor’s message asks', async function () {
    this.timeout(3 * 60_000);
    // The owner's chat, in Auto.
    await goToSurface('chat');
    await startNewThread('chat');
    // A new chat keeps the switch where the last one left it.
    await tap('chat.mode.auto');
    await waitForSelected('chat.mode.auto');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage('hello there');
    const shared = await newChat(creds, before);
    await waitForRunDone(creds, shared, 60_000);

    const editor = await provisionUser();
    const res = await fetch(`${BASE_URL}/v1/conversations/${shared}/shares`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${await apiToken(creds)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: await userIdOf(editor), role: 'editor' }),
    });
    expect(res.status).toBe(200);

    // The owner's Auto is theirs: the editor has picked nothing here, and a
    // chat that has no mode of theirs runs as chat always did.
    await signOut();
    await signIn(editor);
    await goToSurface('chat');
    await openThreadList('chat');
    await tap(`threadList.item.${shared}`);
    await waitForSelected('chat.mode.manual');
    await shot('chat-auto-mode-editor-manual');
    await sendMessage(BASH_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
  });
});
