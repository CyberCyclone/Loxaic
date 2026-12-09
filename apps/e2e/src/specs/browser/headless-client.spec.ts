/**
 * A headless install joining a host: the real `headless.js --join`, then the
 * real headless client (executor, and the device node with "Run models" on),
 * against this run's server, seen from Settings › Devices in the browser.
 *
 * A machine with no screen (a GPU box in a cupboard) has no desktop window to
 * sign in through; this is how it becomes one of its owner's devices. Covered:
 * a refused sign-in leaves nothing behind; once joined it is listed as a
 * desktop and a device; the owner switches its models off and on from here; it
 * rides out the host freezing; and a sign-out on the host stops it, with exit
 * code 2 so a service unit does not restart it.
 *
 * Web only: the browser side is the Devices page every lane already covers
 * (devices.spec.ts, desktops.spec.ts); what is new runs on the lane machine.
 * Needs the server payload: `pnpm --filter @loxaic/desktop build:server`.
 */
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../../helpers/auth.ts';
import { shot } from '../../helpers/screenshot.ts';
import { headlessClient, joinHeadless, type HeadlessClient } from '../../helpers/headlessClient.ts';
import { pauseServer, resumeServer } from '../../helpers/server.ts';
import { isSwitchOn, tap, waitForAbsent, waitForFreshText } from '../../helpers/selectors.ts';
import { myDesktops, myDevices, openDevices, signIn } from '../../helpers/app.ts';
import { BASE_URL } from '../../../scripts/standup.ts';

const ON_LINE = 'On. Its models are offered here once it has connected.';
const OFF_LINE = 'Off. Turn it on to run models on that desktop and use them here.';

interface DeviceRow { id: string; name: string; online: boolean; instance_id?: string }

async function deviceFor(member: Parameters<typeof myDevices>[0], instanceId: string): Promise<DeviceRow | undefined> {
  return ((await myDevices(member)) as DeviceRow[]).find((d) => d.instance_id === instanceId);
}

describe('a headless install joins a host', () => {
  const member = uniqueCreds();
  let client: HeadlessClient | null = null;

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
  });

  after(async () => {
    resumeServer();
    await client?.stop();
  });

  it('refuses a wrong password and writes nothing', async () => {
    const refused = headlessClient();
    try {
      const { code, output } = await joinHeadless(refused.dataDir, { email: member.email, password: `${member.password}-wrong` });
      expect(code).toBe(1);
      expect(output).toContain('Sign-in refused');
      expect(output).not.toContain(member.password);
      expect(() => refused.config()).toThrow();
      expect(refused.sessionToken()).toBeNull();
    } finally {
      await refused.stop();
    }
  });

  it('joins, then is listed as one of the member’s desktops and devices, with its models on', async function () {
    this.timeout(180_000);
    client = headlessClient({ sessionCheckMs: 2_000 });
    const { code, output } = await joinHeadless(client.dataDir, { email: member.email, password: member.password, runModels: true });
    expect(code).toBe(0);
    expect(output).toContain(`Signed in to ${BASE_URL}`);
    expect(output).not.toContain(member.password);
    expect(client.config()).toMatchObject({ mode: 'client', client: { hostUrl: BASE_URL, runModels: true } });
    expect(client.sessionToken()).toBeTruthy();

    client.start();
    await client.waitForLine('[client] executor online', 90_000);
    await client.waitForLine('[client] models online', 120_000);
    const instanceId = client.config().instanceId;
    await browser.waitUntil(async () => (await deviceFor(member, instanceId))?.online === true, {
      timeout: 30_000,
      timeoutMsg: 'the headless install never showed as a connected device',
    });

    await signIn(member);
    await openDevices();
    await waitForFreshText(`devices.desktop.${instanceId}.status`, ON_LINE);
    expect(await isSwitchOn(`devices.desktop.${instanceId}.runModels`)).toBe(true);
    const device = await deviceFor(member, instanceId);
    await waitForFreshText(`devices.row.${device?.id ?? ''}.status`, 'Connected');
    await shot('headless-client-joined');
  });

  it('switches its models off and on from here, and the machine follows', async function () {
    this.timeout(120_000);
    const instanceId = client?.config().instanceId ?? '';
    const device = await deviceFor(member, instanceId);

    await tap(`devices.desktop.${instanceId}.runModels`);
    await waitForFreshText(`devices.desktop.${instanceId}.status`, OFF_LINE);
    await client?.waitForLine('turned off from another of your devices');
    expect(client?.config().client?.runModels).toBeUndefined();
    await waitForFreshText(`devices.row.${device?.id ?? ''}.status`, 'Not connected', 30_000);

    await tap(`devices.desktop.${instanceId}.runModels`);
    await waitForFreshText(`devices.desktop.${instanceId}.status`, ON_LINE);
    await client?.waitForLine('turned on from another of your devices');
    expect(client?.config().client?.runModels).toBe(true);
    await waitForFreshText(`devices.row.${device?.id ?? ''}.status`, 'Connected', 60_000);
    expect((await myDesktops(member)).find((d) => d.id === instanceId)?.run_models).toBe(true);
  });

  it('rides out the host freezing, with no restart', async function () {
    this.timeout(180_000);
    const instanceId = client?.config().instanceId ?? '';
    const pid = client?.pid();
    pauseServer();
    // Long enough for its sockets to give up on a host that says nothing.
    await new Promise((r) => setTimeout(r, 45_000));
    resumeServer();
    await browser.waitUntil(async () => (await deviceFor(member, instanceId))?.online === true, {
      timeout: 90_000,
      timeoutMsg: 'the headless install never came back after the host thawed',
    });
    expect(client?.pid()).toBe(pid);
    expect(client?.sessionToken()).toBeTruthy();
  });

  it('stops, signed out, with exit code 2 when the host signs its session out', async function () {
    this.timeout(120_000);
    const instanceId = client?.config().instanceId ?? '';
    const token = client?.sessionToken() ?? '';
    const res = await fetch(`${BASE_URL}/api/auth/sign-out`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    expect(res.ok).toBe(true);
    expect(await client?.exited()).toBe(2);
    expect(client?.lines.join('\n')).toContain('Signed out');
    expect(client?.sessionToken()).toBeNull();
    // The member is still signed in here; only the machine was signed out.
    expect(await apiToken(member)).toBeTruthy();
    await waitForAbsent(`devices.desktop.${instanceId}`, 30_000);
    const device = await deviceFor(member, instanceId);
    expect(device?.online).toBe(false);
  });
});
