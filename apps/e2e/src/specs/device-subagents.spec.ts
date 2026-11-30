/**
 * Devices as model providers (#371): a sub-agent on another machine.
 *
 * The parent runs on the host's model. Left to choose (the default), it is
 * offered the device's model, labelled as running on a device, and picks it by
 * that label; with the member's "one model I choose" set to it, every child
 * runs there. The child's record says it ran on the device's model. With the
 * device gone, the child cannot start — the parent is told why, and finishes
 * without it.
 */
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { startDeviceNode, type DeviceNode } from '../helpers/deviceNode.ts';
import { tap } from '../helpers/selectors.ts';
import {
  getToolResults,
  goToSurface,
  myDevices,
  patchPrefs,
  sendInNewRun,
  signIn,
  startNewAgentRun,
  waitForRunDone,
  waitForSubAgents,
} from '../helpers/app.ts';

const MODEL = 'e2e/helper-model:Q4_K_M';

describe('sub-agents on a device’s model (#371)', () => {
  const member = uniqueCreds();
  let node: DeviceNode | null = null;
  let ref = '';

  before(async () => {
    await provisionAdmin();
    await provisionUser(member);
    node = await startDeviceNode({ token: await apiToken(member), name: 'E2E Helper Box', models: [MODEL] });
    await browser.waitUntil(async () => (await myDevices(member)).some((d) => d.online), {
      timeout: 20_000,
      timeoutMsg: 'the device never showed as connected',
    });
    const [device] = await myDevices(member);
    ref = `${device.slug}::${MODEL}`;
    await patchPrefs(member, { subagentModelMode: 'choose' });
  });

  after(async () => {
    await node?.stop();
  });

  it("offers the parent the device's model, labelled as on a device, and runs the child there when it picks it", async function () {
    this.timeout(3 * 60_000);
    await signIn(member);
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.auto');
    // The mock picks the model the tool's own labels say runs on a device.
    const convId = await sendInNewRun(member, 'Use a sub-agent on a device: say which model you are');
    const [child] = await waitForSubAgents(member, convId, 1);
    expect(child.model).toBe(ref);
    await waitForRunDone(member, convId, 60_000);
    await shot('device-subagent-chosen');
  });

  it("runs a sub-agent on the device's model while the parent stays on the host", async function () {
    this.timeout(3 * 60_000);
    // The parent stays on the host's model; its sub-agents go to the device.
    await patchPrefs(member, { subagentModelMode: 'fixed', subagentModel: ref });
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.auto');
    const convId = await sendInNewRun(member, 'Use a sub-agent: say which model you are');
    const [child] = await waitForSubAgents(member, convId, 1);
    expect(child.model).toBe(ref);
    await waitForRunDone(member, convId, 60_000);
    await shot('device-subagent-ran');
  });

  it('tells the parent why when the device is gone, and the parent carries on', async function () {
    this.timeout(3 * 60_000);
    node?.kill();
    await browser.waitUntil(async () => !(await myDevices(member)).some((d) => d.online), { timeout: 20_000 });
    await startNewAgentRun();
    await tap('agent.mode.auto');
    const convId = await sendInNewRun(member, 'Use a sub-agent: say which model you are');
    await waitForRunDone(member, convId, 60_000);
    const results = await getToolResults(member, convId);
    expect(results.some((r) => r.ok === false && r.output.includes('is not connected right now'))).toBe(true);
    await shot('device-subagent-offline');
  });
});
