/**
 * The "Sign GitHub content Loxaic writes" toggle (Settings → GitHub): on by
 * default, and a change persists. The pref the toggle writes is the one the
 * egress proxy reads when it appends the attribution line; this spec proves
 * the screen round-trips it, the proxy side is covered by
 * `egress/__tests__/proxy.test.ts`.
 */
import { apiToken, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { BASE_URL } from '../../scripts/standup.ts';
import { VALID_TOKEN } from '../../scripts/mock-github.ts';
import { shot } from '../helpers/screenshot.ts';
import { isSwitchOn, tap, typeInto, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import { openGithubSettings, signIn } from '../helpers/app.ts';

describe('GitHub attribution toggle', () => {
  const creds = uniqueCreds();

  before(async () => {
    await provisionUser(creds);
    await signIn(creds);
  });

  it('is on by default, and names descriptions and comments, not just pull requests', async () => {
    await openGithubSettings();
    await typeInto('github.token', VALID_TOKEN);
    await tap('github.connect');
    await waitForVisible('github.status');
    await waitForVisible('github.attribution');
    expect(await isSwitchOn('github.attribution.toggle')).toBe(true);
    // The line goes on comments as well as pull request descriptions, and the
    // row says so rather than letting a person think pull requests only.
    await waitForTextIn('github.attribution', 'pull request descriptions and comments');
    await waitForTextIn('github.attribution', 'issue');
    await shot('github-attribution-on');
  });

  it('turns off and stays off after the screen is reopened', async () => {
    await openGithubSettings();
    await waitForVisible('github.attribution');
    await tap('github.attribution.toggle');
    await browser.waitUntil(async () => !(await isSwitchOn('github.attribution.toggle')), {
      timeout: 20_000,
      interval: 300,
      timeoutMsg: 'the attribution toggle stayed on after being tapped off',
    });
    const res = await fetch(`${BASE_URL}/v1/prefs`, { headers: { authorization: `Bearer ${await apiToken(creds)}` } });
    expect(((await res.json()) as { githubAttribution?: boolean }).githubAttribution).toBe(false);

    await openGithubSettings();
    await waitForVisible('github.attribution');
    expect(await isSwitchOn('github.attribution.toggle')).toBe(false);
    await shot('github-attribution-off');

    await tap('github.attribution.toggle');
    await browser.waitUntil(async () => await isSwitchOn('github.attribution.toggle'), {
      timeout: 20_000,
      interval: 300,
      timeoutMsg: 'the attribution toggle stayed off after being tapped on',
    });
    const back = await fetch(`${BASE_URL}/v1/prefs`, { headers: { authorization: `Bearer ${await apiToken(creds)}` } });
    expect(((await back.json()) as { githubAttribution?: boolean }).githubAttribution).toBe(true);
  });
});
