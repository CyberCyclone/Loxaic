/**
 * Electron-only: this desktop as a device node (#371).
 *
 * The packaged app, connected to this run's server as a client, turns on "Run
 * models on this device" from Settings › Devices. Its supervisor starts the
 * node — the packaged dist/node.js on the install's own embedded Postgres —
 * which connects to the server under the signed-in person's session, and the
 * server lists the device as theirs and connected. Signing out stops it, and
 * the server sees the device leave. A server that goes quiet without closing
 * the socket is noticed by the node itself, which says it is reconnecting.
 *
 * Not in self-contained mode: there the app hosts its own stack, and a node
 * is only ever a client's.
 */
import { browser } from '@wdio/globals';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SELF_CONTAINED, appDataDir } from '../../../scripts/electron-env.ts';
import { BASE_URL } from '../../../scripts/standup.ts';
import { provisionUser, uniqueCreds } from '../../helpers/auth.ts';
import { shot } from '../../helpers/screenshot.ts';
import { pauseServer, resumeServer } from '../../helpers/server.ts';
import { isSwitchOn, scrollTo, tap, waitForAbsent, waitForFreshText } from '../../helpers/selectors.ts';
import { closeSettingsPanel, myDesktops, myDevices, openThisDeviceSettings, setDesktopRunModels, signIn, signOut } from '../../helpers/app.ts';

interface NodeState {
  state: string;
  reason: string | null;
  enabled: boolean;
  available: boolean;
}

async function nodeState(): Promise<NodeState | null> {
  return browser.execute(async () => {
    const bridge = (window as unknown as { loxaic?: { node?: { getState: () => Promise<NodeState> } } }).loxaic;
    return (await bridge?.node?.getState()) ?? null;
  });
}

async function waitForNode(check: (s: NodeState) => boolean, timeoutMs = 90_000): Promise<NodeState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await nodeState();
    if (current && check(current)) return current;
    if (Date.now() > deadline) throw new Error(`[e2e] the node never reached the expected state; last: ${JSON.stringify(current)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const configFile = path.join(appDataDir, 'config.json');

/** "Run models on this device" as the app saved it. */
function storedRunModels(): unknown {
  return (JSON.parse(readFileSync(configFile, 'utf8')) as { client?: { runModels?: unknown } }).client?.runModels;
}

describe('electron: this desktop runs models for its host (#371)', () => {
  const creds = uniqueCreds();
  let previousConfig: string | null = null;

  before(async function () {
    if (SELF_CONTAINED) this.skip();
    this.timeout(60_000);
    // The app was pointed here by EXPO_PUBLIC_API_URL, so it is a client of
    // this run's server; the stored config is what "Run models on this
    // device" is saved in.
    previousConfig = existsSync(configFile) ? readFileSync(configFile, 'utf8') : null;
    writeFileSync(configFile, JSON.stringify({ version: 1, mode: 'client', instanceId: randomUUID(), client: { hostUrl: BASE_URL } }));
    await provisionUser(creds);
    await signIn(creds);
  });

  afterEach(() => {
    resumeServer();
  });

  after(async () => {
    if (SELF_CONTAINED) return;
    await browser.execute(async () => {
      const bridge = (window as unknown as { loxaic?: { node?: { setEnabled: (on: boolean) => Promise<unknown> } } }).loxaic;
      await bridge?.node?.setEnabled(false);
    });
    if (previousConfig === null) rmSync(configFile, { force: true });
    else writeFileSync(configFile, previousConfig);
  });

  it('starts the node from Settings › This device, and the server lists the device as connected', async function () {
    this.timeout(3 * 60_000);
    await openThisDeviceSettings();
    await waitForFreshText('devices.thisDevice.status', 'Off.');
    expect(await isSwitchOn('devices.thisDevice.runModels')).toBe(false);
    await tap('devices.thisDevice.runModels');

    await waitForNode((s) => s.state === 'online');
    await waitForFreshText('devices.thisDevice.status', 'Connected.');
    const devices = await myDevices(creds);
    expect(devices).toHaveLength(1);
    expect(devices[0].online).toBe(true);
    // And Your devices lists it, as the server does.
    await scrollTo('settings.nav.devices');
    await tap('settings.nav.devices');
    await waitForFreshText(`devices.row.${devices[0].id}.status`, 'Connected');
    await shot('device-node-connected');
  });

  it('follows its owner turning it off and on from another device', async function () {
    this.timeout(3 * 60_000);
    // The server lists this desktop as signed in, with its switch on.
    await browser.waitUntil(async () => (await myDesktops(creds)).some((d) => d.run_models), {
      timeout: 30_000,
      timeoutMsg: 'the server never listed this desktop with its switch on',
    });
    const [desktop] = await myDesktops(creds);
    // Your devices does not offer it as one of "your desktops": This
    // device, on the menu, is its switch.
    await waitForAbsent(`devices.desktop.${desktop.id}`);
    await tap('settings.back');
    await scrollTo('devices.thisDevice.runModels');

    await setDesktopRunModels(creds, desktop.id, false);
    await waitForNode((s) => !s.enabled && s.state !== 'online' && s.state !== 'starting');
    await waitForFreshText('devices.thisDevice.status', 'Off.');
    expect(await isSwitchOn('devices.thisDevice.runModels')).toBe(false);
    expect(storedRunModels()).toBeUndefined();

    await setDesktopRunModels(creds, desktop.id, true);
    await waitForNode((s) => s.enabled && s.state === 'online');
    await waitForFreshText('devices.thisDevice.status', 'Connected.');
    expect(await isSwitchOn('devices.thisDevice.runModels')).toBe(true);
    expect(storedRunModels()).toBe(true);
    await shot('device-node-remote-on');
  });

  it('says it is reconnecting when the server goes quiet, and connected once it answers again', async function () {
    this.timeout(4 * 60_000);
    await closeSettingsPanel();
    await openThisDeviceSettings();
    await waitForNode((s) => s.state === 'online');
    await waitForFreshText('devices.thisDevice.status', 'Connected.');
    // SIGSTOP: the socket stays open and nothing more arrives on it, which is
    // how a path that died behind a relay (the tsnet proxy) looks to the
    // node. No close ever comes; the node has to notice the silence itself,
    // three of this run's 2 s pings (standup.ts NODE_PING_MS).
    pauseServer();
    const quiet = await waitForNode((s) => s.state === 'connecting', 30_000);
    expect(quiet.reason).toBe('reconnecting to the server');
    await waitForFreshText('devices.thisDevice.status', 'Reconnecting');
    await shot('device-node-server-quiet');

    resumeServer();
    await waitForNode((s) => s.state === 'online', 2 * 60_000);
    await waitForFreshText('devices.thisDevice.status', 'Connected.');
    await browser.waitUntil(async () => (await myDevices(creds)).some((d) => d.online), {
      timeout: 30_000,
      timeoutMsg: 'the server never listed the device as connected again',
    });
  });

  it('stops the node on sign-out, and the server sees the device leave', async function () {
    this.timeout(2 * 60_000);
    await signOut();
    await waitForNode((s) => s.state !== 'online' && s.state !== 'starting' && s.state !== 'connecting', 30_000);
    await browser.waitUntil(async () => !(await myDevices(creds)).some((d) => d.online), {
      timeout: 30_000,
      timeoutMsg: 'the server still lists the device as connected after sign-out',
    });
  });
});
