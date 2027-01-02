/**
 * A model that reads a file it has already read, unchanged, is told so in a
 * line instead of being given it again: on a slow machine each copy is minutes
 * of reading, and it fills the conversation.
 *
 * Real reads of a real file in a scratch workspace. The scenario writes a file,
 * reads it three times, changes a line, reads it once more, and then reads its
 * first 78 lines twice. A second run reads a file larger than one read may hold.
 */
import { provisionAdmin, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { tap, waitForTextIn } from '../helpers/selectors.ts';
import {
  REPEAT_READ_DONE,
  REPEAT_READ_PROMPT,
  WIDE_READ_PROMPT,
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
    expect(results.map((r) => r.ok)).toEqual(Array(8).fill(true));
    const [, first, second, third, , changed, part, partAgain] = results.map((r) => r.output);
    expect(first).toContain('line 80: the quick brown fox');
    expect(second).toContain('The same text as when you last read it: big.txt.');
    expect(second).not.toContain('quick brown fox');
    expect(third).toBe(first);
    expect(changed).toContain('line 1: the slow brown fox');
    expect(changed).toContain('line 80: the quick brown fox');
    // Of a part, the note says where the copy stops and how to go on.
    expect(part).toContain('line 78: the quick brown fox');
    expect(part).not.toContain('line 79: ');
    expect(partAgain).toContain('The same text as when you last read it: lines 1 to 78 of big.txt, which has 80 lines.');
    expect(partAgain).toContain('pass offset=79 ');
    expect(partAgain).not.toContain('quick brown fox');
  });

  it('ends at a whole line when it is too large for one read, and goes on from the next', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await chooseScratchWorkspace();
    await tap('agent.mode.auto');
    const conversationId = await sendInNewRun(creds, WIDE_READ_PROMPT);
    // Only what the read gave: it is more than the mock's window holds, so the
    // run is compacted before its last words.
    await waitForRunDone(creds, conversationId, 150_000);
    const results = await getToolResults(creds, conversationId);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    const wide = results[1].output;
    const rows = wide.split('\n').filter((l) => /^\d+\trow /.test(l));
    const last = rows.length;
    expect(last).toBeGreaterThan(1_000);
    expect(last).toBeLessThan(1_900);
    expect(rows.at(-1)).toBe(`${String(last)}\trow ${String(last)}: ${'0'.repeat(200)}`);
    expect(wide).toContain(`… ${String(1_900 - last)} more line(s). Call again with offset=${String(last + 1)} to continue.`);
    expect(wide).not.toContain('output truncated');
  });
});
