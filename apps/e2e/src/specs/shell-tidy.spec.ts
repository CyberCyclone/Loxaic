/**
 * The shell's New chat, the sidebar without MCP Servers, and the agent run's
 * header: its title said once, its terminal behind the ⋮ menu.
 *
 * New chat used to only switch to the Chat screen, which then opened the
 * newest chat again — so it is checked both from another screen and from
 * Chat itself, each time by the message list going away.
 */
import { provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { isTextBeside, isVisible, tap, tapMenuItem, waitForAbsent, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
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

const FIRST = 'first chat about apples';
const SECOND = 'second chat about pears';
const RUN = 'tidy header run says hello';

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
    // …and not again in the run's status row below it. The row is the run
    // pane's: from its header's first control (the menu button where the
    // sidebar is a slide-over, else the title), not the thread list beside.
    const paneStart = (await isVisible('shell.menuButton').catch(() => false)) ? 'shell.menuButton' : 'shell.header.title';
    expect(await isTextBeside('agent.run.status', title, paneStart)).toBe(false);

    // The terminal is offered from the menu, not as its own header button.
    expect(await isVisible('agent.terminal.toggle')).toBe(false);
    await tap('agent.header.menu');
    await shot('agent-menu-terminal');
    await tapMenuItem('agent.header.terminal', 'Open terminal');
    await waitForVisible('agent.terminal.panel');
  });
});
