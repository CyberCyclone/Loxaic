/**
 * Continuing a reply that failed: nothing is removed. The failed reply stays,
 * a notice says the run carried on, and a new reply follows it, answering the
 * same message the person typed. Retry, beside it, still answers the message
 * again (rewind-retry.spec.ts). On Chat and on Agent, which start their runs
 * through different paths.
 *
 * The mock fails any request whose newest user message asks it to "fail to
 * load the model". After Continue the newest user message is the server's
 * note, so the mock answers it.
 */
import { browser } from '@wdio/globals';
import { BASE_URL, SANDBOX_HOST_MODE } from '../../scripts/standup.ts';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds, type Credentials } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { isVisible, tap, waitForAbsent, waitForFreshText, waitForVisible } from '../helpers/selectors.ts';
import {
  chooseScratchWorkspace,
  goToSurface,
  listConversations,
  patchSandboxSettings,
  resetSandboxSettings,
  sendMessage,
  signIn,
  startNewThread,
  waitForComposerReady,
  waitForRunDone,
} from '../helpers/app.ts';

interface Row {
  id: string;
  authorType: string;
  authorUserId: string | null;
  status: string;
  content: { kind: string; text?: string }[];
}

async function rowsOf(creds: Credentials, conversationId: string): Promise<Row[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] messages failed (${String(res.status)})`);
  return ((await res.json()) as { messages: Row[] }).messages;
}

/** Mirrors RUN_CONTINUE_NUDGE in @loxaic/types. */
const RUN_CONTINUE_NUDGE = 'The previous reply was interrupted before it finished. Continue the task from where it left off.';

const textOf = (row: Row) => row.content.filter((b) => b.kind === 'text').map((b) => b.text ?? '').join('\n');

describe('continuing a failed reply', () => {
  const alice = uniqueCreds();

  before(async () => {
    await provisionAdmin();
    await provisionUser(alice);
    await signIn(alice);
  });

  after(async () => {
    await resetSandboxSettings();
  });

  /** Sends a message the mock fails, presses Continue, and checks the thread. */
  async function failThenContinue(surface: 'chat' | 'agent'): Promise<void> {
    const known = new Set((await listConversations(alice)).map((c) => c.id));
    await waitForComposerReady();
    await sendMessage('please fail to load the model');

    let conversationId = '';
    await browser.waitUntil(
      async () => {
        conversationId = (await listConversations(alice)).find((c) => !known.has(c.id))?.id ?? '';
        return conversationId !== '';
      },
      { timeout: 30_000 },
    );
    await waitForRunDone(alice, conversationId);
    const before = await rowsOf(alice, conversationId);
    expect(before.map((r) => [r.authorType, r.status])).toEqual([['user', 'complete'], ['assistant', 'error']]);

    // Both ways forward are offered under the failed reply.
    await waitForVisible('chat.message.continue', 15_000);
    expect(await isVisible('chat.message.retry')).toBe(true);
    await shot(`continue-offered-${surface}`);

    await tap('chat.message.continue');
    await browser.waitUntil(
      async () => {
        const rows = await rowsOf(alice, conversationId);
        return rows.length === 4 && rows[3].authorType === 'assistant' && rows[3].status === 'complete';
      },
      { timeout: 30_000, timeoutMsg: 'the continue did not answer after the failed reply' },
    );
    await waitForRunDone(alice, conversationId);
    const after = await rowsOf(alice, conversationId);
    // Nothing was removed: the message and the failed reply are the same rows.
    expect(after.slice(0, 2).map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after[1].status).toBe('error');
    // The note nobody typed, then the new reply.
    const note = after[2];
    expect(note.authorType).toBe('user');
    expect(note.authorUserId).toBeNull();
    expect(textOf(note)).toBe(RUN_CONTINUE_NUDGE);

    // Shown as a notice, not as a message the person sent.
    await waitForFreshText(`chat.message.continueNudge.${note.id}`, 'Continued from where the reply stopped', 15_000);
    // The newest reply finished: nothing left to continue.
    await waitForAbsent('chat.message.continue', 15_000);
    await shot(`continue-carried-on-${surface}`);
  }

  it('keeps the failed reply and carries on after it, in a chat', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    await startNewThread();
    await failThenContinue('chat');
  });

  it('keeps the failed reply and carries on after it, in an agent run', async function () {
    this.timeout(3 * 60_000);
    // A host sandbox, so no container engine is needed; a server pinned to
    // host mode is one already.
    if (!SANDBOX_HOST_MODE) await patchSandboxSettings({ mode: 'host' });
    await goToSurface('agent');
    await chooseScratchWorkspace();
    await failThenContinue('agent');
  });
});
