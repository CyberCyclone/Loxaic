/**
 * A mock scenario long enough to push a thread past one page of history
 * (#213), generated rather than written into `fixtures/scenarios.json`: it is
 * a hundred-odd steps that differ only in a number.
 *
 * Every step is one assistant row and one tool row, so `LONG_HISTORY_STEPS`
 * steps put more than 200 rows into a single turn. Each step's arguments
 * differ, so the rows are told apart; a spec driving it turns the progress
 * review off, which would otherwise review it every twenty steps.
 */
export const LONG_HISTORY_PROMPT = 'Fill a long history, one step at a time.';
export const LONG_HISTORY_STEPS = 110;
export const LONG_HISTORY_DONE = 'Filled the history.';

export function longHistoryScenario(): { match: string; steps: unknown[]; finalText: string } {
  return {
    match: 'fill a long history',
    steps: Array.from({ length: LONG_HISTORY_STEPS }, (_, i) => ({
      tool: 'todo_write',
      args: { todos: [{ id: '1', text: `Step ${String(i + 1)} of ${String(LONG_HISTORY_STEPS)}`, status: 'in_progress' }] },
    })),
    finalText: `[Mock] ${LONG_HISTORY_DONE}\n`,
  };
}

/**
 * A run that writes its todo list once and never again, for the thirty-odd
 * steps it takes the server to stop asking and make it update the list. The
 * same list as TODO_STALE_PROMPT's; the update is the mock's own, one item on.
 */
export const TODO_IGNORED_PROMPT = 'Write a list and never look at it again.';

export function todoIgnoredScenario(): { match: string; steps: unknown[]; finalText: string } {
  const todos = [
    { id: '1', text: 'Schema', status: 'completed' },
    { id: '2', text: 'Routes', status: 'in_progress' },
    { id: '3', text: 'Client', status: 'pending' },
  ];
  return {
    match: 'write a list and never look at it again',
    steps: [
      { tool: 'todo_write', args: { todos } },
      ...Array.from({ length: 33 }, (_, i) => ({ tool: 'web_fetch', args: { url: `http://127.0.0.1:1/ignored-${String(i)}` } })),
    ],
    finalText: '[Mock] Finished without the list.\n',
  };
}
