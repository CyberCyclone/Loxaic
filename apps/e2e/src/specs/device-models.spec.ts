/**
 * Devices as model providers (#371): using a device's model in a chat.
 *
 * A real device node connects as a member's desktop would. The picker groups
 * its model under the machine's name and the composer says where the chosen
 * model runs; a reply is stored as answered on the device's model. Shared, it
 * reaches another member under its owner's name, and an admin's switch takes
 * it away again. A device that stops answering (SIGSTOP: a laptop lid closed)
 * fails the reply within the heartbeat window, and one that is gone is greyed
 * in the picker and cannot be picked.
 */
import { provisionAdmin, provisionUser, uniqueCreds, apiToken } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { tap, waitForAbsent, waitForFreshText, waitForFreshTextCaseless, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  assistantModels,
  listConversations,
  myDevices,
  sendMessage,
  setDeviceDisabled,
  shareDevice,
  signIn,
  signOut,
  startNewThread,
} from '../helpers/app.ts';

const MODEL = 'e2e/laptop-model:Q4_K_M';
const DISPLAY = 'laptop-model:Q4_K_M';

describe('device models in chats (#371)', () => {
  const member = uniqueCreds();
  const other = uniqueCreds();
  let node: DeviceNode | null = null;
  let deviceId = '';
  let ref = '';

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    await provisionUser(other);
    node = await startDeviceNode({ token: await apiToken(member), name: 'E2E Laptop', models: [MODEL] });
    await browser.waitUntil(async () => (await myDevices(member)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the device never showed as connected',
    });
    const [device] = await myDevices(member);
    deviceId = device.id;
    ref = `${device.slug}::${MODEL}`;
  });

  after(async () => {
    await node?.stop();
  });

  it('names the machine in the picker and the composer, and the reply runs on it', async () => {
    await signIn(member);
    await startNewThread();
    await tap('composer.model');
    await waitForFreshTextCaseless(`models.group.device:${deviceId}`, 'E2E Laptop (your device)');
    await waitForFreshText(`models.row.${ref}`, 'E2E Laptop');
    await shot('device-models-picker');
    await tap(`models.row.${ref}`);
    await waitForAbsent('models.dialog');
    await waitForFreshText('composer.model', `${DISPLAY} · E2E Laptop`);

    const before = new Set((await listConversations(member)).map((c) => c.id));
    await sendMessage('Say hello from the laptop');
    await waitForTextIn('chat.messageList', 'Echo: Say hello from the laptop');
    const conv = (await listConversations(member)).find((c) => !before.has(c.id));
    expect(conv).toBeDefined();
    expect(await assistantModels(member, conv?.id ?? '')).toEqual([ref]);
    await shot('device-models-reply');
  });

  it("reaches another member under its owner's name once shared, until an admin switches it off", async () => {
    await shareDevice(member, deviceId, true);
    await signOut();
    await signIn(other);
    await startNewThread();
    await tap('composer.model');
    await waitForFreshTextCaseless(`models.group.device:${deviceId}`, 'E2E User’s E2E Laptop');
    await shot('device-models-shared');

    await setDeviceDisabled(deviceId, true);
    await browser.refresh();
    await tap('composer.model');
    await waitForVisible('models.dialog');
    await waitForAbsent(`models.row.${ref}`);
    await setDeviceDisabled(deviceId, false);
    await shareDevice(member, deviceId, false);
    await browser.refresh();
    await signOut();
    await signIn(member);
  });

  it('fails a reply within seconds when the device stops answering', async () => {
    await startNewThread();
    await tap('composer.model');
    await tap(`models.row.${ref}`);
    await waitForAbsent('models.dialog');
    await sendMessage('take your time and say hello');
    node?.freeze();
    try {
      await waitForTextIn('chat.messageList', 'is not connected right now', 30_000);
    } finally {
      node?.thaw();
    }
    await shot('device-models-frozen');
  });

  it('greys a device that is gone, and will not pick it', async () => {
    node?.kill();
    await browser.waitUntil(async () => !(await myDevices(member)).some((d) => d.online), { timeout: 20_000 });
    await tap('composer.model');
    await waitForFreshText(`models.row.${ref}`, 'not connected');
    await shot('device-models-offline');
    await tap(`models.row.${ref}`);
    // Still open: the row is disabled.
    await waitForVisible('models.dialog');
  });
});
