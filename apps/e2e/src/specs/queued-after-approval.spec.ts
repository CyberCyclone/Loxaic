/**
 * A run that goes back in the queue after its approval still says "Queued" on
 * Chat, whether its reply is only a tool call or said something first (as a
 * real model's mostly does).
 *
 * Chat has no run header: the typing indicator is the only place its queue
 * place is shown. A reply that is only tool calls has its card on screen
 * rather than the indicator (its card used to hide behind "Processing
 * prompt…"), and the first version of that change used one flag for both, so
 * the indicator disappeared with the "empty" reply. Then an approval hands the
 * slot back, another conversation takes it, and on Allow the run re-queues:
 * nothing on screen said it was waiting, and the visible tool card read
 * "Running…" for a call that had not started. The card says "Queued" as well,
 * until the run has its slot.
 *
 * The other direction — no "Processing prompt…" under a tool that is running
 * — is `typingIndicatorFor`'s unit test: the mock's tool finishes too quickly
 * for a spec to look at it.
 */
import { provisionAdmin, uniqueCreds, apiToken, type Credentials } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { browser } from '@wdio/globals';
import { platform, tap, waitForAbsent, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  MOCK_TOOL_DONE,
  TOOL_PROMPT,
  getToolCalls,
  goToSurface,
  resetInferenceSettings,
  sendInNewRun,
  signUp,
  startNewThread,
} from '../helpers/app.ts';
import { BASE_URL } from '../../scripts/standup.ts';

const MODEL = 'llama-3.1-8b-instruct';
/** The mock's `fs_write`, with no "[Mock] I'll use…" before it. */
const WORDLESS_WRITE = 'without a word, write a file called notes';

/** fixtures/scenarios.json: a command that takes twenty seconds, and asks. */
const SLOW_COMMAND = 'count for a while, then note it';

/** Holds the slot long enough to be seen in line behind (the mock's
 * "take your time N": N ms before it replies). */
const HOLD_PROMPT = 'take your time 20000 and think about this';

/**
 * Another conversation of the same person's, sent from a connection of its
 * own and slow enough (the mock's eight seconds) to hold the only slot.
 * Resolves once it has been admitted — its first `iteration` — so the slot is
 * really taken before the case answers its approval.
 */
async function holdTheSlot(creds: Pick<Credentials, 'email' | 'password'>): Promise<{ done: Promise<void>; close: () => void }> {
  const token = await apiToken(creds);
  const ws = new WebSocket(`${BASE_URL.replace(/^http/, 'ws')}/ws/chat?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => { resolve(); });
    ws.addEventListener('error', () => { reject(new Error('[e2e] the slot holder could not connect')); });
  });
  let admitted!: () => void;
  const running = new Promise<void>((resolve) => { admitted = resolve; });
  const done = new Promise<void>((resolve) => {
    ws.addEventListener('message', (m) => {
      try {
        const msg = JSON.parse(String(m.data)) as { type?: string; event?: { kind?: string } };
        if (msg.type === 'stream.event' && msg.event?.kind === 'iteration') admitted();
        if (msg.type === 'stream.end') resolve();
      } catch {
        // not JSON
      }
    });
    ws.addEventListener('close', () => { resolve(); });
  });
  // Twenty seconds rather than the mock's usual eight: on a loaded phone
  // lane, answering and the bar's confirmation can take most of eight, and
  // the run then never queues at all.
  ws.send(JSON.stringify({ type: 'chat.send', content: HOLD_PROMPT, model: MODEL }));
  await Promise.race([
    running,
    new Promise<never>((_, reject) => setTimeout(() => { reject(new Error('[e2e] the slot holder was never admitted')); }, 20_000)),
  ]);
  return { done, close: () => { ws.close(); } };
}

describe('queued after an approval', () => {
  const creds = uniqueCreds();

  before(async () => {
    await provisionAdmin();
    // One slot, as the mock reports none: the default. Pinned by another
    // spec's leftovers, the holder would not be in the way.
    await resetInferenceSettings();
    await signUp(creds);
    // The line being looked for sits beside a spinner, and UiAutomator2 waits
    // for the UI to go idle before every query: the whole eight-second queue
    // passed during one lookup. See compaction-live.spec.ts.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await resetInferenceSettings();
  });

  /** Sends `prompt`, whose run waits to write a file; takes its slot, allows
   * the write, and expects "Queued" until the slot is free again. */
  async function expectQueuedAfterAllowing(prompt: string, name: string): Promise<void> {
    await goToSurface('chat');
    await startNewThread('chat');
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    const conversationId = await sendInNewRun(creds, prompt, 'chat');
    // Chat asks before a write. The run has handed its slot back.
    await waitForVisible('chat.approval.bar', 30_000);
    await waitForTextIn('chat.approval.bar', 'fs_write');
    const [call] = await getToolCalls(creds, conversationId);

    const holder = await holdTheSlot(creds);
    try {
      await tap('chat.approval.allowOnce');
      await waitForAbsent('chat.approval.bar');

      // Back in line behind the holder: the indicator says so, under the reply.
      await waitForTextIn('chat.status', 'Queued', 10_000);
      // Allowed is not started: the call's own card does not claim to run.
      await waitForFreshText(`chat.toolCall.queued.${call.call_id}`, 'Queued', 5_000);
      // The card is on screen too (it names the file), not hidden behind the line.
      await waitForTextIn('chat.messageList', 'notes.txt', 5_000);
      await shot(name);

      // Admitted once the holder finishes: the tool runs and the reply ends,
      // and nothing claims to be reading the conversation beside a running tool.
      await holder.done;
      await waitForTextIn('chat.messageList', MOCK_TOOL_DONE, 60_000);
      await waitForAbsent('chat.status', 10_000);
      await shot(`${name}-done`);
    } finally {
      holder.close();
    }
  }

  it('says "Queued" beside a tool-only reply waiting for a slot, then runs it', async function () {
    this.timeout(3 * 60_000);
    await expectQueuedAfterAllowing(WORDLESS_WRITE, 'queued-after-approval');
  });

  it('says it for a reply that wrote something before its call, too', async function () {
    this.timeout(3 * 60_000);
    await expectQueuedAfterAllowing(TOOL_PROMPT, 'queued-after-approval-with-words');
  });

  it('stops saying it once the slot is free, though the command it allowed is still running', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread('chat');
    await tap('chat.mode.manual');
    const conversationId = await sendInNewRun(creds, SLOW_COMMAND, 'chat');
    await waitForVisible('chat.approval.bar', 30_000);
    const [call] = await getToolCalls(creds, conversationId);

    const holder = await holdTheSlot(creds);
    try {
      await tap('chat.approval.allowOnce');
      await waitForAbsent('chat.approval.bar');
      await waitForTextIn('chat.status', 'Queued', 10_000);
      await waitForFreshText(`chat.toolCall.queued.${call.call_id}`, 'Queued', 5_000);
      await holder.done;
      // The run's own stream says nothing between queueing and the result.
      await waitForAbsent('chat.status', 8_000);
      await waitForFreshText(`chat.toolCall.running.${call.call_id}`, 'Running…', 5_000);
      await shot('queued-after-approval-command-running');
      await waitForTextIn('chat.messageList', '[Mock] Counted and noted.', 60_000);
    } finally {
      holder.close();
    }
  });
});
