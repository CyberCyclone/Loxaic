/**
 * The shell's New chat, the sidebar without MCP Servers, and the agent run's
 * header: its title said once, its terminal behind the ⋮ menu.
 *
 * New chat used to only switch to the Chat screen, which then opened the
 * newest chat again — so it is checked both from another screen and from
 * Chat itself, each time by the message list going away.
 */
import { browser } from '@wdio/globals';
import { provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { byTestId, isVisible, tap, waitForAbsent, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  goToSurface,
  listConversations,
  mockEcho,
  openMcpServers,
  openSidebar,
  sendAndAwaitReply,
  sendInNewRun,
  signIn,
  waitForComposerReady,
  waitForRunDone,
} from '../helpers/app.ts';

const FIRST = 'shell tidy first chat';
const SECOND = 'shell tidy second chat';
const RUN = 'shell tidy agent run says hello';

/** Every displayed element whose text contains `text`, by its own rect. */
async function rectsContaining(text: string): Promise<{ y: number; height: number }[]> {
  const quoted = JSON.stringify(text);
  const selector = browser.isAndroid
    ? `android=new UiSelector().textContains(${quoted})`
    : browser.isIOS
      ? `-ios predicate string:label CONTAINS ${quoted} OR name CONTAINS ${quoted} OR value CONTAINS ${quoted}`
      : `//*[contains(text(), ${quoted})]`;
  const rects: { y: number; height: number }[] = [];
  for await (const el of $$(selector)) {
    if (await el.isDisplayed().catch(() => false)) {
      rects.push({ y: (await el.getLocation()).y, height: (await el.getSize()).height });
    }
  }
  return rects;
}

describe('shell: new chat, sidebar and the agent header', () => {
  const creds = uniqueCreds();

  before(async () => {
    await provisionUser(creds);
    await signIn(creds);
    await waitForComposerReady();
  });

  it('starts a new chat from another screen', async () => {
    await sendAndAwaitReply(FIRST, mockEcho(FIRST));
    await goToSurface('agent');

    await openSidebar();
    await tap('sidebar.newChat');
    await waitForComposerReady();
    // A fresh chat has no message list: the screen shows its favourites.
    await waitForAbsent('chat.messageList');
    await waitForTextIn('shell.header.title', 'Chat');
    await shot('new-chat-from-agent');
  });

  it('starts a new chat from a chat already open', async () => {
    await sendAndAwaitReply(SECOND, mockEcho(SECOND));
    await waitForVisible('chat.messageList');

    await openSidebar();
    await tap('sidebar.newChat');
    await waitForAbsent('chat.messageList');
    // Nothing was thrown away: both chats are still there.
    expect(await listConversations(creds)).toHaveLength(2);
  });

  it('has no MCP Servers in the sidebar, and reaches it from Settings', async () => {
    await openSidebar();
    await waitForVisible('sidebar.settings');
    expect(await isVisible('sidebar.nav.mcp')).toBe(false);
    await shot('sidebar-without-mcp');
    await openMcpServers();
  });

  it('shows the run title once, and the terminal in the ⋮ menu', async () => {
    await goToSurface('agent');
    const id = await sendInNewRun(creds, RUN);
    await waitForRunDone(creds, id);
    const title = (await listConversations(creds)).find((c) => c.id === id)?.title ?? '';
    expect(title.length).toBeGreaterThan(0);

    // Said in the screen's header…
    await waitForTextIn('shell.header.title', title);
    // …and not again in the row below it.
    const row = byTestId('agent.run.header');
    await row.waitForDisplayed();
    const top = (await row.getLocation()).y;
    const { height } = await row.getSize();
    const inRow = (await rectsContaining(title)).filter((r) => r.y >= top && r.y + r.height <= top + height);
    expect(inRow).toHaveLength(0);

    // The terminal is offered from the menu, not as its own header button.
    expect(await isVisible('agent.terminal.toggle')).toBe(false);
    await tap('agent.header.menu');
    await waitForVisible('agent.header.terminal');
    await shot('agent-menu-terminal');
    await tap('agent.header.terminal');
    await waitForVisible('agent.terminal.panel');
  });
});
