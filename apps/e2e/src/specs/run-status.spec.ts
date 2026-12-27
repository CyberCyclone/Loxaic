/**
 * A run says what it is doing or waiting for, for as long as it goes.
 *
 * A chat on beta sat for hours on a permission prompt that never reached the
 * phone: the tool card said "No result yet", and only the Stop button showed
 * the run was alive. Now a status line above the composer names the phase
 * (lib/runPhase.ts) — reading, waiting for permission, the permission check,
 * the queue — each tool card says whether it is being checked, waiting for
 * approval, running or never ran, and an approval cannot go missing:
 *
 * - An answer stays on screen as "Sending your answer…" until the server
 *   confirms it, and comes back with its buttons if it never landed.
 * - A thread the server says is waiting on a person, with no prompt here,
 *   asks for the run afresh and shows it.
 *
 * The last two have no real trigger a browser can pull (an Android socket
 * that looks open and delivers nothing): on web and Electron the page drops
 * the one frame, which is the state those sockets leave behind. Every other
 * case runs everywhere.
 */
import { browser } from '@wdio/globals';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds, type Credentials } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { isDisabled, isVisible, platform, tap, waitForAbsent, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import { BASE_URL } from '../../scripts/standup.ts';
import {
  SLOW_PROMPT,
  TOOL_PROMPT,
  getToolCalls,
  goToSurface,
  listConversations,
  patchInferenceSettings,
  patchSandboxSettings,
  resetInferenceSettings,
  resetSandboxSettings,
  sendInNewRun,
  sendMessage,
  signIn,
  startNewAgentRun,
  startNewThread,
  waitForRunDone,
} from '../helpers/app.ts';

/** fixtures/scenarios.json: a bash call the mock's permission check never
 * answers, so the check runs until its timeout. */
const SLOW_CHECK = 'make a classifier-slow note';
/** fixtures/scenarios.json: one message with two file writes, each asked for. */
const TWO_CALLS = 'write two notes in one go';
/** Long enough to look at the check, short enough for a case. */
const CHECK_WINDOW_MS = 15_000;
const MODEL = 'llama-3.1-8b-instruct';

/** The chat sent just now: the one absent from `before`. */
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

/** The id of the conversation's first call to `tool`, once it is stored. */
async function callOf(creds: Credentials, conversationId: string, tool: string): Promise<string> {
  return (await callsOf(creds, conversationId, tool, 1))[0];
}

/** The ids of the conversation's first `count` calls to `tool`, in order. */
async function callsOf(creds: Credentials, conversationId: string, tool: string, count: number): Promise<string[]> {
  let ids: string[] = [];
  await browser.waitUntil(
    async () => {
      ids = (await getToolCalls(creds, conversationId)).filter((c) => c.tool === tool).map((c) => c.call_id);
      return ids.length >= count;
    },
    { timeout: 60_000, timeoutMsg: `${String(count)} ${tool} calls never arrived` },
  );
  return ids.slice(0, count);
}

/** How long the slot is held: a phone can take the mock's usual eight seconds
 * just to start a chat and send, and the queue is gone before it is read. */
const HOLD_MS = 25_000;

/** Holds the only inference slot with a slow chat of the same person's, from
 * a socket of its own — see queued-after-approval.spec.ts. */
async function holdTheSlot(creds: Credentials): Promise<() => void> {
  const token = await apiToken(creds);
  const ws = new WebSocket(`${BASE_URL.replace(/^http/, 'ws')}/ws/chat?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => { resolve(); });
    ws.addEventListener('error', () => { reject(new Error('[e2e] the slot holder could not connect')); });
  });
  const admitted = new Promise<void>((resolve) => {
    ws.addEventListener('message', (m) => {
      try {
        const msg = JSON.parse(String(m.data)) as { type?: string; event?: { kind?: string } };
        if (msg.type === 'stream.event' && msg.event?.kind === 'iteration') resolve();
      } catch {
        // not JSON
      }
    });
  });
  ws.send(JSON.stringify({ type: 'chat.send', content: `take your time ${String(HOLD_MS)}`, model: MODEL }));
  await Promise.race([
    admitted,
    new Promise<never>((_, reject) => setTimeout(() => { reject(new Error('[e2e] the slot holder was never admitted')); }, 20_000)),
  ]);
  return () => { ws.close(); };
}

describe('a run says what it is doing or waiting for', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionAdmin();
    await resetInferenceSettings();
    await resetSandboxSettings();
    await provisionUser(creds);
    await signIn(creds);
    // The line and the running cards tick beside a spinner: UiAutomator2
    // would wait for idle about eleven seconds a query.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await resetInferenceSettings();
    await resetSandboxSettings();
  });

  it('says nothing with no run, and that it is reading the conversation before a slow reply', async function () {
    this.timeout(2 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    expect(await isVisible('run.status')).toBe(false);
    await sendMessage(SLOW_PROMPT);
    await waitForFreshText('run.status.reading', 'Reading the conversation…', 20_000);
    await shot('run-status-reading');
    await waitForAbsent('run.status', 60_000);
  });

  it('says the chat waits for your permission, on the line and on the call', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    await waitForFreshText('run.status.awaitingApproval', 'Waiting for your permission to run notes.txt');
    const callId = await callOf(creds, await newChat(creds, before), 'fs_write');
    await waitForFreshText(`chat.toolCall.awaiting.${callId}`, 'Waiting for approval');
    await shot('run-status-awaiting-approval');

    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
    await waitForAbsent('run.status', 60_000);
    // Refused is a result: the card no longer says it waits.
    await waitForAbsent(`chat.toolCall.awaiting.${callId}`, 10_000);
  });

  it('marks a call behind the one waiting for you as queued, and asks for it next', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage(TWO_CALLS);
    await waitForVisible('chat.approval.bar', 60_000);
    const [first, second] = await callsOf(creds, await newChat(creds, before), 'fs_write', 2);
    await waitForFreshText(`chat.toolCall.awaiting.${first}`, 'Waiting for approval');
    // The run takes its calls in order: the second has not started.
    await waitForFreshText(`chat.toolCall.queued.${second}`, 'Queued');
    expect(await isVisible(`chat.toolCall.running.${second}`)).toBe(false);
    await shot('run-status-queued-call');

    await tap('chat.approval.reject');
    await waitForFreshText(`chat.toolCall.awaiting.${second}`, 'Waiting for approval', 30_000);
    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
    await waitForAbsent('run.status', 60_000);
  });

  it('says the permission check is under way, then that it waits for you', async function () {
    this.timeout(3 * 60_000);
    // Auto mode checks a command only where the sandbox has the network.
    await patchSandboxSettings({ allowNetwork: true });
    await patchInferenceSettings({ permissionCheckTimeoutMs: CHECK_WINDOW_MS });
    try {
      await goToSurface('agent');
      await startNewAgentRun();
      await tap('agent.mode.auto');
      const conversationId = await sendInNewRun(creds, SLOW_CHECK);
      const callId = await callOf(creds, conversationId, 'bash');
      await waitForTextIn('run.status.checking', 'before it runs (auto mode)', 30_000);
      await waitForFreshText(`chat.toolCall.checking.${callId}`, 'Checking…');
      await shot('run-status-checking');

      // The check gives no answer in time, so the person is asked.
      await waitForVisible('agent.permission.bar', CHECK_WINDOW_MS + 30_000);
      await waitForTextIn('run.status.awaitingApproval', 'Waiting for your permission to run');
      await waitForFreshText(`chat.toolCall.awaiting.${callId}`, 'Waiting for approval');
      await tap('agent.permission.deny');
      await waitForRunDone(creds, conversationId);
      await waitForAbsent('run.status', 30_000);
    } finally {
      await patchInferenceSettings({ permissionCheckTimeoutMs: 90_000 });
      await resetSandboxSettings();
    }
  });

  it('says it is queued for the model while another run holds the slot', async function () {
    this.timeout(2 * 60_000);
    // One slot: the default against the mock, which reports none.
    await resetInferenceSettings();
    const release = await holdTheSlot(creds);
    try {
      await goToSurface('chat');
      await startNewThread('chat');
      await sendMessage(SLOW_PROMPT);
      await waitForFreshText('run.status.queued', 'Queued for the model · #1', 20_000);
      await shot('run-status-queued');
    } finally {
      release();
    }
    await waitForAbsent('run.status', 90_000);
  });

  it('keeps an answer that never landed, then offers the buttons again', async function () {
    this.timeout(3 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();
    await goToSurface('chat');
    await startNewThread('chat');
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);

    // The next answer leaves the page and goes nowhere, as on a socket that
    // only looks open.
    await browser.execute(() => {
      const proto = WebSocket.prototype;
      const original = Object.getOwnPropertyDescriptor(proto, 'send');
      Object.defineProperty(proto, 'send', {
        configurable: true,
        writable: true,
        value(this: WebSocket, data: string | ArrayBufferLike | Blob | ArrayBufferView) {
          if (typeof data === 'string' && data.includes('"agent.approve"')) {
            if (original) Object.defineProperty(proto, 'send', original);
            return;
          }
          (original?.value as ((this: WebSocket, d: typeof data) => void) | undefined)?.call(this, data);
        },
      });
    });
    await tap('chat.approval.allowOnce');
    // Not gone: sent, and waiting for the server's word.
    await waitForFreshText('chat.approval.answering', 'Sending your answer…', 5_000);
    await waitForTextIn('run.status.answering', 'Sending your answer…');
    await shot('run-status-answering');
    // Its Details hold the answers too: a second one cannot follow the first.
    await tap('chat.approval.details');
    await waitForVisible('chat.approval.sheet.allow');
    try {
      expect(await isDisabled('chat.approval.sheet.allow')).toBe(true);
      expect(await isDisabled('chat.approval.sheet.deny')).toBe(true);
    } finally {
      // Closed even when it fails, or the next case cannot reach the sidebar.
      await tap('chat.approval.sheet.close');
    }
    await waitForAbsent('chat.approval.sheet.allow');

    // No word comes: the question is asked again, buttons and all.
    await waitForAbsent('chat.approval.answering', 20_000);
    await waitForTextIn('run.status.awaitingApproval', 'Waiting for your permission to run notes.txt');
    await tap('chat.approval.allowOnce');
    await waitForAbsent('chat.approval.bar', 20_000);
    await waitForAbsent('run.status', 60_000);
  });

  it('fetches a request the server is waiting on that never reached the page', async function () {
    this.timeout(3 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();
    await goToSurface('chat');
    await startNewThread('chat');

    // The next socket drops the first approval request it is sent, then
    // behaves. The page is sent to the background and back, which replaces
    // the socket with one of these.
    await browser.execute(() => {
      const Native = window.WebSocket;
      class Dropping extends Native {
        set onmessage(handler: ((this: WebSocket, ev: MessageEvent) => unknown) | null) {
          let dropped = false;
          super.onmessage = handler
            ? (ev: MessageEvent) => {
                if (!dropped && typeof ev.data === 'string' && ev.data.includes('"kind":"approval.request"')) {
                  dropped = true;
                  return;
                }
                handler.call(this, ev);
              }
            : null;
        }
        get onmessage() {
          return super.onmessage;
        }
      }
      window.WebSocket = Dropping;
      let state: DocumentVisibilityState = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
      state = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      setTimeout(() => { window.WebSocket = Native; }, 2_000);
    });
    await browser.pause(3_000);
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    await sendMessage(TOOL_PROMPT);
    // The thread list hears the run wait; this thread has no prompt, and asks
    // for the run afresh, which brings it.
    await waitForVisible('chat.approval.bar', 60_000);
    await waitForTextIn('run.status.awaitingApproval', 'Waiting for your permission to run notes.txt');
    await shot('run-status-restored');
    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
  });

  it('stops fetching once the run turns out to wait on nobody', async function () {
    this.timeout(3 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();
    await goToSurface('chat');
    await startNewThread('chat');

    // The next socket hears that the run waits on a person, and never that
    // it stopped waiting or ended: the notices after it are lost, as on a
    // socket that only looks open. The page is sent to the background and
    // back, which replaces the socket with one of these.
    await browser.execute(() => {
      const Native = window.WebSocket;
      class Deaf extends Native {
        set onmessage(handler: ((this: WebSocket, ev: MessageEvent) => unknown) | null) {
          super.onmessage = handler
            ? (ev: MessageEvent) => {
                if (typeof ev.data === 'string' && ev.data.includes('"type":"conversation.run"') && !ev.data.includes('awaiting_approval')) return;
                handler.call(this, ev);
              }
            : null;
        }
        get onmessage() {
          return super.onmessage;
        }
      }
      window.WebSocket = Deaf;
      let state: DocumentVisibilityState = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
      state = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      setTimeout(() => { window.WebSocket = Native; }, 2_000);
    });
    await browser.pause(3_000);
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
    // The run is over; the last word this page heard says it waits on a
    // person. One fresh look finds no question, and the line goes.
    await waitForAbsent('run.status', 30_000);
  });
});
