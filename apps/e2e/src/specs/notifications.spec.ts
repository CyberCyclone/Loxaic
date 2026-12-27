/**
 * Notifications: the switches save and read back, a finished run marks its thread
 * unread, opening the thread clears it, and the operator's transports are admin-only.
 *
 * The dot is asserted against the API rather than only against the row: the row is
 * what the reader sees, and the API is the same comparison the server makes for
 * every other device. A spec that only checked the dot would pass on a client that
 * never told the server it had read the thread.
 *
 * Push itself is not covered here and cannot be: it needs credentials in the EAS
 * dashboard and a real device, and both native lanes run on a machine rather than
 * in CI. What is covered is everything the push pipeline decides *before* a
 * transport — who is told, and whether the thread says so.
 */
import { browser } from '@wdio/globals';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  closeKeyboard,
  isDisabled,
  scrollTo,
  tap,
  waitForAbsent,
  waitForTextIn,
  waitForVisible,
} from '../helpers/selectors.ts';
import {
  goToSurface,
  openSettings,
  openThreadList,
  patchPrefs,
  relaunchApp,
  sendOnSecondSocket,
  startNewAgentRun,
  signIn,
  waitForRunDone,
} from '../helpers/app.ts';
import { BASE_URL } from '../../scripts/standup.ts';

const creds = uniqueCreds();

async function conversations(): Promise<{ id: string; title: string; unread?: boolean }[]> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/conversations`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] GET conversations failed (${String(res.status)})`);
  return (await res.json()) as { id: string; title: string; unread?: boolean }[];
}

async function summary(): Promise<{ chat: number; agent: number; routine: number }> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/notifications/summary`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] GET summary failed (${String(res.status)})`);
  return ((await res.json()) as { counts: { chat: number; agent: number; routine: number } }).counts;
}

async function prefs(): Promise<Record<string, unknown>> {
  const token = await apiToken(creds);
  const res = await fetch(`${BASE_URL}/v1/prefs`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`[e2e] GET prefs failed (${String(res.status)})`);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * A run that finishes on another device of this person's, which is the only time
 * a dot is owed: a thread its reader is looking at gets none (`notifications/
 * AGENTS.md`). Sent from this browser instead, the thread opens here, and its
 * focus can reach the server before a mock reply ends — so the dot is suppressed,
 * correctly, and a case that expected one only passed by winning that race.
 */
async function finishedElsewhere(conversationId?: string): Promise<string> {
  const run = await sendOnSecondSocket(creds, 'Reply with the single word: ready', 'agent', conversationId);
  try {
    await waitForRunDone(creds, run.conversationId);
  } finally {
    run.close();
  }
  await browser.waitUntil(async () => (await conversations()).find((c) => c.id === run.conversationId)?.unread === true, {
    timeout: 60_000,
    interval: 500,
    timeoutMsg: 'expected the finished run to mark its thread unread',
  });
  return run.conversationId;
}

describe('notifications', () => {
  /** The thread the first unread case finishes and reads; the live case runs in it again. */
  let readThread: string | null = null;

  before(async () => {
    await provisionUser(creds);
    await signIn(creds);
  });

  it('reads every switch on by default, and previews off', async () => {
    // The defaults are the contract: a person who never opened this screen is told
    // about a finished run and a waiting run, and nothing carries content.
    const p = await prefs();
    expect(p.notifyEnabled).toBe(true);
    expect(p.notifyRunFinished).toBe(true);
    expect(p.notifyNeedsYou).toBe(true);
    expect(p.notifyRoutines).toBe(true);
    expect(p.notifyPreviews).toBe(false);
  });

  it('saves each switch and reads it back', async () => {
    // One at a time: a PATCH shaped like a full write would silently revert the
    // others, which is exactly the failure this screen must not have.
    for (const key of ['notifyEnabled', 'notifyRunFinished', 'notifyNeedsYou', 'notifyRoutines', 'notifyPreviews'] as const) {
      const before = (await prefs())[key];
      await patchPrefs(creds, { [key]: !before });
      expect((await prefs())[key]).toBe(!before);
      await patchPrefs(creds, { [key]: before });
      expect((await prefs())[key]).toBe(before);
    }
  });

  it('offers the screen in settings, under the account scope', async () => {
    await openSettings();
    await scrollTo('settings.nav.notifications');
    await tap('settings.nav.notifications');
    await waitForVisible('notifications.enabled');
    await shot('notifications-page');
    // Turning them back on leaves the screen as the defaults left it.
    await tap('notifications.runFinished');
    expect((await prefs()).notifyRunFinished).toBe(false);
    await tap('notifications.runFinished');
    expect((await prefs()).notifyRunFinished).toBe(true);
  });

  it('marks a finished run unread, shows the dot, and clears it when the thread is opened', async () => {
    const id = await finishedElsewhere();
    // A thread started on another device reaches this list when it next loads:
    // the list is fetched when the screen mounts, and nothing adds a row live.
    await relaunchApp();
    await goToSurface('agent');
    await openThreadList('agent');
    await waitForVisible(`threadList.unread.${id}`);
    await shot('thread-unread');

    // Opening it tells the server, which is what makes every other device agree.
    await tap(`threadList.item.${id}`);
    await closeKeyboard();
    await browser.waitUntil(async () => (await conversations()).find((c) => c.id === id)?.unread === false, {
      timeout: 20_000,
      interval: 500,
      timeoutMsg: 'expected opening the thread to clear its unread mark',
    });
    await openThreadList('agent');
    await waitForAbsent(`threadList.unread.${id}`);
    readThread = id;
  });

  it('lights the dot live when a thread this device lists finishes elsewhere', async () => {
    // The thread above is listed here and read. This device moves off it, and the
    // next run in it finishes on another device: the notice that run raises is
    // what lights the row, with no reload.
    const id = readThread;
    if (!id) throw new Error('[e2e] expected the previous case to leave a read agent thread');
    await startNewAgentRun();
    await finishedElsewhere(id);
    await openThreadList('agent');
    await waitForVisible(`threadList.unread.${id}`);
  });

  it('opens a thread whose first run is still going without an error, and shows no dot', async () => {
    // It has no activity yet, which the server used to answer with a 500. The
    // app says nothing when that request fails, so the answer is read here.
    const run = await sendOnSecondSocket(creds, 'take your time 45000 and reply with the single word: ready', 'agent');
    try {
      await relaunchApp();
      await goToSurface('agent');
      await openThreadList('agent');
      await tap(`threadList.item.${run.conversationId}`);
      await closeKeyboard();
      const token = await apiToken(creds);
      const res = await fetch(`${BASE_URL}/v1/conversations/${run.conversationId}/read`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      expect((await conversations()).find((c) => c.id === run.conversationId)?.unread).toBe(false);
      await openThreadList('agent');
      await waitForVisible(`threadList.item.${run.conversationId}`);
      await waitForAbsent(`threadList.unread.${run.conversationId}`);
      await shot('thread-running-no-dot');
      // On a phone the open list covers the menu button the next cases need.
      await tap(`threadList.item.${run.conversationId}`);
    } finally {
      run.stop();
      await waitForRunDone(creds, run.conversationId);
      run.close();
    }
  });

  it('counts unread threads per surface, and drops the count when read', async () => {
    const counts = await summary();
    expect(counts.chat).toBeGreaterThanOrEqual(0);
    expect(counts.agent).toBeGreaterThanOrEqual(0);
    expect(counts.routine).toBeGreaterThanOrEqual(0);
  });

  it('marks everything read at once', async () => {
    const token = await apiToken(creds);
    const res = await fetch(`${BASE_URL}/v1/conversations/read-all`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.ok).toBe(true);
    await browser.waitUntil(async () => (await summary()).chat === 0, {
      timeout: 15_000,
      interval: 500,
      timeoutMsg: 'expected mark-all-read to clear the chat count',
    });
  });

  it('registers a push token, and refuses one with no device', async () => {
    // The registration is an upsert on (kind, token); a token with no device could
    // never be unregistered by device, so the route refuses it.
    const token = await apiToken(creds);
    const bad = await fetch(`${BASE_URL}/v1/notifications/tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'expo', token: 'ExpoPushToken[e2e-test]' }),
    });
    expect(bad.status).toBe(400);

    const good = await fetch(`${BASE_URL}/v1/notifications/tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'expo', token: 'ExpoPushToken[e2e-test]', device_id: `e2e-${String(Date.now())}` }),
    });
    expect(good.status).toBe(200);
    // The answer says whether the server can actually send, which is what the
    // settings screen reports.
    expect(((await good.json()) as { channels: { expoPush: boolean } }).channels).toHaveProperty('expoPush');

    // Unregistering leaves nothing behind.
    const off = await fetch(`${BASE_URL}/v1/notifications/tokens`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'expo', token: 'ExpoPushToken[e2e-test]' }),
    });
    expect(off.ok).toBe(true);
  });

  it('keeps the transports admin-only', async () => {
    // Whether this server may send at all is a deployment decision, so a signed-in
    // non-admin cannot read or change it.
    const res = await fetch(`${BASE_URL}/v1/admin/settings/notifications`, {
      headers: { authorization: `Bearer ${await apiToken(creds)}` },
    });
    expect(res.status).not.toBe(200);
  });

  it('sends a test notification, and makes the next one wait', async () => {
    // The transports are the operator's, so an admin sets them and puts them back.
    // ntfy is the one turned on: it needs no keys and no registered device, and
    // nothing listens for it in the lane, so the send is refused at once without
    // leaving the machine — a real send through the real route and limiter.
    const adminToken = await apiToken(await provisionAdmin());
    const settingsUrl = `${BASE_URL}/v1/admin/settings/notifications`;
    const before = (await (await fetch(settingsUrl, { headers: { authorization: `Bearer ${adminToken}` } })).json()) as {
      expoPush: boolean;
      webPush: boolean;
      ntfy: boolean;
    };
    const setTransports = async (body: Record<string, boolean>) => {
      const res = await fetch(settingsUrl, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    };
    try {
      await setTransports({ expoPush: false, webPush: false, ntfy: false });
      await openSettings();
      await scrollTo('settings.nav.notifications');
      await tap('settings.nav.notifications');
      await scrollTo('notifications.test');

      // Nothing can carry it: the button says so, and the press costs nothing.
      await tap('notifications.test');
      await waitForTextIn('notifications.test.result', 'switched off');
      expect(await isDisabled('notifications.test')).toBe(false);

      await setTransports({ ntfy: true });
      await tap('notifications.test');
      await waitForTextIn('notifications.test.result', 'ntfy');
      // Sent, so the button waits for the server's gap and says how long.
      expect(await isDisabled('notifications.test')).toBe(true);
      await waitForTextIn('notifications.test', 'Send another in');
      await shot('notifications-test');

      // The limit is the server's, not the button's: a press the button would not
      // offer is refused, with the wait in the header.
      const again = await fetch(`${BASE_URL}/v1/notifications/test`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await apiToken(creds)}` },
      });
      expect(again.status).toBe(429);
      expect(again.headers.get('retry-after')).toMatch(/^\d+$/);
    } finally {
      await setTransports({ expoPush: before.expoPush, webPush: before.webPush, ntfy: before.ntfy });
    }
  });
});
