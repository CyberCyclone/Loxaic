/**
 * Your name is the account's, the same on every device: it used to be a
 * per-device display name, so the sidebar named the same person differently
 * on each device they used. Renamed in Settings › Account, shown in the
 * sidebar at once, and still there after signing out and back in.
 */
import { BASE_URL } from '../../scripts/standup.ts';
import { apiToken, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { scrollTo, tap, typeInto, waitForFreshText, waitForVisible } from '../helpers/selectors.ts';
import { closeSettingsPanel, openSettings, openSidebar, signIn, signOut } from '../helpers/app.ts';

async function accountName(creds: { email: string; password: string }): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/session`, {
    headers: { authorization: `Bearer ${await apiToken(creds)}` },
  });
  const body = (await res.json()) as { user?: { name?: string } } | null;
  return body?.user?.name ?? '';
}

describe('your name', () => {
  const creds = uniqueCreds();

  before(async () => {
    await provisionUser(creds);
    await signIn(creds);
  });

  it('is renamed on the account, and the sidebar says so at once', async () => {
    await openSettings();
    await scrollTo('settings.nav.account');
    await tap('settings.nav.account');
    await waitForVisible('account.name.input');
    await typeInto('account.name.input', 'Renamed Everywhere');
    await tap('account.name.save');
    await waitForFreshText('account.name', 'Renamed Everywhere');
    await shot('account-name-renamed');
    await closeSettingsPanel();
    await openSidebar();
    await waitForFreshText('sidebar.userName', 'Renamed Everywhere');
    // Stored on the account, not this device.
    expect(await accountName(creds)).toBe('Renamed Everywhere');
  });

  it('is still the account’s name after signing out and back in', async () => {
    await signOut();
    await signIn(creds);
    await openSidebar();
    await waitForFreshText('sidebar.userName', 'Renamed Everywhere');
  });
});
