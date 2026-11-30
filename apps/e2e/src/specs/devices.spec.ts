/**
 * Devices as model providers (#371): Settings › Devices.
 *
 * A real device node — the server's own `node/main.ts`, with a database of its
 * own — connects to this run's server as a member would from their desktop.
 * The member sees it listed and connected; offering it to everyone asks first
 * and then says so; it reads as offline the moment the process dies. An admin
 * sees it under everyone's devices and can switch it off, which its owner then
 * reads on their own screen.
 */
import { adminCreds, apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { adminApi } from '../helpers/hostModels.ts';
import { pauseServer, resumeServer } from '../helpers/server.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { isSwitchOn, tap, waitForFreshText, waitForTextIn, waitForVisible, waitForAbsent } from '../helpers/selectors.ts';
import { goToSurface, myDevices, openDevices, signIn, signOut } from '../helpers/app.ts';

describe('devices (#371)', () => {
  const member = uniqueCreds();
  let node: DeviceNode | null = null;
  let deviceId = '';

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    node = await startDeviceNode({
      token: await apiToken(member),
      name: 'E2E Laptop',
      models: ['e2e/tiny-device-model:Q4_K_M', 'e2e/second-device-model:Q4_K_M'],
    });
    await browser.waitUntil(async () => (await myDevices(member)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the device never showed as connected',
    });
    deviceId = (await myDevices(member))[0].id;
  });

  after(async () => {
    await node?.stop();
  });

  afterEach(() => {
    resumeServer();
  });

  it('lists a connected device to its owner, with its models counted', async () => {
    await signIn(member);
    await openDevices();
    await waitForFreshText(`devices.row.${deviceId}.name`, 'E2E Laptop');
    await waitForFreshText(`devices.row.${deviceId}.status`, 'Connected · 2 models');
    await waitForFreshText(`devices.row.${deviceId}.sharing`, 'Only you can use its models.');
    expect(await isSwitchOn(`devices.row.${deviceId}.share`)).toBe(false);
    await shot('devices-connected');
  });

  it('asks before offering the models to everyone, then says who can use them', async () => {
    await tap(`devices.row.${deviceId}.share`);
    await waitForVisible('devices.shareConfirm.dialog');
    await shot('devices-share-confirm');
    await tap('devices.shareConfirm.confirm');
    await waitForAbsent('devices.shareConfirm.dialog');
    await waitForFreshText(`devices.row.${deviceId}.sharing`, 'Everyone on this server can use its models.');
    expect((await myDevices(member))[0].shared).toBe(true);
  });

  it("shows an admin everyone's devices, and their switch reaches the owner", async () => {
    await signOut();
    await signIn(adminCreds());
    await openDevices();
    await waitForFreshText(`devices.admin.${deviceId}.status`, 'Shared with everyone');
    await shot('devices-admin');
    await tap(`devices.admin.${deviceId}.enabled`);
    await waitForFreshText(`devices.admin.${deviceId}.status`, 'Switched off by an admin');
    expect((await myDevices(member))[0].admin_disabled).toBe(true);

    await signOut();
    await signIn(member);
    await openDevices();
    await waitForFreshText(`devices.row.${deviceId}.status`, 'Switched off by an admin');
    await waitForFreshText(`devices.row.${deviceId}.sharing`, 'Nobody can use its models until an admin turns it back on.');
    await shot('devices-switched-off');

    // Back on, for the cases after this one.
    const res = await adminApi(`/v1/admin/devices/${deviceId}`, { method: 'PATCH', body: JSON.stringify({ adminDisabled: false }) });
    if (!res.ok) throw new Error(`turning the device back on failed: ${String(res.status)}`);
  });

  it("says it couldn't load the list when the server can't be reached, rather than spinning", async function () {
    this.timeout(3 * 60_000);
    await goToSurface('chat');
    pauseServer();
    await waitForTextIn('shell.offlineBanner', "Can't reach your server", 60_000);
    await openDevices();
    await waitForVisible('devices.loadError', 10_000);
    await shot('devices-unreachable');
    resumeServer();
    // And loads once it is back.
    await waitForFreshText(`devices.row.${deviceId}.name`, 'E2E Laptop', 60_000);
  });

  it('reads as not connected the moment the device goes away, and can then be forgotten', async () => {
    node?.kill();
    await waitForFreshText(`devices.row.${deviceId}.status`, 'Not connected');
    await shot('devices-offline');
    await tap(`devices.row.${deviceId}.forget`);
    await waitForVisible('devices.empty');
    expect(await myDevices(member)).toEqual([]);
  });
});
