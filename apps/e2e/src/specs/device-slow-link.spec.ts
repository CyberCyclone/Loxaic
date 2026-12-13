/**
 * A device behind a slow relay (#371).
 *
 * A Windows desktop that reached its host only through Tailscale's DERP relay
 * kept being reported "not connected" partway through an agent run. Each step
 * sends the device the whole conversation in one frame; at 426K tokens that
 * frame took longer to arrive than the heartbeat allows, the host's pings
 * waited behind it, and the host dropped a device that was busy receiving.
 *
 * Here the real device node dials through a relay that hands it 1 KB every
 * 100 ms, and a message large enough that its call (gzipped, and random text
 * barely compresses) takes about nine seconds to arrive, past both the host's
 * patience (two of this run's 2 s pings, standup.ts NODE_PING_MS) and the
 * node's (three). The reply must come back, from the device, with no word of
 * it being offline, and the node must never have dialled again.
 *
 * The other half, a device that really stops answering, is held by
 * device-models.spec.ts ("fails a reply within seconds").
 */
import { randomBytes } from 'node:crypto';
import { provisionAdmin, provisionUser, uniqueCreds, apiToken } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { replyFromElsewhere } from '../helpers/hostModels.ts';
import { expectTextAbsent, waitForTextIn } from '../helpers/selectors.ts';
import { assistantModels, getMessageTexts, listConversations, myDevices, selectThread, signIn } from '../helpers/app.ts';

const MODEL = 'e2e/relay-model:Q4_K_M';

describe('a device behind a slow relay (#371)', () => {
  const member = uniqueCreds();
  let node: DeviceNode | null = null;
  let ref = '';

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    node = await startDeviceNode({
      token: await apiToken(member),
      name: 'E2E Relayed Desktop',
      models: [MODEL],
      throttle: { bytesPerTick: 1024, tickMs: 100 },
    });
    await browser.waitUntil(async () => (await myDevices(member)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the device never showed as connected',
    });
    const [device] = await myDevices(member);
    ref = `${device.slug}::${MODEL}`;
  });

  after(async () => {
    await node?.stop();
  });

  it('answers a long conversation whose call takes longer to arrive than the heartbeat', async () => {
    const marker = `relay-${String(Date.now())}`;
    // ~120 KB of text that does not compress: ~90 KB on the wire, ~9 s.
    const content = `${marker} ${randomBytes(90 * 1024).toString('base64')}`;
    const before = new Set((await listConversations(member)).map((c) => c.id));
    const started = Date.now();
    const send = await replyFromElsewhere(member, ref, content);
    await send.done;
    send.close();
    const took = Date.now() - started;

    const conv = (await listConversations(member)).find((c) => !before.has(c.id));
    expect(conv).toBeDefined();
    const id = conv?.id ?? '';
    const texts = await getMessageTexts(member, id);
    expect(texts.some((t) => t.includes(`Echo: ${marker}`))).toBe(true);
    expect(texts.some((t) => t.includes('is not connected right now'))).toBe(false);
    expect(await assistantModels(member, id)).toEqual([ref]);
    // It did take longer than the host waits on a silent device (4–6 s).
    expect(took).toBeGreaterThan(6_000);
    expect(node?.dials()).toBe(1);

    await signIn(member);
    await selectThread(id);
    await waitForTextIn('chat.messageList', `Echo: ${marker}`, 30_000);
    await expectTextAbsent('is not connected right now');
    await shot('device-slow-link-reply');
  });
});
