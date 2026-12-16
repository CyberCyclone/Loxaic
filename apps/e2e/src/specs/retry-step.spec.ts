/**
 * Retry redoes the newest reply's last step and never removes a step its run
 * finished. The case it is for: an agent run on a desktop's model, steps in,
 * whose desktop drops off. The reply fails; Retry, once the desktop is back,
 * carries on from the steps — no question about files, nothing of the run
 * gone — and a reload does not bring the failed reply back. A stopped reply
 * and a finished one keep their steps too: only the step that broke, or the
 * final answer, is redone.
 *
 * The mock holds each request of a "take your time N" turn N ms and calls
 * todo_write for one whose message mentions a todo list, so a turn is one
 * finished step and then a reply, with time to drop the desktop between.
 */
import { browser } from '@wdio/globals';
import { BASE_URL, SANDBOX_HOST_MODE } from '../../scripts/standup.ts';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds, type Credentials } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { expectTextAbsent, isVisible, tap, waitForAbsent, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  chooseScratchWorkspace,
  goToSurface,
  listConversations,
  myDevices,
  patchPrefs,
  patchSandboxSettings,
  relaunchApp,
  resetSandboxSettings,
  sendMessage,
  signIn,
  startNewThread,
  waitForComposerReady,
  waitForRunDone,
} from '../helpers/app.ts';
import { LONG_HISTORY_DONE, LONG_HISTORY_PROMPT } from '../../scripts/long-history.ts';

const MODEL = 'e2e/desktop-model:Q4_K_M';
/** The host's mock model. */
const HOST_MODEL = 'llama-3.1-8b-instruct';
/** Mirrors RUN_CONTINUE_NUDGE and RUN_ANSWER_AGAIN_NUDGE in @loxaic/types. */
const RUN_CONTINUE_NUDGE = 'The previous reply was interrupted before it finished. Continue the task from where it left off.';
const RUN_ANSWER_AGAIN_NUDGE = 'Give your final answer again, from the work above.';

interface Row {
  id: string;
  authorType: string;
  authorUserId: string | null;
  status: string;
  content: { kind: string; text?: string; call_id?: string }[];
}

interface Page {
  messages: Row[];
  hasMore: boolean;
  before: string | null;
}

async function pageOf(creds: Credentials, conversationId: string, before?: string | null): Promise<Page> {
  const token = await apiToken(creds);
  const query = before ? `?before=${encodeURIComponent(before)}` : '';
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages${query}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] messages failed (${String(res.status)})`);
  return (await res.json()) as Page;
}

/** The newest page of the thread: what the app opens on. */
async function rowsOf(creds: Credentials, conversationId: string): Promise<Row[]> {
  return (await pageOf(creds, conversationId)).messages;
}

/** Every row of the thread, oldest first. */
async function allRowsOf(creds: Credentials, conversationId: string): Promise<Row[]> {
  let page = await pageOf(creds, conversationId);
  let rows = page.messages;
  while (page.hasMore && page.before) {
    page = await pageOf(creds, conversationId, page.before);
    rows = [...page.messages, ...rows];
  }
  return rows;
}

const textOf = (row: Row) => row.content.filter((b) => b.kind === 'text').map((b) => b.text ?? '').join('\n');
const callIdOf = (row: Row) => row.content.find((b) => b.kind === 'tool_call')?.call_id ?? '';
const shape = (rows: Row[]) => rows.map((r) => [r.authorType, r.status]);

describe('Retry keeps the steps a run finished', () => {
  const alice = uniqueCreds();
  let node: DeviceNode | null = null;
  let ref = '';

  before(async () => {
    await provisionAdmin();
    await provisionUser(alice);
    // A host sandbox, so no container engine is needed; a server pinned to
    // host mode is one already.
    if (!SANDBOX_HOST_MODE) await patchSandboxSettings({ mode: 'host' });
    node = await startDeviceNode({ token: await apiToken(alice), name: 'E2E Desktop', models: [MODEL] });
    await browser.waitUntil(async () => (await myDevices(alice)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the desktop never showed as connected',
    });
    const [device] = await myDevices(alice);
    ref = `${device.slug}::${MODEL}`;
    await signIn(alice);
  });

  after(async () => {
    await node?.stop();
    await resetSandboxSettings();
  });

  async function pickModel(id: string): Promise<void> {
    await tap('composer.model');
    await waitForVisible(`models.row.${id}`);
    await tap(`models.row.${id}`);
    // An element inside the dialog: on Android a closed modal's root goes on
    // reporting itself displayed.
    await waitForAbsent('models.search', 10_000);
  }

  /** A new agent thread on `model`, in Auto, sent `text`; its id once stored. */
  async function startRun(model: string, text: string): Promise<string> {
    const known = new Set((await listConversations(alice)).map((c) => c.id));
    await goToSurface('agent');
    // A new thread each time: the workspace is chosen before a thread's first
    // message.
    await startNewThread('agent');
    await chooseScratchWorkspace();
    await pickModel(model);
    await tap('agent.mode.auto');
    await waitForComposerReady();
    await sendMessage(text);
    let id = '';
    await browser.waitUntil(
      async () => {
        id = (await listConversations(alice)).find((c) => !known.has(c.id))?.id ?? '';
        return id !== '';
      },
      { timeout: 30_000 },
    );
    return id;
  }

  /** Waits until the run has finished its step: the tool's result is stored. */
  async function stepFinished(conversationId: string): Promise<Row[]> {
    let rows: Row[] = [];
    await browser.waitUntil(
      async () => {
        rows = await rowsOf(alice, conversationId);
        return rows.some((r) => r.authorType === 'tool' && r.status === 'complete');
      },
      { timeout: 60_000, timeoutMsg: 'the run never finished its first step' },
    );
    return rows;
  }

  /** Presses Retry and waits for the new run to finish after the kept steps. */
  async function retryAndWait(conversationId: string, keptRows: number): Promise<Row[]> {
    await tap('chat.message.retry');
    // Nothing to ask: no step that edited a file goes.
    expect(await isVisible('chat.rewind.dialog')).toBe(false);
    let rows: Row[] = [];
    await browser.waitUntil(
      async () => {
        rows = await rowsOf(alice, conversationId);
        const last = rows[rows.length - 1];
        return rows.length === keptRows + 2 && last.authorType === 'assistant' && last.status === 'complete';
      },
      { timeout: 60_000, timeoutMsg: 'the retry did not carry on after the kept steps' },
    );
    await waitForRunDone(alice, conversationId);
    return rows;
  }

  it('carries on from the finished steps when the desktop that ran the model drops and comes back', async function () {
    this.timeout(5 * 60_000);
    const conversationId = await startRun(ref, 'take your time 6000 and update the todo list');
    await stepFinished(conversationId);
    // The desktop goes while the run waits on its next answer, and comes back.
    await node?.restart();
    await waitForRunDone(alice, conversationId);

    const failed = await rowsOf(alice, conversationId);
    expect(shape(failed)).toEqual([
      ['user', 'complete'],
      ['assistant', 'complete'],
      ['tool', 'complete'],
      ['assistant', 'error'],
    ]);
    const callId = callIdOf(failed[1]);
    await waitForTextIn('chat.messageList', 'is not connected right now', 30_000);
    await waitForVisible('chat.message.retry', 15_000);
    // The one way on: no second button beside it.
    expect(await isVisible('chat.message.continue')).toBe(false);
    await shot('retry-step-desktop-dropped');

    const rows = await retryAndWait(conversationId, 3);
    // The step is the same rows; only the failed reply went.
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(failed.slice(0, 3).map((r) => r.id));
    expect(rows.some((r) => r.id === failed[3].id)).toBe(false);
    const note = rows[3];
    expect(note.authorUserId).toBeNull();
    expect(textOf(note)).toBe(RUN_CONTINUE_NUDGE);
    // The step's card is still on screen, the note is a notice, and the
    // failure has left.
    await waitForVisible(`chat.toolCall.${callId}`, 15_000);
    await waitForFreshText(`chat.message.retryNote.${note.id}`, 'Retried the last step, keeping the steps before it', 15_000);
    await expectTextAbsent('is not connected right now');
    await shot('retry-step-carried-on');

    // Nor does a reload bring the failed reply back from its run's log.
    await relaunchApp();
    await waitForComposerReady(30_000);
    await waitForVisible(`chat.message.retryNote.${note.id}`, 30_000);
    await expectTextAbsent('is not connected right now');
  });

  it('keeps the finished steps of a reply someone stopped', async function () {
    this.timeout(5 * 60_000);
    const conversationId = await startRun(HOST_MODEL, 'take your time 6000 and update the todo list');
    await stepFinished(conversationId);
    await tap('composer.stop');
    await waitForRunDone(alice, conversationId);
    const stopped = await rowsOf(alice, conversationId);
    const kept = stopped.filter((r) => r.status !== 'cancelled');
    expect(shape(kept)).toEqual([['user', 'complete'], ['assistant', 'complete'], ['tool', 'complete']]);

    await waitForVisible('chat.message.retry', 15_000);
    const rows = await retryAndWait(conversationId, 3);
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(kept.map((r) => r.id));
    expect(textOf(rows[3])).toBe(RUN_CONTINUE_NUDGE);
    await waitForVisible(`chat.toolCall.${callIdOf(kept[1])}`, 15_000);
    await shot('retry-step-after-stop');
  });

  it('redoes only the final answer of a reply that finished after steps', async function () {
    this.timeout(5 * 60_000);
    const conversationId = await startRun(HOST_MODEL, 'take your time 500 and update the todo list');
    await waitForRunDone(alice, conversationId);
    const finished = await rowsOf(alice, conversationId);
    expect(shape(finished)).toEqual([
      ['user', 'complete'],
      ['assistant', 'complete'],
      ['tool', 'complete'],
      ['assistant', 'complete'],
    ]);

    await waitForVisible('chat.message.retry', 15_000);
    const rows = await retryAndWait(conversationId, 3);
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(finished.slice(0, 3).map((r) => r.id));
    expect(rows.some((r) => r.id === finished[3].id)).toBe(false);
    expect(textOf(rows[3])).toBe(RUN_ANSWER_AGAIN_NUDGE);
    await waitForFreshText(`chat.message.retryNote.${rows[3].id}`, 'Retried the answer, keeping the steps before it', 15_000);
    await shot('retry-step-answer-again');
  });

  it('offers Retry on a long run whose typed message is older than the page it opens on', async function () {
    this.timeout(10 * 60_000);
    // A review every twenty steps would only slow the long run.
    await patchPrefs(alice, { progressReview: false });
    try {
      const typed = `take your time 1000 and ${LONG_HISTORY_PROMPT}`;
      const conversationId = await startRun(HOST_MODEL, typed);
      await stepFinished(conversationId);
      await tap('composer.stop');
      await waitForRunDone(alice, conversationId);
      // Retried after a step: a note with no author, then the run carries on
      // for more than a page of rows. A page starts on a user row, so the
      // newest one now opens on that note, and the typed message is older.
      await waitForVisible('chat.message.retry', 15_000);
      await tap('chat.message.retry');
      let rows: Row[] = [];
      await browser.waitUntil(
        async () => {
          rows = await rowsOf(alice, conversationId);
          const last = rows[rows.length - 1];
          return last.authorType === 'assistant' && last.status === 'complete' && textOf(last).includes(LONG_HISTORY_DONE);
        },
        { timeout: 6 * 60_000, interval: 2_000, timeoutMsg: 'the retried long run never finished' },
      );
      await waitForRunDone(alice, conversationId);
      const note = rows.findIndex((r) => r.authorType === 'user' && r.authorUserId === null);
      expect(textOf(rows[note])).toBe(RUN_CONTINUE_NUDGE);
      // The premise: more than a page after the note.
      expect(rows.length - note - 1).toBeGreaterThan(200);

      // The newest page leaves the typed message out; the whole thread has it.
      expect(rows.some((r) => r.authorType === 'user' && r.authorUserId !== null)).toBe(false);
      const typedRow = (await allRowsOf(alice, conversationId)).find((r) => r.authorType === 'user' && r.authorUserId !== null);
      expect(typedRow).toBeDefined();

      await relaunchApp();
      await waitForComposerReady(30_000);
      await waitForTextIn('chat.messageList', LONG_HISTORY_DONE, 30_000);
      await waitForVisible('chat.history.loadOlder', 30_000);
      // The typed message is not loaded: its own control is nowhere. (By its
      // id, not its text: the thread list names the conversation after it.)
      expect(await isVisible(`chat.message.rewind.${typedRow?.id ?? ''}`)).toBe(false);
      await waitForVisible('chat.message.retry', 15_000);
      await shot('retry-step-typed-message-not-loaded');

      // The server finds the typed message itself: only the answer is redone.
      await tap('chat.message.retry');
      const before = rows.length;
      await browser.waitUntil(
        async () => {
          rows = await rowsOf(alice, conversationId);
          const last = rows[rows.length - 1];
          return rows.length === before + 1 && last.authorType === 'assistant' && last.status === 'complete';
        },
        { timeout: 60_000, timeoutMsg: 'the retry did not answer again' },
      );
      expect(textOf(rows[before - 1])).toBe(RUN_ANSWER_AGAIN_NUDGE);
      await waitForRunDone(alice, conversationId);
    } finally {
      await patchPrefs(alice, { progressReview: true });
    }
  });
});
