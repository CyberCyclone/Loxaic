/**
 * A model that reads a file it has already read, unchanged, is told so in a
 * line instead of being given it again: on a slow machine each copy is minutes
 * of reading, and it fills the conversation.
 *
 * Real reads of a real file in a scratch workspace. The scenario writes a file,
 * reads it three times, changes a line and reads it once more.
 */
import { provisionAdmin, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { tap, waitForTextIn } from '../helpers/selectors.ts';
import {
  REPEAT_READ_DONE,
  REPEAT_READ_PROMPT,
  chooseScratchWorkspace,
  getToolResults,
  goToSurface,
  sendInNewRun,
  signUp,
  startNewAgentRun,
  waitForRunDone,
} from '../helpers/app.ts';

describe('a file read over and over', () => {
  const creds = uniqueCreds();

  before(async () => {
    await provisionAdmin();
    await signUp(creds);
  });

  it('is given once, again to a model that insists, and again once it changed', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await chooseScratchWorkspace();
    await tap('agent.mode.auto');
    const conversationId = await sendInNewRun(creds, REPEAT_READ_PROMPT);
    await waitForRunDone(creds, conversationId, 150_000);
    await waitForTextIn('chat.messageList', REPEAT_READ_DONE, 60_000);
    await shot('repeat-read');

    const results = await getToolResults(creds, conversationId);
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, true, true]);
    const [, first, second, third, , changed] = results.map((r) => r.output);
    expect(first).toContain('line 80: the quick brown fox');
    expect(second).toContain('Unchanged since you last read it: big.txt.');
    expect(second).not.toContain('quick brown fox');
    expect(third).toBe(first);
    expect(changed).toContain('line 1: the slow brown fox');
    expect(changed).toContain('line 80: the quick brown fox');
  });
});
