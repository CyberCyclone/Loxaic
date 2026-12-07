/**
 * Devices as model providers (#371): a device's own models, managed through
 * the host.
 *
 * A member's device node runs its own (fake) llama.cpp. From Settings ›
 * Devices they open "Manage models" — the Host Models screen aimed at the
 * device — find a model on the mock HuggingFace, download it onto the device
 * and switch it on; it then appears in their picker under the device. The
 * controls a device refuses from the host (the HuggingFace token, extra
 * llama.cpp options) are not offered, and the device refuses them if asked
 * anyway.
 */
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { expectNeverPresent, scrollTo, tap, typeInto, waitForFreshText, waitForFreshTextCaseless, waitForVisible } from '../helpers/selectors.ts';
import { goToSurface, myDevices, openDevices, signIn, startNewThread } from '../helpers/app.ts';
import { userApi } from '../helpers/hostModels.ts';
import { mockHf } from '../../scripts/standup.ts';

describe('managing a device’s models through the host (#371)', () => {
  const member = uniqueCreds();
  let node: DeviceNode | null = null;
  let deviceId = '';
  let slug = '';

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    node = await startDeviceNode({ token: await apiToken(member), name: 'E2E Workstation', models: [], managed: true });
    await browser.waitUntil(async () => (await myDevices(member)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the device never showed as connected',
    });
    const [device] = await myDevices(member);
    deviceId = device.id;
    slug = device.slug;
  });

  after(async () => {
    await node?.stop();
  });

  it('downloads a model onto the device and switches it on, from the Devices screen', async () => {
    const hf = mockHf();
    const id = `${hf.repos.tiny}:${hf.quants.download}`;
    await signIn(member);
    await openDevices();
    await tap(`devices.row.${deviceId}.manage`);
    await waitForFreshText('settings.header.title', 'Models on E2E Workstation');
    // Both live in the advanced section: open it, and wait for something in
    // it, so their absence is the device's and not a closed section's.
    await scrollTo('localModels.runtime.advanced');
    await tap('localModels.runtime.advanced');
    await waitForVisible('localModels.runtime.backend.auto');
    // Not offered for a device: it takes neither from the host.
    await expectNeverPresent(['localModels.runtime.hfToken', 'localModels.extraOptions.router.save'], 1_000);
    await shot('device-model-admin-advanced');
    await tap('localModels.runtime.advanced');

    await tap('localModels.tab.discover');
    await typeInto('localModels.search', 'tiny');
    await tap(`localModels.result.${hf.repos.tiny}`);
    await tap(`localModels.download.${hf.quants.download}`);
    await waitForVisible(`localModels.row.${id}`);
    // The device is not shared: an enabled model is in its owner's picker only.
    await waitForFreshText(`localModels.status.${id}`, 'Not in your picker', 90_000);
    await shot('device-model-admin-downloaded');
    await tap(`localModels.toggle.${id}`);
    await waitForFreshText(`localModels.status.${id}`, 'In your picker');

    await goToSurface('chat');
    await startNewThread();
    await tap('composer.model');
    await waitForFreshTextCaseless(`models.group.device:${deviceId}`, 'E2E Workstation (your device)', 30_000);
    await waitForVisible(`models.row.${slug}::${id}`);
    await shot('device-model-admin-in-picker');
  });

  it('refuses through the host what the device does not take from it', async () => {
    const custom = await userApi(member, `/v1/devices/${deviceId}/local-models/runtime/custom`, {
      method: 'POST',
      body: JSON.stringify({ name: 'x', url: 'https://example.test/x.tar.gz', backend: 'vulkan' }),
    });
    expect(custom.status).toBe(403);
    const token = await userApi(member, `/v1/devices/${deviceId}/local-models/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ hfToken: 'hf_secret' }),
    });
    expect(token.status).toBe(403);
  });
});
