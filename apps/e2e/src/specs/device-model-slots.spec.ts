/**
 * Devices as model providers (#371): a device's model with two slots takes two
 * chats at once.
 *
 * A real device node offers two models, as a desktop running "Run models"
 * would: one whose preset sets `parallel = 2`, and one that sets nothing. The
 * device serves more than one model, so it can name no count for itself; the
 * host admits runs by each model's own count. A chat on the two-slot model is
 * answered while another chat holds that model; a chat on the device's other
 * model still waits for it, and says so, because two models side by side
 * would make the device load one under the other's run.
 */
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { platform, tap, waitForAbsent, waitForTextIn } from '../helpers/selectors.ts';
import { mockEcho, myDevices, sendMessage, sendOnSecondSocket, signIn, startNewThread, waitForRunDone } from '../helpers/app.ts';
import { BASE_URL } from '../../scripts/standup.ts';

const DUO = 'e2e/duo-model:Q4_K_M';
const SOLO = 'e2e/solo-model:Q4_K_M';
/** Holds a slot on its model for longer than both cases take on the slowest
 * lane; the second case stops it. */
const HOLD = 'take your time 150000';

describe("a device's model with two slots (#371)", () => {
  const member = uniqueCreds();
  let node: DeviceNode | null = null;
  let holder: Awaited<ReturnType<typeof sendOnSecondSocket>> | null = null;
  let duoRef = '';
  let soloRef = '';

  async function stillRunning(conversationId: string): Promise<boolean> {
    const res = await fetch(`${BASE_URL}/v1/conversations/${conversationId}`, {
      headers: { authorization: `Bearer ${await apiToken(member)}` },
    });
    return ((await res.json()) as { active_run?: boolean }).active_run === true;
  }

  async function newChatOn(ref: string): Promise<void> {
    await startNewThread();
    await tap('composer.model');
    await tap(`models.row.${ref}`);
    await waitForAbsent('models.dialog');
  }

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    node = await startDeviceNode({
      token: await apiToken(member),
      name: 'E2E Two Slots',
      models: [{ id: DUO, parallel: 2 }, SOLO],
    });
    await browser.waitUntil(async () => (await myDevices(member)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the device never showed as connected',
    });
    const [device] = await myDevices(member);
    duoRef = `${device.slug}::${DUO}`;
    soloRef = `${device.slug}::${SOLO}`;
    await signIn(member);
    // A chat that is waiting or replying shows a live timer, and UiAutomator2
    // otherwise waits for the screen to go idle before every lookup.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    holder?.stop();
    holder?.close();
    await node?.stop();
  });

  it('answers a second chat on the same model while the first still holds it', async function () {
    this.timeout(3 * 60_000);
    await newChatOn(duoRef);
    // Another chat of the member's, from a connection of its own, holding one
    // of the model's two slots. Started only now, so the UI steps above (slow
    // on a phone) cannot use up its hold.
    holder = await sendOnSecondSocket(member, HOLD, 'chat', undefined, duoRef);
    await sendMessage('hello beside the other chat');
    // Well inside the holder's hold: with one slot for the device this chat
    // would wait out the whole of it.
    await waitForTextIn('chat.messageList', mockEcho('hello beside the other chat'), 20_000);
    expect(await stillRunning(holder.conversationId)).toBe(true);
    await shot('device-model-slots-second-answered');
  });

  it("still holds a chat on the device's other model, says it is queued, then runs it", async function () {
    this.timeout(3 * 60_000);
    if (!holder) throw new Error('the first case left no chat holding the device');
    expect(await stillRunning(holder.conversationId)).toBe(true);

    await newChatOn(soloRef);
    await sendMessage('hello from the other model');
    await waitForTextIn('chat.status', 'Queued', 15_000);
    await waitForTextIn('chat.status', '#1');
    await shot('device-model-slots-other-model-queued');

    holder.stop();
    await waitForRunDone(member, holder.conversationId, 30_000);
    await waitForTextIn('chat.messageList', mockEcho('hello from the other model'), 30_000);
    await shot('device-model-slots-other-model-ran');
  });
});
