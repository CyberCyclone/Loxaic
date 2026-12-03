/**
 * Turning a desktop's "Run models" on and off from another device (#371).
 *
 * A member's desktop is signed in to this run's server: the real executor
 * process, with `helpers/desktopExecutor.ts` standing in for the desktop app
 * around it. From Settings › Devices elsewhere, the member sees it and its
 * switch, and flipping the switch asks that desktop, which moves its own
 * switch and says so. A desktop that can't run models for this server, and
 * another person's, are never offered; a desktop that doesn't answer leaves
 * the switch where it was.
 */
import { adminCreds, apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDesktopExecutor, type DesktopExecutor } from '../helpers/desktopExecutor.ts';
import { isSwitchOn, tap, waitForAbsent, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import { askDesktopRunModels, myDesktops, openDevices, signIn, signOut } from '../helpers/app.ts';

const OFF_LINE = 'Off. Turn it on to run models on that desktop and use them here.';
const ON_LINE = 'On. Its models are offered here once it has connected.';

describe('your desktops, from another device (#371)', () => {
  const member = uniqueCreds();
  let desktop: DesktopExecutor | null = null;
  let elsewhere: DesktopExecutor | null = null;

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    const token = await apiToken(member);
    desktop = await startDesktopExecutor({ token, name: 'E2E Gaming PC', node: { available: true, enabled: false }, apply: true });
    // Signed in, but a client of some other server (or a solo install): its
    // switch would do nothing for this one.
    elsewhere = await startDesktopExecutor({ token, name: 'E2E Other Box', node: { available: false, enabled: false }, apply: true });
    await browser.waitUntil(async () => (await myDesktops(member)).some((d) => d.id === desktop?.id), {
      timeout: 20_000,
      timeoutMsg: 'the desktop never showed as signed in',
    });
  });

  after(async () => {
    await desktop?.stop();
    await elsewhere?.stop();
  });

  it('lists the desktop with its switch off, and leaves out one that cannot run models here', async () => {
    const id = desktop?.id ?? '';
    await signIn(member);
    await openDevices();
    await waitForFreshText(`devices.desktop.${id}.name`, 'E2E Gaming PC');
    await waitForFreshText(`devices.desktop.${id}.status`, OFF_LINE);
    expect(await isSwitchOn(`devices.desktop.${id}.runModels`)).toBe(false);
    await waitForAbsent(`devices.desktop.${elsewhere?.id ?? ''}`);
    await shot('desktops-off');
  });

  it('turns it on from here: the desktop is asked, moves its switch, and this screen says so', async () => {
    const id = desktop?.id ?? '';
    await tap(`devices.desktop.${id}.runModels`);
    await waitForFreshText(`devices.desktop.${id}.status`, ON_LINE);
    expect(await isSwitchOn(`devices.desktop.${id}.runModels`)).toBe(true);
    expect(desktop?.asked).toEqual([true]);
    expect((await myDesktops(member)).find((d) => d.id === id)?.run_models).toBe(true);
    await shot('desktops-on');
  });

  it('follows the desktop when its owner turns it off at the machine', async () => {
    const id = desktop?.id ?? '';
    desktop?.setNode({ available: true, enabled: false });
    // The screen polls; nothing was asked of the desktop this time.
    await waitForFreshText(`devices.desktop.${id}.status`, OFF_LINE);
    expect(await isSwitchOn(`devices.desktop.${id}.runModels`)).toBe(false);
    expect(desktop?.asked).toEqual([true]);
  });

  it('drops the desktop when it signs out', async () => {
    const id = desktop?.id ?? '';
    await desktop?.stop();
    await waitForAbsent(`devices.desktop.${id}`, 20_000);
  });

  it('leaves the switch where it was when the desktop never answers', async function () {
    this.timeout(90_000);
    const silent = await startDesktopExecutor({
      token: await apiToken(member),
      name: 'E2E Silent PC',
      node: { available: true, enabled: false },
      apply: false,
    });
    try {
      await waitForVisible(`devices.desktop.${silent.id}.runModels`, 20_000);
      await tap(`devices.desktop.${silent.id}.runModels`);
      await browser.waitUntil(() => silent.asked.length === 1, { timeout: 10_000, timeoutMsg: 'the desktop was never asked' });
      // The server waits 15 s for the desktop, then gives up and says so.
      await waitForTextIn('shell.toast', 'E2E Silent PC did not answer within 15s', 30_000);
      await waitForFreshText(`devices.desktop.${silent.id}.status`, OFF_LINE);
      expect(await isSwitchOn(`devices.desktop.${silent.id}.runModels`)).toBe(false);
      expect((await myDesktops(member)).find((d) => d.id === silent.id)?.run_models).toBe(false);
    } finally {
      await silent.stop();
    }
  });

  it('lets the last of two quick requests win: both reach the desktop in order, and the first is told it was replaced', async function () {
    this.timeout(60_000);
    // A desktop that answers only when told to, so "on" is still on its way
    // when "off" arrives, and the switch still reads off.
    const slow = await startDesktopExecutor({
      token: await apiToken(member),
      name: 'E2E Slow PC',
      node: { available: true, enabled: false },
      apply: false,
    });
    try {
      await browser.waitUntil(async () => (await myDesktops(member)).some((d) => d.id === slow.id), { timeout: 20_000 });
      const first = askDesktopRunModels(member, slow.id, true);
      await browser.waitUntil(() => slow.asked.length === 1, { timeout: 10_000, timeoutMsg: '"on" never reached the desktop' });
      const second = askDesktopRunModels(member, slow.id, false);
      await browser.waitUntil(() => slow.asked.length === 2, { timeout: 10_000, timeoutMsg: '"off" never reached the desktop' });
      expect(slow.asked).toEqual([true, false]);
      const replaced = await first;
      expect(replaced.status).toBe(409);
      expect(replaced.body.error).toContain('A newer request turned "Run models" off on E2E Slow PC.');
      // The desktop applies them in the order they came; "off" is answered last.
      slow.setNode({ available: true, enabled: true });
      slow.setNode({ available: true, enabled: false });
      expect(await second).toEqual({ status: 200, body: expect.objectContaining({ run_models: false }) as unknown });
      expect((await myDesktops(member)).find((d) => d.id === slow.id)?.run_models).toBe(false);
    } finally {
      await slow.stop();
    }
  });

  it("never offers someone else's desktop, an admin's view included", async function () {
    this.timeout(90_000);
    const theirs = await startDesktopExecutor({
      token: await apiToken(member),
      name: 'E2E Member PC',
      node: { available: true, enabled: false },
      apply: true,
    });
    try {
      await signOut();
      await signIn(adminCreds());
      await openDevices();
      // The admin has no devices of their own: once that is said, the same
      // load has asked for their desktops too.
      await waitForVisible('devices.empty');
      await waitForAbsent(`devices.desktop.${theirs.id}`);
      expect(theirs.asked).toEqual([]);
    } finally {
      await theirs.stop();
    }
  });
});
