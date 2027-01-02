/**
 * App-level steps shared by every spec, expressed in the product's own terms
 * ("sign in", "send a message") rather than in clicks. Specs read as behaviour;
 * anything platform- or layout-specific is absorbed here.
 */
import { browser } from '@wdio/globals';
import { byTestId, closeKeyboard, isVisible, platform, scrollTo, tap, tapMenuItem, typeInto, waitForAbsent, waitForGone, waitForTextIn, waitForVisible } from './selectors.ts';
import { adminCreds, apiToken, type Credentials } from './auth.ts';
import { adminApi } from './hostModels.ts';
import path from 'node:path';
import { BASE_URL, MOCK_MCP_HTTP_TOKEN, mockMcpHttpUrl, SANDBOX_HOST_MODE } from '../../scripts/standup.ts';
import { rmSync } from 'node:fs';
import { selfContainedDataDir } from '../../scripts/electron-env.ts';

/** Text the mock inference provider echoes back for a plain chat turn. */
export function mockEcho(prompt: string): string {
  return `[Mock] Echo: ${prompt}`;
}

/** Prefix of the mock's post-tool wrap-up, after a tool call has run. */
export const MOCK_TOOL_DONE = '[Mock] Done. The tool returned:';

/**
 * A prompt the mock provider answers with an fs_write tool call. fs_write
 * requires approval in manual mode, which is what makes it the lever for
 * exercising the permission flow. See apps/server/src/inference/provider.ts.
 */
export const TOOL_PROMPT = 'write a file called notes';

/**
 * A prompt the mock provider deliberately takes several seconds to answer.
 *
 * The run queue only shows itself when two runs overlap, and every other mock
 * response lands in milliseconds — so a spec that wants to *see* a queue has
 * to be able to ask for a slow one rather than race the harness against
 * itself. See MOCK_SLOW_MATCH in apps/server/src/inference/provider.ts.
 */
export const SLOW_PROMPT = 'take your time and think about this';

/**
 * A slow prompt for which the mock also reports prompt-evaluation progress,
 * the way llama.cpp does with `return_progress`. Separate from SLOW_PROMPT so
 * the specs using that one keep seeing the estimate-only path. See
 * MOCK_PROGRESS_MATCH in apps/server/src/inference/provider.ts.
 */
export const PROGRESS_PROMPT = 'take a while and report your progress';

/**
 * Matches the `scenarios.json` fixture's bugfix scenario: run the tests (they
 * fail on the fixture's real off-by-one), fix it for real with `fs_edit`, and
 * rerun them (they pass) — three genuine tool calls in one turn, driven by
 * the mock scenario engine rather than a single trigger. See
 * apps/e2e/fixtures/scenarios.json and apps/server/src/inference/mock-scenarios.ts.
 */
export const BUGFIX_SCENARIO_PROMPT = 'The tests are failing — please find and fix the bug, then confirm they pass.';

/** Substring of the bugfix scenario's own wrap-up text, once all three of its
 * steps have run. */
export const BUGFIX_SCENARIO_DONE = 'node --test now passes';

/**
 * Matches the `scenarios.json` fixture's new-project scenario: three real
 * `fs_write` calls (a package.json, a source file, a passing test for it)
 * followed by a `bash` call that actually runs `node --test` — a scratch
 * workspace with no repo, built from nothing by the scenario itself.
 */
export const NEW_PROJECT_SCENARIO_PROMPT = 'Create a new project with three files, then run its tests.';

/** Substring of the new-project scenario's wrap-up text, once its four steps
 * have run. */
export const NEW_PROJECT_SCENARIO_DONE = 'node --test passes';

/**
 * Prompts for the `scenarios.json` fixture's progress-review drills. The mock
 * reviewer answers from keywords in the task it is shown
 * (apps/server/src/inference/provider.ts): `review-stuck` is stuck,
 * `review-linger` takes twelve seconds before saying progressing, anything
 * else is progressing at once. Every drill is `todo_write` steps, which need no
 * sandbox and no approval on either surface.
 */
export const REVIEW_STEADY_PROMPT = 'Work steadily through the review drill.';
export const REVIEW_STEADY_DONE = 'Worked through it steadily';
export const REVIEW_STUCK_PROMPT = 'review-stuck: circle the review drill until told otherwise.';
/** A drill the mock's reviewer redirects at every review and never stops: a run
 * that gets there in the end. */
export const REVIEW_WANDERS_PROMPT = 'review-wanders: work through the review drill.';
export const REVIEW_WANDERS_DONE = 'It got there in the end';
/** A drill the mock's reviewer calls finished at every review: a run that has
 * its answer and keeps rechecking it. */
export const REVIEW_FINISHED_PROMPT = 'review-finished: recheck the review drill until told otherwise.';
/** The stuck drill for a model that never answers: told to answer, the mock
 * only thinks ("think it over"), with thinking switched off too ("whatever
 * you are told"). */
export const REVIEW_NEVER_ANSWERS_PROMPT = 'review-stuck: circle the review drill until told otherwise, then think it over whatever you are told.';
/** The same for a model whose thinking has no off switch ("at any level"): the
 * backend ends its thinking at the budget it is given, and it answers. */
export const REVIEW_THINKS_AT_ANY_LEVEL_PROMPT = 'review-stuck: circle the review drill until told otherwise, then think it over at any level.';
/** The same for a model whose first answer is a tool call written out as text:
 * asked once more, it answers in words. */
export const REVIEW_WRITES_CALL_PROMPT = 'review-stuck: circle the review drill until told otherwise, then write the call out as text once.';
/** What the mock's thinking is made of: never to be read in a note. */
export const MOCK_THOUGHT_TEXT = 'weighing it once more';
/** The same drill at eight seconds a step ("take your time"), for a review
 * that only the clock can make due. */
export const REVIEW_STUCK_SLOW_PROMPT = 'review-stuck: circle the review drill until told otherwise, and take your time over each step.';
export const REVIEW_LINGER_PROMPT = 'review-linger: take the slow review drill.';
export const REVIEW_LINGER_DONE = 'The slow review drill finished';
/** The same drill with every step slow too ("take your time": eight seconds a
 * request), so a run reviewed beside it is still working while the review
 * lingers — at full speed it would finish, and drop the review, in a second. */
export const REVIEW_LINGER_SLOW_PROMPT = 'review-linger: take the slow review drill, and take your time over each step.';
/** Matches the scenario that writes `big.txt`, reads it three times, changes
 * its first line, reads it again, and reads a part of it twice. */
export const REPEAT_READ_PROMPT = 'Read the same file over and over.';
export const REPEAT_READ_DONE = 'Read it enough';
/** `repeat-read.spec.ts`: a read of more than the output cap lets through. */
export const WIDE_READ_PROMPT = 'Read a file wider than one read.';
/** One `todo_write` the mock takes eight seconds to write, a character at a
 * time as a slow model writes a long file. */
export const LONG_CALL_PROMPT = 'Write the long call out slowly.';
export const LONG_CALL_DONE = 'The long call is written';
/** An agent run whose one sub-agent gets stuck; the parent's own wrap-up. */
export const REVIEW_SUBAGENT_PROMPT = 'Delegate a stuck investigation.';
export const REVIEW_SUBAGENT_DONE = 'Parent finished after the report';
/** The same, but the sub-agent goes round in its answer until it is told. */
export const REVIEW_ROUND_SUBAGENT_PROMPT = 'Delegate an investigation that talks in circles.';
export const REVIEW_ROUND_SUBAGENT_DONE = 'Parent got its report in the end';
/** The same, but the sub-agent's model goes away while it answers. */
export const REVIEW_DROPPED_SUBAGENT_PROMPT = 'Delegate an investigation that drops out.';
export const REVIEW_DROPPED_SUBAGENT_DONE = 'Parent carried on without it';
/** What the mock had thought by then. */
export const REVIEW_DROPPED_THOUGHT = 'The drill logs end at step six.';

/** What the mock answers with once it is told to stop using tools — the
 * evidence that "answer now" really did send `tool_choice: "none"`. */
export const ANSWER_NOW_TEXT = 'Answering now without tools';

/** How a progress note starts in the thread (apps/mobile/lib/progressReview.ts). */
export const PROGRESS_NOTE_TEXT = 'Progress check:';

/** A prompt the mock provider answers with a `bash` tool call — the probe
 * used to check that a sandbox actually executes, in whichever mode is
 * currently configured (container or host). See MOCK_TOOL_TRIGGERS in
 * apps/server/src/inference/provider.ts. */
/** Calls `get_me` on a user's own HTTP MCP server with the slug `httpmock`
 * (the harness's mock, `mockMcpHttpUrl`) — see MOCK_TOOL_TRIGGERS. The mock
 * answers with this login only when the server's own secret reached it. */
export const HTTP_MCP_PROMPT = 'http mcp who am i';
export const HTTP_MCP_LOGIN = 'e2e-bot';

export const BASH_PROMPT = 'run a bash command';

/** Substring of the bash trigger's stdout, echoed back inside the mock's
 * `[Mock] Done. The tool returned: …` wrap-up once the tool call resolves.
 *
 * **Not sufficient on its own to prove the tool ran.** It is also part of the
 * command the tool-call card displays (`echo hello from the sandbox`), which
 * is on screen from the moment approval is *requested* — so a wait for this
 * alone can pass while the run is still sitting at the permission bar. Wait
 * for {@link MOCK_TOOL_DONE} first; that text exists only after a tool result
 * comes back. */
export const MOCK_BASH_OUTPUT = 'hello from the sandbox';

/** Waits for a tool call to have actually executed, then for its output.
 * The ordering is the point — see MOCK_BASH_OUTPUT. */
export async function waitForToolResult(output: string): Promise<void> {
  await waitForTextIn('chat.messageList', MOCK_TOOL_DONE);
  await waitForTextIn('chat.messageList', output);
}

/**
 * The sidebar is permanently visible on wide layouts and a slide-over
 * everywhere else, so reaching a nav item means "open it first, but only if it
 * isn't already there". Deciding from what's actually on screen keeps this
 * working on a phone, a tablet and a desktop window without per-platform config.
 */
export async function openSidebar(): Promise<void> {
  // The settings panel covers the whole shell, the pinned sidebar included,
  // and WebDriver still calls a covered element displayed: close it first.
  await closeSettingsPanel();
  // Retry loop rather than a single tap: right after a navigation the screen
  // may still be animating, and a tap that lands mid-transition is silently
  // swallowed (seen on iOS immediately after sign-up). Re-checking before
  // each tap keeps this idempotent — if the drawer opened meanwhile, no
  // second tap fires to toggle it shut.
  await browser.waitUntil(
    async () => {
      if (await byTestId('sidebar.signOut').isDisplayed()) return true;
      // Bounded, and allowed to miss. On a wide layout the sidebar is pinned
      // and `shell.menuButton` is never rendered at all, so this loop's only
      // real exit is the check above — and `tap`'s own wait is the config's
      // 20s, which is the whole outer budget. One attempt therefore consumed
      // every retry, and the helper failed with "menuButton still not
      // displayed" whenever the first check ran a moment too early: right
      // after a `browser.refresh()`, which is where a spec reading a thread
      // back from history uses it. Letting the tap miss keeps re-checking for the pinned
      // sidebar instead of committing to a button that will never appear.
      const menu = byTestId('shell.menuButton');
      const tapped = await menu
        .waitForDisplayed({ timeout: 2000 })
        .then(async () => {
          await menu.click();
          return true;
        }, () => false);
      if (!tapped) return false;
      return await byTestId('sidebar.signOut')
        .waitForDisplayed({ timeout: 3000 })
        .then(() => true, () => false);
    },
    { timeout: 20_000, interval: 250, timeoutMsg: 'sidebar did not open' },
  );
}

/** Opens the settings panel from the sidebar, on its menu — navigate on
 * from there. */
export async function openSettings(): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  await waitForVisible('settings.section.account');
}

/**
 * Closes the settings panel if it is open, from its menu or from any page in
 * it. A page carries its own Close (`settings.page.close`); the menu, kept
 * mounted but hidden under a page, carries `settings.close`.
 */
export async function closeSettingsPanel(): Promise<void> {
  if (!(await isVisible('settings.panel').catch(() => false))) return;
  if (await isVisible('settings.page.close').catch(() => false)) await tap('settings.page.close');
  else await tap('settings.close');
  await waitForAbsent('settings.panel');
}

/**
 * Brings a row below the settings modal's fold into view on native, where an
 * element off screen cannot be typed into (web needs nothing). A touch drag in
 * the middle of the window, where the centred modal is, repeated until the row
 * shows — not UiScrollable or XCUITest's scroll-to, which pick the first
 * scrollable they find, and that can be the screen's own list behind the modal.
 */
export async function revealInSettings(id: string): Promise<void> {
  const p = platform();
  if (p === 'web' || p === 'electron') return;
  const { width, height } = await browser.getWindowSize();
  const x = Math.round(width / 2);
  for (let i = 0; i < 6 && !(await isVisible(id)); i++) {
    await browser
      .action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x, y: Math.round(height * 0.62) })
      .down()
      .move({ x, y: Math.round(height * 0.38), duration: 400 })
      .up()
      .perform();
  }
}

/**
 * Waits for the authenticated shell to be usable.
 *
 * Not simply `composer.input`: a user whose only conversation is shared
 * read-only gets `composer.readOnly` in its place, so keying on the input
 * alone would hang for exactly the user the sharing spec signs in. Either
 * element means the app is past login and has rendered a conversation.
 */
export async function waitForComposerReady(timeout = 20_000): Promise<void> {
  await browser.waitUntil(
    async () => (await isVisible('composer.input')) || (await isVisible('composer.readOnly')),
    {
      timeout,
      interval: 300,
      timeoutMsg: `neither composer.input nor composer.readOnly appeared within ${String(timeout)}ms`,
    },
  );
}

export async function signUp(creds: Credentials): Promise<void> {
  await waitForVisible('login.submit');
  await tap('login.toggleMode'); // sign-in is the default mode
  await waitForVisible('login.name');
  await typeInto('login.name', creds.name);
  await typeInto('login.email', creds.email);
  await typeInto('login.password', creds.password);
  await tap('login.submit');
  await waitForComposerReady();
  await dismissIosSavePasswordPrompt();
}

export async function signIn(creds: Credentials): Promise<void> {
  await waitForVisible('login.submit');
  await typeInto('login.email', creds.email);
  await typeInto('login.password', creds.password);
  await tap('login.submit');
  await waitForComposerReady();
  await dismissIosSavePasswordPrompt();
}

/**
 * iOS 26's Passwords app raises a "Save Password?" sheet over the app right
 * after a credential submit (the login fields are `textContentType="password"`,
 * which is correct for real users). It is not a UIAlertController, so
 * `autoDismissAlerts` never sees it, and the next tap the spec makes lands on
 * the sheet instead of the app — the composer's attach sheet "never opened"
 * for exactly this reason on the first iOS 26 run. Only iOS 26+ raises it
 * (iOS 17 simulators never do), so this is conditional.
 */
async function dismissIosSavePasswordPrompt(): Promise<void> {
  if (platform() !== 'ios') return;
  // The sheet is raised with the credential submit, and waitForComposerReady
  // has already absorbed that latency, so a short wait is enough — and it is
  // the price paid on every sign-in where the sheet does *not* appear.
  const notNow = $('~Not Now');
  const appeared = await notNow.waitForExist({ timeout: 1_500 }).catch(() => false);
  if (appeared) {
    await notNow.click();
    await browser.pause(300);
  }
}

/**
 * The change-password form, on either screen that renders it — Account, or
 * the forced change after a reset (same component, same testIDs).
 */
export async function fillChangePassword(current: string, next: string, confirm = next): Promise<void> {
  await typeInto('account.password.current', current);
  await typeInto('account.password.new', next);
  await typeInto('account.password.confirm', confirm);
  await tap('account.password.submit');
}

/** Submits the login form without waiting for the composer, for the cases
 * where signing in is expected to fail or to land somewhere else. */
export async function submitLogin(email: string, password: string): Promise<void> {
  await waitForVisible('login.submit');
  await typeInto('login.email', email);
  await typeInto('login.password', password);
  await tap('login.submit');
}

export async function signOut(): Promise<void> {
  await openSidebar();
  await tap('sidebar.signOut');
  await waitForVisible('login.submit');
}

export async function sendMessage(text: string): Promise<void> {
  await typeInto('composer.input', text);
  await tap('composer.send');
}

/** Sends a prompt and waits for the reply to land in the message list. */
export async function sendAndAwaitReply(prompt: string, expected: string): Promise<void> {
  await sendMessage(prompt);
  await waitForTextIn('chat.messageList', expected);
}

/** What proves each surface has actually arrived. Chat and Agent both open on
 * a composer; Routines is a list and has never rendered one, so waiting for
 * `composer.input` there timed out rather than landing. */
const SURFACE_ANCHOR = {
  chat: 'composer.input',
  agent: 'composer.input',
  routines: 'routines.new',
  stats: 'composer.input',
  // No composer either: the admin screen opens on its tab switch.
  admin: 'admin.tab.conversations',
} as const;

export async function goToSurface(surface: keyof typeof SURFACE_ANCHOR): Promise<void> {
  await openSidebar();
  await tap(`sidebar.nav.${surface}`);
  await waitForVisible(SURFACE_ANCHOR[surface]);
}

/**
 * Reveals the thread list, on any layout.
 *
 * It is pinned open only at >=1024px; narrower, it is an overlay behind a
 * per-surface toggle — so reaching into it directly works on a desktop
 * browser and times out on a phone. Mirrors openSidebar()'s approach of
 * deciding from what is actually on screen rather than from a breakpoint the
 * spec would have to know.
 */
export async function openThreadList(surface: 'chat' | 'agent' | 'routineChat' = 'chat'): Promise<void> {
  // A routine's list has no new-chat button — its runs are what make its
  // chats — so the corner holds Run now instead, and that is what says the
  // list is open there.
  const anchor = surface === 'routineChat' ? 'threadList.runNow' : 'threadList.newChat';
  if (await byTestId(anchor).isDisplayed().catch(() => false)) return;
  await tap(`${surface}.threadList.toggle`);
  await waitForVisible(anchor);
}

/** Starts a new thread on the given surface, on any layout. */
export async function startNewThread(surface: 'chat' | 'agent' = 'chat'): Promise<void> {
  await openThreadList(surface);
  await tap('threadList.newChat');
}

/** Back-compat alias — the agent specs read better with the surface in the name. */
export async function startNewAgentRun(): Promise<void> {
  await startNewThread('agent');
}

/**
 * Selects an existing thread by its server conversation id.
 *
 * By id, not by list position: the id is the list's own React key, so this
 * survives reordering (the list is most-recent-first, and sending anything
 * reorders it) in a way an index never could.
 */
export async function selectThread(
  conversationId: string,
  surface: 'chat' | 'agent' = 'chat',
): Promise<void> {
  await openThreadList(surface);
  await tap(`threadList.item.${conversationId}`);
}

/** The signed-in user's conversations, newest first — straight from the API,
 * for specs that need a real conversation id to select or assert against. */
export async function listConversations(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<{ id: string; title: string; kind?: 'chat' | 'agent' }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] listing conversations failed (${String(res.status)})`);
  // `kind` is on the wire already; typed here so a spec can tell an agent run
  // from a chat thread without matching on titles. Optional because rows
  // predating the column don't carry one.
  return (await res.json()) as { id: string; title: string; kind?: 'chat' | 'agent' }[];
}

/** Creates empty chat conversations through the API, in order, and returns
 * their ids: for specs that need a list longer than the screen. */
export async function createChats(
  creds: Pick<Credentials, 'email' | 'password'>,
  titles: string[],
): Promise<string[]> {
  const token = await apiToken(creds);
  const ids: string[] = [];
  for (const title of titles) {
    const res = await fetch(`${BASE_URL}/v1/conversations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title, kind: 'chat' }),
    });
    if (!res.ok) throw new Error(`[e2e] creating a conversation failed (${String(res.status)})`);
    ids.push(((await res.json()) as { id: string }).id);
  }
  return ids;
}

/** One conversation as the API returns it: the fields a spec reads. */
export async function getConversation(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<{ id: string; permissionMode?: 'planning' | 'manual' | 'auto' | null; active_run?: boolean }> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] reading the conversation failed (${String(res.status)})`);
  return (await res.json()) as { id: string; permissionMode?: 'planning' | 'manual' | 'auto' | null; active_run?: boolean };
}

// ── Routines ──────────────────────────────────────────────
//
// Seeded through the API rather than the UI wherever the spec is about
// something *else* — and on iOS, where the create form is a Modal overlay
// XCUITest cannot resolve testIDs inside (see delete-conversation.spec.ts).

export interface E2ERoutine {
  id: string;
  name: string;
  cron: string;
  prompt: string;
  model: string | null;
  permissionMode?: 'manual' | 'auto';
}

async function routineFetch(
  creds: Pick<Credentials, 'email' | 'password'>,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init?.body ? { 'content-type': 'application/json' } : {}) },
  });
  if (!res.ok) {
    throw new Error(`[e2e] ${init?.method ?? 'GET'} ${path} failed (${String(res.status)}): ${await res.text()}`);
  }
  return res.json();
}

export async function createRoutine(
  creds: Pick<Credentials, 'email' | 'password'>,
  input: { name: string; cron?: string; prompt: string; model?: string | null; permissionMode?: 'manual' | 'auto' },
): Promise<E2ERoutine> {
  return (await routineFetch(creds, '/v1/routines', {
    method: 'POST',
    // 04:00 on the 1st of January: valid, and far enough off that nothing
    // fires during a run — a spec that wants one starts it itself.
    body: JSON.stringify({ cron: '0 4 1 1 *', ...input }),
  })) as E2ERoutine;
}

export async function listRoutines(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<E2ERoutine[]> {
  return (await routineFetch(creds, '/v1/routines')) as E2ERoutine[];
}

/** Starts a run and returns it — the row comes back `running`, so a caller
 * that wants the answer follows with `waitForRunDone`. */
export async function runRoutine(
  creds: Pick<Credentials, 'email' | 'password'>,
  id: string,
): Promise<{ id: string; conversationId: string; status: string }> {
  return (await routineFetch(creds, `/v1/routines/${id}/run`, { method: 'POST' })) as {
    id: string;
    conversationId: string;
    status: string;
  };
}

export async function listRoutineConversations(
  creds: Pick<Credentials, 'email' | 'password'>,
  id: string,
): Promise<{ id: string; title: string; run: { status: string } }[]> {
  return (await routineFetch(creds, `/v1/routines/${id}/conversations`)) as {
    id: string;
    title: string;
    run: { status: string };
  }[];
}

/** The ids of a conversation's summary messages (compaction cards), in the
 * API's order, whatever their status — for a card's id-qualified testIDs. */
export async function summaryMessageIds(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<string[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] GET messages failed (${String(res.status)})`);
  const body = (await res.json()) as { messages: { id: string; authorType: string }[] };
  return body.messages.filter((m) => m.authorType === 'summary').map((m) => m.id);
}

/** The model each assistant message was answered on — how a spec proves a
 * routine ran on the model it was given and not on something else. */
export async function assistantModels(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<string[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] GET messages failed (${String(res.status)})`);
  const body = (await res.json()) as { messages: { authorType: string; model: string | null }[] };
  return body.messages.filter((m) => m.authorType === 'assistant').map((m) => m.model ?? '');
}

/**
 * The text of every message in a conversation, straight from the API.
 *
 * For assertions about *where a message landed*, which the screen cannot
 * settle: a misrouted message renders perfectly well in the thread it was
 * wrongly written to (#117).
 */
export async function getMessageTexts(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<string[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] getting messages failed (${String(res.status)})`);
  const body = (await res.json()) as { messages: { content: { kind: string; text?: string }[] }[] };
  return body.messages.flatMap((m) =>
    m.content.filter((b) => b.kind === 'text').map((b) => b.text ?? ''),
  );
}

/**
 * The tool results a conversation has *stored*, straight from the API.
 *
 * Deliberately not "what the card shows": a call's verdict rides the live
 * stream as an event, so a spec watching only the rendered card during a run
 * cannot tell a verdict that was persisted from one that was merely
 * broadcast. These are the blocks a reopened thread is rebuilt from, and
 * `ok` was absent from them until failures started surviving a reload.
 */
export async function getToolResults(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<{ call_id: string; output: string; ok?: boolean; todo_reminder?: string; permission?: { by: string; rule?: string; reason?: string; answer?: string; outcome?: string; model?: string; risk?: string } }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] getting tool results failed (${String(res.status)})`);
  const body = (await res.json()) as {
    messages: {
      content: {
        kind: string;
        call_id?: string;
        output?: string;
        ok?: boolean;
        todo_reminder?: string;
        permission?: { by: string; rule?: string; reason?: string; answer?: string; outcome?: string; model?: string; risk?: string };
      }[];
    }[];
  };
  return body.messages.flatMap((m) =>
    m.content
      .filter((b) => b.kind === 'tool_result')
      .map((b) => ({ call_id: b.call_id ?? '', output: b.output ?? '', ok: b.ok, ...(b.todo_reminder ? { todo_reminder: b.todo_reminder } : {}), ...(b.permission ? { permission: b.permission } : {}) })),
  );
}

/**
 * The tool calls a conversation has stored, with their arguments. A call is
 * saved with its turn, before it runs — so this names a call that is still
 * waiting for approval, whose id a card's testID carries and a spec cannot
 * know in advance.
 */
export async function getToolCalls(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<{ call_id: string; tool: string; args: Record<string, unknown> }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] getting tool calls failed (${String(res.status)})`);
  const body = (await res.json()) as {
    messages: { content: { kind: string; call_id?: string; tool?: string; args?: Record<string, unknown> }[] }[];
  };
  return body.messages.flatMap((m) =>
    m.content
      .filter((b) => b.kind === 'tool_call')
      .map((b) => ({ call_id: b.call_id ?? '', tool: b.tool ?? '', args: b.args ?? {} })),
  );
}

// ── Sub-agents ────────────────────────────────────────────

/** One sub-agent call in one assistant message: a child of seven requests, each
 * taking fourteen seconds, with a tool call between them (a scenario of its own,
 * matched on the child's task) — so it is still running, with a measured context
 * and speed, long enough to look at. At the mock's usual eight, a slow Android
 * emulator, which takes seconds over each lookup, got there as it ended. */
export const SLOW_SUBAGENT_PROMPT = 'Please delegate the slow investigation.';
export const SLOW_SUBAGENT_NAME = 'Investigate slowly';
/** Two sub-agent calls in one message: one that answers at once, and the slow
 * one above. What the Sub-agents list needs to show both of its sections. */
export const TWO_SUBAGENTS_PROMPT = 'Please delegate two tasks at once.';
export const QUICK_SUBAGENT_NAME = 'Quick lookup';
export const LONG_SUBAGENT_NAME = 'Long survey';
/** A sub-agent whose task makes it write a file — which asks first in manual
 * mode. The mock's own trigger: the text after the colon is the child's task. */
export const APPROVAL_SUBAGENT_PROMPT = 'Use a sub-agent: write a file called notes';
export const MOCK_SUBAGENT_NAME = 'Mock sub-task';
/** One todo_write with three items (one done, one in progress), then eleven
 * tool calls that never touch the list: the eleventh result carries the
 * server's stale-list reminder. `web_fetch` to loopback is refused at once by
 * the SSRF guard, so it needs no sandbox and no network. */
export const TODO_STALE_PROMPT = 'Please write the list once, then work.';
/** Two sub-agent calls, slow one first: with one slot the quick one waits in
 * the queue for the whole of the slow one's run (seven requests of fourteen
 * seconds), which is what a queued card's counter needs to be seen. The quick
 * one then takes one such request itself: answered at once,
 * its "Running" lasted a fraction of a second, too short to look at. */
export const QUEUED_SUBAGENT_PROMPT = 'Please delegate a slow task, then a quick one.';
export const QUEUED_SUBAGENT_NAME = 'Quick answer';
/** A turn of seven requests, each taking the mock's eight seconds: long
 * enough that the run's age and the newest message's cannot be mistaken. */
export const LONG_TURN_PROMPT = 'Please take your time and survey in passes.';

export interface E2ESubAgent {
  conversation_id: string;
  /** Absent on a sub-agent; `check` is a permission check of one call. */
  role?: 'check';
  stream_id: string;
  call_id: string;
  description: string;
  model: string;
  status: 'running' | 'complete' | 'error' | 'cancelled';
  /** On the server's clock. */
  started_at: number;
  /** When it got an inference slot, on the server's clock. */
  admitted_at?: number;
  ended_at?: number;
}

/**
 * Sends `prompt` from the agent screen and returns the run it opened.
 *
 * By difference, not "the newest": the list is read over the API, and asked a
 * moment too early its newest row is still the *previous* case's run — which
 * then has none of the sub-agents the case goes on to wait for, or (worse)
 * already holds the very result the case is about to assert on.
 */
export async function sendInNewRun(
  creds: Pick<Credentials, 'email' | 'password'>,
  prompt: string,
  kind: 'agent' | 'chat' = 'agent',
): Promise<string> {
  const before = new Set((await listConversations(creds)).map((c) => c.id));
  await sendMessage(prompt);
  let id = '';
  await browser.waitUntil(
    async () => {
      const made = (await listConversations(creds)).find((c) => c.kind === kind && !before.has(c.id));
      id = made ? made.id : '';
      return id !== '';
    },
    { timeout: 20_000, timeoutMsg: `the new ${kind} never appeared in the conversation list` },
  );
  await closeThreadKeyboard();
  return id;
}

/**
 * On an iPhone the keyboard stays up after a send and leaves the thread a
 * sliver above it, with a card scrolled out of it — and XCUITest reports an
 * off-screen element as not displayed. A tap on the list closes the keyboard
 * (the list does not keep it open for taps), and a panel that tap opened by
 * landing on a card is closed again.
 */
export async function closeThreadKeyboard(): Promise<void> {
  if (platform() !== 'ios' || !(await browser.isKeyboardShown().catch(() => false))) return;
  const list = byTestId('chat.messageList');
  // Best effort. With an approval bar up as well the list has no room at
  // all and is not there to tap — and the bar itself is above the keyboard.
  const there = await list.waitForExist({ timeout: 5_000 }).then(() => true, () => false);
  if (!there) return;
  await list.click().catch(() => undefined);
  // The tap lands in the middle of the sliver of list above the keyboard,
  // which can be a card by then (a fast run is reviewed, or starts its
  // sub-agent, within a second of the send): that opens the card's panel over
  // the thread. Closed again, so the thread is what the spec goes on to read.
  await browser.pause(400);
  for (const close of ['review.close', 'subagent.close']) {
    if (await isVisible(close).catch(() => false)) {
      await tap(close);
      await waitForAbsent(close);
    }
  }
}

/**
 * Brings something further back in the open thread onto the screen: a card a
 * run has since written past. `scrollTo` cannot on a phone: its drags start a
 * quarter of the way down the screen, which on the agent surface is the run's
 * header, not the list. These stay inside the list, and move towards older
 * messages only (the list opens on its newest).
 */
export async function scrollThreadBackTo(id: string, timeout = 20_000): Promise<void> {
  const p = platform();
  if (p === 'web' || p === 'electron') {
    await scrollTo(id, timeout);
    return;
  }
  const { width, height } = await browser.getWindowSize();
  for (let i = 0; i < 20; i++) {
    if (await isVisible(id).catch(() => false)) return;
    await browser
      .action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x: Math.round(width / 2), y: Math.round(height * 0.4) })
      .down()
      .pause(100)
      .move({ duration: 400, x: Math.round(width / 2), y: Math.round(height * 0.62) })
      .up()
      .perform();
    await browser.pause(400);
  }
  await byTestId(id).waitForDisplayed({ timeout });
}

/**
 * The seconds an elapsed label shows: "12.3s" or "4m 05s". NaN for anything
 * else, so a comparison against it fails rather than passing on a label that
 * merely contains an "s".
 */
export function elapsedSeconds(label: string): number {
  const match = /^\s*(?:(\d+)m\s*)?(\d+(?:\.\d+)?)s\s*$/.exec(label);
  if (!match) return Number.NaN;
  const minutes = (match[1] as string | undefined) ? Number(match[1]) : 0;
  return minutes * 60 + Number(match[2]);
}

/** Opens the list of the agent thread's sub-agents and checks. */
export async function openSubAgentList(): Promise<void> {
  // Twice, as in subagents.spec.ts: an iPhone's keyboard takes the first tap.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await isVisible('agent.header.subAgents').catch(() => false))) await tap('agent.header.menu');
    await browser.pause(platform() === 'ios' ? 1_000 : 0);
    await tap('agent.header.subAgents');
    if (await byTestId('subagent.list.panel').waitForDisplayed({ timeout: 5_000 }).then(() => true, () => false)) return;
  }
  await waitForVisible('subagent.list.panel');
}

/**
 * A thread's sub-agents, from the API.
 *
 * A card's testID carries the call id that started it, which the model chose
 * and a spec cannot know in advance — so it is read from here, the same record
 * the app itself reads after a reload.
 */
export async function listSubAgents(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<E2ESubAgent[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/subagents`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] listing sub-agents failed (${String(res.status)})`);
  return ((await res.json()) as { subagents: E2ESubAgent[] }).subagents;
}

/** A progress review as the API lists it: what its card is drawn from. */
export interface E2ERunReview {
  id: string;
  step: number;
  verdict?: string | null;
  action?: string;
  mode: string | null;
  trigger: string;
}

/**
 * Waits until the conversation has `count` recorded progress reviews and
 * returns them in thread order.
 *
 * A card's testID carries its review's id, which a spec cannot know in
 * advance — so it is read from here, the record the app itself reads after a
 * reload. A sub-agent's are listed under its own conversation id.
 */
export async function waitForRunReviews(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
  count: number,
  timeoutMs = 30_000,
): Promise<E2ERunReview[]> {
  const token = await apiToken(creds);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/reviews`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`[e2e] listing progress reviews failed (${String(res.status)})`);
    const list = ((await res.json()) as { reviews: E2ERunReview[] }).reviews;
    if (list.length >= count) return list;
    if (Date.now() > deadline) {
      throw new Error(`[e2e] ${conversationId} had ${String(list.length)} progress review(s), wanted ${String(count)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** Waits until the thread has `count` sub-agents and returns them, oldest
 * first — the order their calls were made in. */
export async function waitForSubAgents(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
  count: number,
  timeoutMs = 30_000,
): Promise<E2ESubAgent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = await listSubAgents(creds, conversationId);
    if (list.length >= count) return [...list].reverse();
    if (Date.now() > deadline) {
      throw new Error(`[e2e] ${conversationId} had ${String(list.length)} sub-agent(s), wanted ${String(count)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Opens Settings and navigates to the Agent Sandbox screen, for admin and
 * non-admin sessions alike — the screen itself branches on role. */
export async function openSandboxSettings(): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  // Below the Settings modal's fold on a phone once the list grew past it.
  await scrollTo('settings.nav.sandbox');
  await tap('settings.nav.sandbox');
  await waitForVisible('sandbox.status');
}

/** Opens Settings and navigates to the admin-only Server Settings screen:
 * what applies to every conversation (the run queue, auto mode's permission
 * check). */
export async function openServerSettings(): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  await scrollTo('settings.nav.server');
  await tap('settings.nav.server');
  await waitForVisible('server.screen');
}

/** Selects a sandbox mode from the Agent Sandbox screen (caller must already
 * be there — see openSandboxSettings()), confirming host mode's warning
 * dialog when that's the target. Waits for the status card to reflect it,
 * which is also the proof the change round-tripped through the server. */
export async function setSandboxMode(mode: 'container' | 'host' | 'off'): Promise<void> {
  await tap(`sandbox.mode.${mode}`);
  if (mode === 'host') {
    await waitForVisible('sandbox.hostWarning.confirm');
    await tap('sandbox.hostWarning.confirm');
  }
  await waitForTextIn('sandbox.status', `(${mode})`);
}

/** Patches sandbox settings straight through the admin API. The UI has no
 * control for a one-second idle window (deliberately — the picker offers hours),
 * so a spec that needs to *observe* a pause has to ask for one this way. */
export async function patchSandboxSettings(patch: Record<string, unknown>): Promise<void> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/settings/sandbox`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    throw new Error(`[e2e] sandbox settings patch failed (${String(res.status)}): ${await res.text()}`);
  }
}

/**
 * Patches a user's own prefs straight through the API.
 *
 * A spec that wants to *see* a progress review cannot wait for twenty real
 * tool calls — so the cadence it needs is set here rather than clicked. Per-user, so it takes that user's own
 * session rather than the admin's, unlike patchSandboxSettings above.
 */
/** `GET /v1/prefs` for `creds`: what the server holds, not what a screen shows. */
export async function getPrefsViaApi(creds: Pick<Credentials, 'email' | 'password'>): Promise<Record<string, unknown>> {
  const res = await fetch(`${BASE_URL}/v1/prefs`, { headers: { authorization: `Bearer ${await apiToken(creds)}` } });
  if (!res.ok) throw new Error(`[e2e] reading prefs failed (${String(res.status)})`);
  return (await res.json()) as Record<string, unknown>;
}

export async function patchPrefs(
  creds: Pick<Credentials, 'email' | 'password'>,
  patch: Record<string, unknown>,
): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/prefs`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    throw new Error(`[e2e] prefs patch failed (${String(res.status)}): ${await res.text()}`);
  }
}

/** Connects GitHub for `creds` straight through the API, with the token the
 * mock GitHub server accepts. For specs whose subject is what a connection
 * *enables*, not the connection screen itself (github-settings.spec.ts). */
export async function connectGithub(creds: Pick<Credentials, 'email' | 'password'>, token: string): Promise<void> {
  const session = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/github/connection`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error(`[e2e] connecting GitHub failed (${String(res.status)}): ${await res.text()}`);
}

/**
 * Sends a prompt from a second connection of the same user — the way another
 * device would — and returns the conversation it started.
 *
 * For specs about what one screen shows about a run it did not start: the
 * thread list's running badge (#282), a background compaction, a routine-like
 * send. `hostModels.replyFromElsewhere` is the same socket trick pinned to a
 * model; this one is about the conversation id it comes back with, and keeps
 * the run alive until `stop()` or the reply ends, whichever the caller wants.
 */
export async function sendOnSecondSocket(
  creds: Pick<Credentials, 'email' | 'password'>,
  prompt: string,
  surface: 'chat' | 'agent' = 'chat',
  /** Send into an existing conversation rather than opening a new one — the
   * shape a second device uses for a thread already on both lists. */
  conversationId?: string,
  /** The model reference to send to; the user's default when absent. */
  model?: string,
): Promise<{ conversationId: string; stop: () => void; close: () => void }> {
  const token = await apiToken(creds);
  const ws = new WebSocket(`${BASE_URL.replace(/^http/, 'ws')}/ws/${surface}?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => { resolve(); });
    ws.addEventListener('error', () => { reject(new Error('[e2e] second socket failed to open')); });
  });
  let streamId: string | null = null;
  const started = new Promise<string>((resolve, reject) => {
    ws.addEventListener('message', (m) => {
      try {
        const msg = JSON.parse(String(m.data)) as { type?: string; stream_id?: string; conversation_id?: string; error?: string };
        if (msg.type === 'turn.started' && msg.conversation_id) {
          // `turn.started` names the stream as well; holding it here (rather
          // than in a listener attached after the await, which would miss the
          // very frame that resolved it) is what makes `stop()` able to stop.
          if (msg.stream_id) streamId = msg.stream_id;
          resolve(msg.conversation_id);
        }
        if (msg.type === 'error') reject(new Error(`[e2e] second-socket send refused: ${String(msg.error)}`));
      } catch {
        // not JSON
      }
    });
    ws.addEventListener('close', () => { reject(new Error('[e2e] second socket closed before the send started')); });
  });
  ws.send(JSON.stringify(
    surface === 'chat'
      ? { type: 'chat.send', content: prompt, ...(conversationId ? { conversation_id: conversationId } : {}), ...(model ? { model } : {}) }
      : { type: 'agent.send', content: prompt, ...(conversationId ? { conversation_id: conversationId } : {}), ...(model ? { model } : {}) },
  ));
  const startedId = await started;
  return {
    conversationId: startedId,
    stop: () => {
      if (streamId) ws.send(JSON.stringify({ type: 'stream.stop', stream_id: streamId }));
    },
    close: () => { ws.close(); },
  };
}

/**
 * Polls until the conversation has no active run. The signal is the server's
 * own registry (`active_run` on GET /v1/conversations/:id), not a guess from
 * message statuses — and polled with plain fetch rather than a WebDriver loop,
 * for the reason real-model-build.spec.ts documents: a headless tab left idle
 * in a long waitUntil can stop answering.
 */
export async function waitForRunDone(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
  timeoutMs = 120_000,
): Promise<void> {
  const session = await apiToken(creds);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}`, {
      headers: { authorization: `Bearer ${session}` },
    });
    if (!res.ok) throw new Error(`[e2e] GET conversation failed (${String(res.status)})`);
    const row = (await res.json()) as { active_run?: boolean };
    if (row.active_run === false) return;
    if (Date.now() > deadline) throw new Error(`[e2e] run on ${conversationId} did not finish in ${String(timeoutMs)}ms`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/**
 * Confirms the workspace chooser on "Empty workspace" — the same scratch
 * workspace an implicit send already creates, but explicit and observable for
 * a spec that wants to assert the chooser itself works, not just infer scratch
 * from the absence of a repo.
 */
export async function chooseScratchWorkspace(): Promise<void> {
  await tap('agent.workspace.button');
  await waitForVisible('agent.workspace.dialog');
  await tap('agent.workspace.source.scratch');
  await tap('agent.workspace.confirm');
  // The modal is still mounted while its exit animation runs, and its
  // backdrop covers the screen for that window — so a tap issued straight
  // after confirm (the mode selector, in agent-new-project) could land on
  // the backdrop and be lost, which then presented as a four-minute scenario
  // timeout in manual mode. Its siblings wait on the pill; this waits on
  // the dialog itself. Queried afresh on each poll: under UiAutomator2 the
  // dialog found before it closed goes on reporting itself displayed.
  await waitForAbsent('agent.workspace.dialog', 60_000);
}

/**
 * Drives the workspace chooser on the agent screen to a GitHub repo. Assumes
 * no run is active (the pill is only a control before the first message) and
 * that GitHub is connected. Returns the branch name the chooser generated, so
 * the caller can assert the clone landed on it.
 */
export async function chooseGithubWorkspace(repoId: number, search?: string): Promise<string> {
  await tap('agent.workspace.button');
  await waitForVisible('agent.workspace.dialog');
  await tap('agent.workspace.source.github');
  // The repo list scrolls inside the dialog, and on a phone only the first
  // two or three rows fit — so a repo further down is found the way a person
  // finds it, by searching, rather than by scrolling a list whose length
  // depends on the fixture.
  if (search !== undefined) {
    await waitForVisible('agent.workspace.repoSearch');
    // On a phone the keyboard would then cover the filtered rows. On iOS,
    // Return submits the single-line field, which blurs it and closes the
    // keyboard — what a person does; iOS offers no dismiss key to press
    // instead. On Android a typed newline lands in the field's text and
    // filters everything out, so the keyboard is put away instead.
    await typeInto('agent.workspace.repoSearch', search);
    if (platform() === 'ios') await byTestId('agent.workspace.repoSearch').addValue('\n');
    if (platform() === 'android') await closeKeyboard();
  }
  await waitForVisible(`agent.workspace.repo.${String(repoId)}`);
  await tap(`agent.workspace.repo.${String(repoId)}`);
  // Below the fold on a phone: the repository list sits between the source
  // options and the branch field, and the dialog does not scroll itself.
  await scrollTo('agent.workspace.branchName');
  await waitForVisible('agent.workspace.branchName');
  // UiAutomator2 has no `value` attribute; an Android text field's contents
  // are its text.
  const field = byTestId('agent.workspace.branchName');
  const branch = platform() === 'android' ? await field.getText() : await field.getValue();
  await tap('agent.workspace.confirm');
  await waitForTextIn('agent.workspace.button', branch);
  return branch;
}

/**
 * Drives the workspace chooser to a folder on *this* machine. Desktop only:
 * the Local option is disabled everywhere else, and "choose a folder" opens
 * the OS dialog — which under test is stood in for by LOXAIC_E2E_PICK_DIR
 * (scripts/electron-env.ts), so the folder that appears is `dir`. Assumes
 * the desktop's executor has already connected (the spec waits for that).
 */
export async function chooseLocalWorkspace(
  dir: string,
  isolation: 'direct' | 'container' = 'direct',
): Promise<void> {
  await tap('agent.workspace.button');
  await waitForVisible('agent.workspace.dialog');
  await waitForVisible('agent.workspace.local');
  await tap('agent.workspace.local');
  await waitForVisible('agent.workspace.pickDirectory');
  await tap('agent.workspace.pickDirectory');
  // The chooser selects the folder itself once the server has heard of it.
  await waitForVisible(`agent.workspace.root.${encodeURIComponent(dir)}`);
  await waitForTextIn('agent.workspace.dialog', dir);
  // Only offered when that machine reports a container engine, so tapping it
  // is itself the assertion that the capability reached the chooser.
  if (isolation === 'container') await tap('agent.workspace.isolation.container');
  await tap('agent.workspace.confirm');
  // The pill shows the folder's name, not its whole path — a temp directory
  // spelled out in full would crowd the mode selector off the row.
  await waitForTextIn('agent.workspace.button', path.basename(dir));
}

/** Opens the agent Inspector panel (todos, changed files, git, context) and
 * waits for it to actually be on screen — the toggle only appears once a run
 * has started, which is what makes waiting for the panel itself, not just the
 * tap, matter here. */
export async function openInspector(): Promise<void> {
  await tap('agent.inspector.toggle');
  await waitForVisible('agent.inspector.panel');
}

/** Closes the Inspector where it covers the screen: on a phone it is a sheet
 * over the thread, the thread list and the composer. On web and Electron it is
 * a side panel that leaves the rest usable, and stays. */
export async function closeInspector(): Promise<void> {
  if (platform() === 'web' || platform() === 'electron') return;
  await tapOverlayBackdrop();
  await waitForAbsent('agent.inspector.panel');
}

/** Opens Settings and navigates to the GitHub connection screen. Waits for
 * either state the screen can load into — connected (`github.status`) or not
 * (`github.token`, the connect form) — since which one appears depends on
 * whether an earlier step in the same spec already connected. */
export async function openGithubSettings(timeout = 20_000): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  await scrollTo('settings.nav.github');
  await tap('settings.nav.github');
  await browser.waitUntil(
    async () => (await isVisible('github.status')) || (await isVisible('github.token')),
    { timeout, interval: 300, timeoutMsg: `neither github.status nor github.token appeared within ${String(timeout)}ms` },
  );
}

/** Restores run concurrency to "follow the backend". Global server state, so
 * a spec that pins it must reset in an `after()` hook — the same rule the
 * sandbox settings carry, and for the same reason: every later spec inherits
 * whatever this one left. */
export async function resetInferenceSettings(): Promise<void> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/settings/inference`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ maxConcurrentRuns: null }),
  });
  if (!res.ok) {
    throw new Error(`[e2e] inference settings reset failed (${String(res.status)}): ${await res.text()}`);
  }
}

/** Admin: the inference settings, including auto mode's permission check
 * (its model and how long it may take). */
export async function patchInferenceSettings(patch: Record<string, unknown>): Promise<void> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/settings/inference`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    throw new Error(`[e2e] inference settings patch failed (${String(res.status)}): ${await res.text()}`);
  }
}

/** Admin: the inference settings as the server holds them. */
export async function getInferenceSettings(): Promise<Record<string, unknown>> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/settings/inference`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] reading inference settings failed (${String(res.status)})`);
  return (await res.json()) as Record<string, unknown>;
}

/** A user's command rules (what bash may run without asking), over the API. */
export async function commandRules(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<{ id: string; pattern: string; action: string; source: string }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/prefs/command-rules`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] listing command rules failed (${String(res.status)})`);
  return ((await res.json()) as { rules: { id: string; pattern: string; action: string; source: string }[] }).rules;
}

export async function addCommandRuleFor(
  creds: Pick<Credentials, 'email' | 'password'>,
  pattern: string,
  action: 'allow' | 'ask' | 'deny',
): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/prefs/command-rules`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ pattern, action }),
  });
  if (!res.ok) throw new Error(`[e2e] adding a command rule failed (${String(res.status)}): ${await res.text()}`);
}

export async function clearCommandRules(creds: Pick<Credentials, 'email' | 'password'>): Promise<void> {
  const token = await apiToken(creds);
  for (const rule of await commandRules(creds)) {
    await fetch(`${BASE_URL}/v1/prefs/command-rules/${rule.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
  }
}

/** The caller's sandboxes, newest first — the same rows the Inspector reads. */
export async function listSandboxes(
  token: string,
  conversationId?: string,
): Promise<{ id: string; status: string; containerId: string; provider: string; reap_at: string | null }[]> {
  const query = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : '';
  const res = await fetch(`${BASE_URL}/v1/sandboxes${query}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] listing sandboxes failed (${String(res.status)})`);
  return (await res.json()) as { id: string; status: string; containerId: string; provider: string; reap_at: string | null }[];
}

/** Runs a command inside a sandbox through the same API a client would use.
 * The pass/fail bar for anything about a workspace's *contents*: it reads what
 * is actually on disk rather than what the model said about it. */
export async function execInSandbox(
  token: string,
  sandboxId: string,
  command: string,
  workdir?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await fetch(`${BASE_URL}/v1/sandboxes/${sandboxId}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ command, ...(workdir ? { workdir } : {}) }),
  });
  if (!res.ok) throw new Error(`[e2e] exec failed (${String(res.status)}): ${await res.text()}`);
  return (await res.json()) as { exitCode: number; stdout: string; stderr: string };
}

/**
 * Restores the sandbox settings a spec changed, straight through the API
 * rather than the UI — so cleanup still runs (and still works) if the test
 * itself failed partway through a UI flow. Every sandbox spec must leave
 * this in an `after()` hook: mode/engine/network are global server state,
 * and a later spec file otherwise inherits whatever the previous one left.
 */
export async function resetSandboxSettings(): Promise<void> {
  const creds = adminCreds();
  // Never silent: mode is server-wide, so a reset that quietly no-ops after a
  // spec switched to host leaves every later spec running agent tool calls
  // unisolated on the host with nothing to indicate it. apiToken() throws.
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/admin/settings/sandbox`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    // Retention is reset too: a spec that pins a one-second idle stop to
    // force a pause would otherwise leave every later spec's sandbox being
    // stopped out from under it mid-run.
    body: JSON.stringify({
      // Pinned by the environment in host mode (#320), where it 409s.
      ...(SANDBOX_HOST_MODE ? {} : { mode: 'container', engine: 'auto' }),
      allowNetwork: false,
      idleStopMs: 4 * 60 * 60 * 1000,
      reapEnabled: true,
      reapAfterMs: 30 * 24 * 60 * 60 * 1000,
      customImages: 'off',
      // The default per-user allocation (#254), so a spec that lowered it
      // does not refuse every later spec's sandbox.
      allocation: { memoryMb: 2560, cpus: 5, maxRunning: 5 },
    }),
  });
  if (!res.ok) {
    throw new Error(
      `[e2e] sandbox settings reset failed (${String(res.status)}): ${await res.text()}`,
    );
  }
}

/**
 * Skips a suite (from its `before`) or a case when this run has no container
 * engine: inside a Loxaic sandbox (#320), where the server under test runs in
 * host mode. For specs about the engine itself — pulling images, choosing an
 * engine, a degraded one — never for anything a person does in a chat.
 */
export function requiresContainerEngine(ctx: Mocha.Context, why: string): void {
  if (!SANDBOX_HOST_MODE) return;
  console.log(`[e2e] skipped in host mode: ${why}`);
  ctx.skip();
}

/** The Sandboxes screen (#254), reached from Settings. */
export async function openSandboxes(): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  await scrollTo('settings.nav.sandboxes');
  await tap('settings.nav.sandboxes');
  await waitForVisible('sandboxes.bar.running');
}

/** Settings › Your account › New conversations: the account's defaults. */
export async function openDefaults(): Promise<void> {
  await openSettings();
  await scrollTo('settings.nav.defaults');
  await tap('settings.nav.defaults');
  await waitForVisible('defaults.scroll');
}

/** The account's prefs, as the server keeps them. */
export async function getPrefsFor(creds: Pick<Credentials, 'email' | 'password'>): Promise<{ defaultThinkingLevel?: string | null; planAcceptMode?: string | null }> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/prefs`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /v1/prefs failed: ${String(res.status)}`);
  return (await res.json()) as { defaultThinkingLevel?: string | null; planAcceptMode?: string | null };
}

/** Settings › This device: this desktop's own "Run models on this device"
 * switch, which is filed under the device, not with your account's devices. */
export async function openThisDeviceSettings(): Promise<void> {
  await openSettings();
  await scrollTo('devices.thisDevice.runModels');
}

/** Settings › Host server › Everyone's devices: the admin's view of every
 * device on the server. */
export async function openAllDevices(): Promise<void> {
  await openSettings();
  await scrollTo('settings.nav.allDevices');
  await tap('settings.nav.allDevices');
  await waitForVisible('devices.scroll');
}

/** Settings › Your account › Your devices (#371): your desktops that run models. */
export async function openDevices(): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  await scrollTo('settings.nav.devices');
  await tap('settings.nav.devices');
  await waitForVisible('devices.scroll');
}

/** The caller's own devices, as the server lists them. */
export async function myDevices(creds: Credentials): Promise<{ id: string; name: string; slug: string; online: boolean; shared: boolean; admin_disabled: boolean }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/devices`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /v1/devices failed: ${String(res.status)}`);
  return (await res.json()) as { id: string; name: string; slug: string; online: boolean; shared: boolean; admin_disabled: boolean }[];
}

/** As the owner: offer a device's models to everyone, or stop. */
export async function shareDevice(creds: Credentials, id: string, shared: boolean): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/devices/${id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ shared }),
  });
  if (!res.ok) throw new Error(`PATCH /v1/devices/${id} failed: ${String(res.status)}`);
}

/** The caller's desktops signed in here that can take the remote "Run models" switch (#371). */
export async function myDesktops(creds: Credentials): Promise<{ id: string; name: string; run_models: boolean }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/devices/desktops`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /v1/devices/desktops failed: ${String(res.status)}`);
  return (await res.json()) as { id: string; name: string; run_models: boolean }[];
}

/** As the owner, from anywhere: turn a desktop's "Run models on this device" on or off. */
export async function setDesktopRunModels(creds: Credentials, id: string, runModels: boolean): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/devices/desktops/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ run_models: runModels }),
  });
  if (!res.ok) throw new Error(`PATCH /v1/devices/desktops/${id} failed: ${String(res.status)} ${await res.text()}`);
}

/** The same request, answered as it came: its status and body, a refusal included. */
export async function askDesktopRunModels(
  creds: Credentials,
  id: string,
  runModels: boolean,
): Promise<{ status: number; body: { run_models?: boolean; error?: string } }> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/devices/desktops/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ run_models: runModels }),
  });
  return { status: res.status, body: (await res.json()) as { run_models?: boolean; error?: string } };
}

/** As an admin: switch a device off for everyone, or back on. */
export async function setDeviceDisabled(id: string, adminDisabled: boolean): Promise<void> {
  // adminApi caches the admin's token: a sign-in per call hits the rate limit.
  const res = await adminApi(`/v1/admin/devices/${id}`, { method: 'PATCH', body: JSON.stringify({ adminDisabled }) });
  if (!res.ok) throw new Error(`PATCH /v1/admin/devices/${id} failed: ${String(res.status)}`);
}

export interface MyAllocation {
  allocation: { memoryMb: number; cpus: number; maxRunning: number };
  used: { running: number; memoryMb: number; cpus: number };
  sandboxes: { id: string; conversation_id: string | null; provider: string; status: string; busy: boolean }[];
}

/** The signed-in user's allocation and sandboxes, from the API (#254). */
export async function myAllocation(creds: Pick<Credentials, 'email' | 'password'>): Promise<MyAllocation> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/sandboxes/allocation`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] GET /v1/sandboxes/allocation failed (${String(res.status)})`);
  return (await res.json()) as MyAllocation;
}

/** Pauses every running container sandbox of this user's (#254), so a spec
 * that counts sandboxes starts from none — earlier specs leave theirs
 * running for the idle timer. */
export async function pauseAllMySandboxes(creds: Pick<Credentials, 'email' | 'password'>): Promise<void> {
  const token = await apiToken(creds);
  for (const row of (await myAllocation(creds)).sandboxes) {
    if (row.status !== 'running' || row.provider !== 'container') continue;
    const res = await fetch(`${BASE_URL}/v1/sandboxes/${row.id}/pause`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`[e2e] pausing ${row.id} failed (${String(res.status)}): ${await res.text()}`);
  }
}

/** Sets (a patch) or clears (null) one user's allocation override, as an admin. */
export async function setUserAllocation(
  userId: string,
  patch: Partial<Record<'memoryMb' | 'cpus' | 'maxRunning', number | null>> | null,
): Promise<void> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/users/${encodeURIComponent(userId)}/sandbox-allocation`, {
    method: patch === null ? 'DELETE' : 'PUT',
    headers: { authorization: `Bearer ${token}`, ...(patch === null ? {} : { 'content-type': 'application/json' }) },
    ...(patch === null ? {} : { body: JSON.stringify(patch) }),
  });
  if (!res.ok) throw new Error(`[e2e] allocation change for ${userId} failed (${String(res.status)}): ${await res.text()}`);
}

/** A user's id, looked up by email through the admin list. */
export async function userIdFor(email: string): Promise<string> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/users?q=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] GET /v1/admin/users failed (${String(res.status)})`);
  const found = ((await res.json()) as { users: { id: string; email: string }[] }).users.find((u) => u.email === email);
  if (!found) throw new Error(`[e2e] no user ${email}`);
  return found.id;
}

/**
 * Opens the MCP Servers screen from the sidebar, on any layout.
 *
 * Waits on the header's Add control, because it is the one element common to
 * all three of the screen's branches — loading, empty, and populated.
 *
 * Deliberately not `mcp.list`: that would work today but for the wrong reason.
 * `mcp.tsx` builds its rows as unconfigured catalogue entries *followed by*
 * servers, and `BUILTIN_CATALOG` always holds the Brave Search entry — so a
 * brand-new account has one row, the list renders, and the empty state is
 * never reached. The catalogue lives *inside* the list, not in its place. Key
 * a future catalogue assertion on `mcp.list` accordingly; the genuinely-empty
 * branch only appears if that catalogue is ever emptied.
 */
/** The Skills screen, reached from Settings (#283). */
export async function openSkills(): Promise<void> {
  await openSettings();
  await scrollTo('settings.nav.skills');
  await tap('settings.nav.skills');
  await waitForVisible('skills.add');
  await waitForVisible('skills.builtin.code-review');
}

/** The caller's own skills and the built-ins, straight from the API. */
export async function listMySkills(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<{
  builtin: { name: string; overriddenBy: string | null }[];
  mine: { id: string; name: string; body: string; overridesBuiltin: boolean }[];
}> {
  const res = await fetch(`${BASE_URL}/v1/skills/mine`, { headers: { authorization: `Bearer ${await apiToken(creds)}` } });
  if (!res.ok) throw new Error(`[e2e] listing skills failed (${String(res.status)})`);
  return (await res.json()) as Awaited<ReturnType<typeof listMySkills>>;
}

/** This person's favourite questions as the server holds them, oldest first. */
export async function listFavouriteQuestions(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<{ id: string; text: string }[]> {
  const res = await fetch(`${BASE_URL}/v1/prefs/favourite-questions`, { headers: { authorization: `Bearer ${await apiToken(creds)}` } });
  if (!res.ok) throw new Error(`[e2e] listing favourite questions failed (${String(res.status)})`);
  return ((await res.json()) as { questions: { id: string; text: string }[] }).questions;
}

/** Adds a favourite question through the API: another device doing it. */
export async function addFavouriteQuestionViaApi(creds: Pick<Credentials, 'email' | 'password'>, text: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/v1/prefs/favourite-questions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await apiToken(creds)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`[e2e] adding a favourite question failed (${String(res.status)})`);
}

/** Removes a favourite question through the API: another device doing it. */
export async function deleteFavouriteQuestionViaApi(creds: Pick<Credentials, 'email' | 'password'>, id: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/v1/prefs/favourite-questions/${id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${await apiToken(creds)}` },
  });
  if (!res.ok) throw new Error(`[e2e] removing a favourite question failed (${String(res.status)})`);
}

/**
 * A device of the person's, on a socket of its own: sends `prompt` into a new
 * chat and answers any location request with `answer`. With `caps` false it
 * is an app too old to say it can share a location, which the server must
 * never wait on. Resolves once the send has started; `requests` fills as
 * requests arrive.
 */
export async function sendFromDevice(
  creds: Pick<Credentials, 'email' | 'password'>,
  prompt: string,
  opts: { caps: boolean; answer?: Record<string, unknown> },
): Promise<{ conversationId: string; requests: Record<string, unknown>[]; close: () => void }> {
  const token = await apiToken(creds);
  const caps = opts.caps ? '&caps=location' : '';
  const ws = new WebSocket(`${BASE_URL.replace(/^http/, 'ws')}/ws/chat?token=${encodeURIComponent(token)}${caps}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => { resolve(); });
    ws.addEventListener('error', () => { reject(new Error('[e2e] device socket failed to open')); });
  });
  const requests: Record<string, unknown>[] = [];
  const started = new Promise<string>((resolve, reject) => {
    ws.addEventListener('message', (m) => {
      let msg: { type?: string; conversation_id?: string; stream_id?: string; error?: string; event?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(m.data)) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === 'turn.started' && msg.conversation_id) resolve(msg.conversation_id);
      if (msg.type === 'error') reject(new Error(`[e2e] device send refused: ${String(msg.error)}`));
      if (msg.type === 'stream.event' && msg.event?.kind === 'device.request') {
        requests.push(msg.event);
        if (opts.answer) {
          ws.send(JSON.stringify({ type: 'device.answer', stream_id: msg.stream_id, call_id: msg.event.call_id, ...opts.answer }));
        }
      }
    });
  });
  ws.send(JSON.stringify({ type: 'chat.send', content: prompt }));
  return { conversationId: await started, requests, close: () => { ws.close(); } };
}

/** A socket of `creds`' that claims it can share a location: by default a
 * chat socket following nothing (a phone open on the thread list); with
 * `follow`, following that conversation from `surface`'s socket. Returns how
 * to disconnect it. */
export async function connectIdleLocationDevice(
  creds: Pick<Credentials, 'email' | 'password'>,
  opts: { surface?: 'chat' | 'agent'; follow?: string } = {},
): Promise<() => void> {
  const token = await apiToken(creds);
  const ws = new WebSocket(`${BASE_URL.replace(/^http/, 'ws')}/ws/${opts.surface ?? 'chat'}?token=${encodeURIComponent(token)}&caps=location`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => { resolve(); });
    ws.addEventListener('error', () => { reject(new Error('[e2e] idle device socket failed to open')); });
  });
  if (opts.follow) {
    const synced = new Promise<void>((resolve) => {
      ws.addEventListener('message', (m) => {
        if (String(m.data).includes('"type":"stream.sync"')) resolve();
      });
      // A run already over sends no sync.
      setTimeout(resolve, 5_000);
    });
    ws.send(JSON.stringify({ type: 'stream.subscribe', conversation_id: opts.follow }));
    await synced;
  }
  return () => { ws.close(); };
}

/** Every content block a conversation has stored, in order. */
export async function getStoredBlocks(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<{ kind: string; name?: string; source?: string; text?: string; summary?: string }[]> {
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${await apiToken(creds)}` },
  });
  if (!res.ok) throw new Error(`[e2e] getting messages failed (${String(res.status)})`);
  const body = (await res.json()) as { messages: { content: { kind: string }[] }[] };
  return body.messages.flatMap((m) => m.content);
}

/** The MCP Servers screen, reached from Settings (the sidebar has no entry). */
export async function openMcpServers(): Promise<void> {
  await openSettings();
  await scrollTo('settings.nav.mcp');
  await tap('settings.nav.mcp');
  await waitForVisible('mcp.addServer');
}

/** Opens or closes the agent run's terminal, from the header's ⋮ menu. */
export async function toggleTerminal(): Promise<void> {
  // Read before the menu opens: on a phone the open menu can cover the panel.
  const label = (await isVisible('agent.terminal.panel').catch(() => false)) ? 'Close terminal' : 'Open terminal';
  await tap('agent.header.menu');
  await tapMenuItem('agent.header.terminal', label);
}

/**
 * The caller's MCP servers, straight from the API.
 *
 * The encrypted blob never comes back — the route strips `secrets` and
 * reports `secretKeys` in its place. That is what makes this the right probe
 * for *where* a credential landed, rather than merely whether one saved: a
 * key under `secretKeys` went through encryptSecrets, while a value still in
 * `env` is sitting in the clear. The screen cannot show that difference, and
 * it is the whole distinction the Secrets field exists to draw.
 */
export async function listMcpServers(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<{ id: string; name: string; builtinKey: string | null; env: Record<string, string> | null; secretKeys: string[] }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/mcp/servers`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] listing MCP servers failed (${String(res.status)})`);
  return (await res.json()) as {
    id: string;
    name: string;
    builtinKey: string | null;
    env: Record<string, string> | null;
    secretKeys: string[];
  }[];
}

// ── MCP switches ─────────────────────────────────────────────

/**
 * Adds the harness's HTTP mock MCP server (`mock-mcp-http-server.ts`, started
 * by standup) under the given name and slug, and tests it once, so its tools
 * are listed before any screen shows it. For specs whose subject is what
 * switching a server does, not the add form (mcp-servers.spec.ts covers that).
 * HTTP, not stdio: a stdio server runs a command on the host, which only an
 * admin may add, and these specs sign in as ordinary users.
 */
export async function addMockMcpServer(
  creds: Pick<Credentials, 'email' | 'password'>,
  name: string,
  slug: string,
): Promise<string> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/mcp/servers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      name,
      slug,
      transport: 'http',
      url: mockMcpHttpUrl(),
      allowPrivateNetwork: true,
      secrets: { Authorization: `Bearer ${MOCK_MCP_HTTP_TOKEN}` },
    }),
  });
  if (!res.ok) throw new Error(`[e2e] adding MCP server failed (${String(res.status)}): ${await res.text()}`);
  const { id } = (await res.json()) as { id: string };
  const test = await fetch(`${BASE_URL}/v1/mcp/servers/${id}/test`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  const result = (await test.json()) as { ok: boolean; error?: string };
  if (!result.ok) throw new Error(`[e2e] the mock MCP server did not answer its test: ${String(result.error)}`);
  return id;
}

/** Deletes one of the user's MCP servers through the API; a server already gone is not an error. */
export async function deleteMcpServer(creds: Pick<Credentials, 'email' | 'password'>, serverId: string): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/mcp/servers/${serverId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`[e2e] deleting MCP server failed (${String(res.status)}): ${await res.text()}`);
  }
}

/** Sets a server's per-kind defaults straight through the API. */
export async function setMcpDefaults(
  creds: Pick<Credentials, 'email' | 'password'>,
  serverId: string,
  patch: { onInChat?: boolean; onInAgent?: boolean; onInRoutines?: boolean },
): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/mcp/servers/${serverId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`[e2e] setting MCP defaults failed (${String(res.status)}): ${await res.text()}`);
}

/** A conversation's stored MCP choices. */
export async function conversationMcpOverrides(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<{ disabledServerIds?: string[]; enabledServerIds?: string[] } | null> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] reading conversation failed (${String(res.status)})`);
  return ((await res.json()) as { mcpOverrides: { disabledServerIds?: string[]; enabledServerIds?: string[] } | null })
    .mcpOverrides;
}

/**
 * Which tool sources the conversation's newest request carried — `"builtin"`
 * or a server id — read from the stored context breakdown. This is the proof
 * that a switch reached the run: it is recorded from the toolset the request
 * was actually built with, not from anything the client said.
 */
export async function lastToolSourceKeys(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<string[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}/messages`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] reading messages failed (${String(res.status)})`);
  const { messages } = (await res.json()) as {
    messages: { usage?: { contextBreakdown?: { tool_sources?: { key: string }[] } | null } | null }[];
  };
  const withSources = messages.filter((m) => m.usage?.contextBreakdown?.tool_sources);
  const last = withSources.at(-1)?.usage?.contextBreakdown?.tool_sources;
  if (!last) throw new Error('[e2e] no request in this conversation recorded its tool sources');
  return last.map((s) => s.key);
}

/** Opens the composer's `+` menu. */
export async function openPlusMenu(): Promise<void> {
  await tap('composer.attach');
  await waitForVisible('composer.plus.mcp');
}

/**
 * Opens the MCP server list from an open `+` menu: by hovering on web and
 * Electron, where it is a submenu that opens beside the menu, and by tapping
 * on native, where it is a page of the sheet.
 */
export async function openMcpFromPlusMenu(): Promise<void> {
  if (platform() === 'web' || platform() === 'electron') {
    await byTestId('composer.plus.mcp').moveTo();
  } else {
    await tap('composer.plus.mcp');
  }
  // The Manage link, not the list's own container: XCUITest does not expose a
  // plain view's identifier inside the sheet, while a pressable is an element.
  await waitForVisible('composer.mcp.manage');
}

/**
 * Opens the Thinking level list from an open `+` menu: a submenu beside the
 * menu on web and Electron, in its place at phone width, a page of the sheet
 * on native. Pressed, not hovered: hover only opens a submenu that goes
 * beside the menu, and a click hovers on its way anyway. Anchored on the
 * Medium row, which every model with a level offers (a toggle's "On").
 */
export async function openThinkingFromPlusMenu(levels: readonly string[] = ['Medium']): Promise<void> {
  await tap('composer.plus.thinking');
  // Anchored on a row the model's own template offers: a Qwen4-shaped one has
  // no Medium, so its caller names a level it does have.
  await waitForVisible(`composer.thinking.level.${levels[0]}`);
}

/** Picks a thinking level from the composer's `+` menu; the menu closes.
 * Any level of the ladder; the picker only offers the ones the model takes. */
export async function chooseThinkingLevel(level: "None" | "Minimal" | "Low" | "Medium" | "High" | "Xhigh" | "Max", anchor: readonly string[] = ['Medium']): Promise<void> {
  await openPlusMenu();
  // The anchor names a row the model's template offers: a Qwen4-shaped one
  // has no Medium, and waiting for one that never comes times out.
  await openThinkingFromPlusMenu(anchor);
  await tap(`composer.thinking.level.${level}`);
  // The menu closes with the pick. `composer.plus.menu` exists only in the web
  // variant; native closes an ActionSheet, which has no element to wait on, so
  // both variants wait on the submenu, present in each, going away.
  // waitForAbsent re-queries, so a sheet that is mid-close cannot be mistaken
  // for one still open (waitForGone holds the first reference it found).
  await waitForAbsent('composer.thinking.submenu');
}

/** What the `+` menu's Thinking row says is in force ("High", "Off", "On"). */
export async function thinkingRowValue(): Promise<string> {
  await openPlusMenu();
  const value = await byTestId('composer.plus.thinking.value').getText();
  await closePlusMenu();
  return value.trim();
}

/** The mock's answer to a "thinking level" prompt: the thinking fields the
 * request carried, as the backend received them. */
export function mockThinking(fields: string): string {
  return `[Mock] Thinking level: ${fields}.`;
}

/** Closes whatever the `+` opened. */
export async function closePlusMenu(): Promise<void> {
  if (platform() === 'web' || platform() === 'electron') {
    await browser.keys('Escape');
    await waitForGone('composer.plus.menu', 10_000);
  } else {
    await tapOverlayBackdrop();
    await waitForAbsent('composer.mcp.manage');
    await waitForAbsent('composer.plus.mcp');
  }
}

/**
 * Closes the context popup: Escape on web and Electron, a touch on its
 * backdrop on native. Not a second tap on `composer.context`: the popup is a
 * modal window, and UiAutomator reports the trigger beneath it as not
 * displayed, so that tap waits out its timeout on Android.
 */
export async function closeContextPopover(): Promise<void> {
  if (platform() === 'web' || platform() === 'electron') await browser.keys('Escape');
  else await tapOverlayBackdrop();
}

/**
 * A tap on the dimmed screen near the top, by position. An overlay's backdrop
 * is not an element XCUITest exposes, and near the top because sheets and
 * popovers rise from the bottom and can pass the middle. On web and Electron
 * a mouse click at the same spot of the viewport — measured from the page,
 * since Electron's chromedriver has no window commands.
 */
export async function tapOverlayBackdrop(): Promise<void> {
  if (platform() === 'web' || platform() === 'electron') {
    const { width, height } = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await browser
      .action('pointer', { parameters: { pointerType: 'mouse' } })
      .move({ x: Math.round(width / 2), y: Math.round(height * 0.15) })
      .down()
      .up()
      .perform();
    return;
  }
  const { width, height } = await browser.getWindowSize();
  await browser
    .action('pointer', { parameters: { pointerType: 'touch' } })
    .move({ x: Math.round(width / 2), y: Math.round(height * 0.15) })
    .down()
    .up()
    .perform();
}

// ── Desktop instance bridge (Electron, self-contained runs) ─────────────

/** State the main process reports — the same shape preload.cjs exposes. One
 * definition, shared by every spec that drives the bridge, so a change to the
 * shape has one place to land instead of diverging copies. */
export interface InstanceState {
  mode: string | null;
  storedMode: string | null;
  apiBaseUrl: string | null;
  needsOnboarding: boolean;
  defaultHostName: string;
  defaultPort: number;
  host: { name: string; port: number; bind: string; advertiseUrl: string | null } | null;
  listenPort: number | null;
  error?: string;
}

export async function instanceState(): Promise<InstanceState | null> {
  return browser.execute(async () => {
    const bridge = (window as unknown as {
      loxaic?: { instance?: { getState: () => Promise<InstanceState> } };
    }).loxaic;
    return (await bridge?.instance?.getState()) ?? null;
  });
}

export async function probeEngine(): Promise<{ ok: boolean }> {
  return browser.execute(async () => {
    const bridge = (window as unknown as {
      loxaic?: { instance?: { probeEngine: () => Promise<{ ok: boolean }> } };
    }).loxaic;
    return (await bridge?.instance?.probeEngine()) ?? { ok: false };
  });
}

export async function setMode(config: unknown): Promise<void> {
  await browser.execute(async (input: unknown) => {
    const bridge = (window as unknown as {
      loxaic?: { instance?: { setMode: (config: unknown) => Promise<unknown> } };
    }).loxaic;
    await bridge?.instance?.setMode(input);
  }, config);
}

/**
 * Returns the app to a genuine first run: drop the stored config and ask the
 * main process to forget its stack. Whatever "back to a first run" has to do
 * lives here once — a future extra step (clearing an endpoint override, say)
 * must not have to be found in every spec that needs it.
 */
export async function returnToOnboarding(): Promise<void> {
  rmSync(path.join(selfContainedDataDir ?? '', 'config.json'), { force: true });
  await browser.execute(async () => {
    const bridge = (window as unknown as {
      loxaic?: { instance?: { detach: () => Promise<unknown> } };
    }).loxaic;
    await bridge?.instance?.detach();
  });
  await browser.url('app://-/onboarding');
}

// ── Model providers ─────────────────────────────────────────────

/**
 * Opens the Model Providers screen through Settings.
 *
 * Admin-only, unlike `openSandboxSettings`: the nav row is not rendered for
 * anyone else, so a non-admin has to be checked by asking the route directly
 * (see `providerListStatus`) rather than by navigating here and reading the
 * screen. Waits on the built-in card, which is the one element present in
 * every branch — it is described even when no provider has been added.
 */
export async function openProviders(): Promise<void> {
  await openSidebar();
  await tap('sidebar.settings');
  // Below the fold on a phone: the settings modal scrolls, and a tap on a row
  // past its edge waits out its timeout on iOS.
  await scrollTo('settings.nav.providers');
  await tap('settings.nav.providers');
  await waitForVisible('providers.builtin');
}

/**
 * What the provider list route answers for these credentials.
 *
 * Hiding the nav row is presentation; `requireAdmin` on the route is the
 * boundary, and only a direct call can tell the two apart.
 */
export async function providerListStatus(
  creds: Pick<Credentials, 'email' | 'password'>,
): Promise<number> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/admin/providers`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return res.status;
}

/**
 * The providers as the API describes them — never the API key, which no route
 * returns. `hasApiKey` is the whole of what a client is told, which makes this
 * the right probe for whether a key was stored at all.
 */
export async function listProviders(): Promise<
  { id: string; name: string; slug: string; hasApiKey: boolean; baseUrl: string }[]
> {
  const token = await apiToken(adminCreds());
  const res = await fetch(`${BASE_URL}/v1/admin/providers`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`[e2e] listing providers failed (${String(res.status)})`);
  const body = (await res.json()) as {
    providers: { id: string; name: string; slug: string; hasApiKey: boolean; baseUrl: string }[];
  };
  return body.providers;
}

/**
 * Removes every provider row this run created.
 *
 * Provider rows are deployment-wide and the database is shared, so this is
 * scoped by base URL to the mock this run started — never "delete them all",
 * which would take another suite's rows out from under it.
 */
export async function deleteProvidersWithBaseUrl(baseUrl: string): Promise<void> {
  const token = await apiToken(adminCreds());
  for (const provider of await listProviders()) {
    if (provider.baseUrl !== baseUrl) continue;
    await fetch(`${BASE_URL}/v1/admin/providers/${provider.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
  }
}

/** What the mock provider actually received — the bearer it was sent and the
 * model id it was asked for. The `slug::` prefix is ours and must never
 * appear here. */
export async function mockProviderRequests(
  apiBase: string,
): Promise<{ path: string; authorization: string | null; model: string | null; thinkingFields: string[] }[]> {
  const origin = new URL(apiBase).origin;
  const res = await fetch(`${origin}/__e2e/requests`);
  if (!res.ok) throw new Error(`[e2e] reading mock provider requests failed (${String(res.status)})`);
  return (await res.json()) as { path: string; authorization: string | null; model: string | null; thinkingFields: string[] }[];
}

/**
 * Strips a conversation's stored model, leaving it as every thread from before
 * `model_pref` was written looks: an id, a history, and no model of its own.
 *
 * This client always records a model on a conversation's first send, so that
 * state cannot be reached through the UI — and it is exactly the state in which
 * "open on the last model used anywhere" would move an old thread onto a
 * different, possibly paid, backend.
 */
export async function clearConversationModel(
  creds: Pick<Credentials, 'email' | 'password'>,
  conversationId: string,
): Promise<void> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model_pref: {} }),
  });
  if (!res.ok) throw new Error(`[e2e] clearing the conversation's model failed (${String(res.status)})`);
}

/** The bundle and package id of the app the native lanes drive. */
const NATIVE_APP_ID = 'com.loxaic.app';

/**
 * Brings the app back to the front after it was left. On Android it waits out
 * the opening animation: the screen can be read while it still grows into
 * place, and a tap made then is dropped.
 */
export async function returnToApp(): Promise<void> {
  await browser.execute('mobile: activateApp', platform() === 'ios' ? { bundleId: NATIVE_APP_ID } : { appId: NATIVE_APP_ID });
  if (platform() === 'android') await browser.pause(1_000);
}

/** A fresh start: a reload on the web and Electron, a cold start on a phone —
 * `browser.refresh()` is a browser command XCUITest and UiAutomator2 refuse.
 * `iosEnv`: environment variables for the app's process on iOS (ignored
 * elsewhere); a later plain relaunch starts it without them. */
export async function relaunchApp(iosEnv?: Record<string, string>): Promise<void> {
  if (platform() === 'web' || platform() === 'electron') {
    await browser.refresh();
    return;
  }
  const app = platform() === 'ios' ? { bundleId: NATIVE_APP_ID } : { appId: NATIVE_APP_ID };
  await browser.execute('mobile: terminateApp', app);
  if (platform() === 'ios' && iosEnv) {
    await browser.execute('mobile: launchApp', { bundleId: NATIVE_APP_ID, environment: iosEnv });
    return;
  }
  await browser.execute('mobile: activateApp', app);
}
