/**
 * The desktop app keeps the theme choice where its next launch can read it.
 *
 * The launch splash opens before the page and its storage exist, so the page
 * hands the choice to the main process, which keeps it in the data dir
 * (apps/desktop/src/theme-store.js) and applies it to its own windows. With
 * nothing chosen, both follow the computer.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { browser } from '@wdio/globals';
import { appDataDir } from '../../../scripts/electron-env.ts';
import { uniqueCreds } from '../../helpers/auth.ts';
import { openSettings, signUp } from '../../helpers/app.ts';
import { tap, waitForSelected } from '../../helpers/selectors.ts';

const stored = path.join(appDataDir, 'theme.json');
const themeSource = () => browser.electron.execute((electron) => electron.nativeTheme.themeSource);

describe('the theme the desktop app starts in', () => {
  before(async () => {
    await signUp(uniqueCreds());
  });

  after(async () => {
    await openSettings();
    await tap('settings.theme.system');
    await waitForSelected('settings.theme.system');
  });

  it('is the one chosen in Settings, kept for the next launch', async () => {
    await openSettings();
    for (const theme of ['dark', 'light', 'system'] as const) {
      await tap(`settings.theme.${theme}`);
      await browser.waitUntil(async () => (await themeSource()) === theme, {
        timeout: 5_000,
        timeoutMsg: `the main process was not told about ${theme}`,
      });
      expect(JSON.parse(readFileSync(stored, 'utf8'))).toEqual({ theme });
    }
  });
});
