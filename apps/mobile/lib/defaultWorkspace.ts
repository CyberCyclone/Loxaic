/**
 * Where a new agent conversation starts when nobody has chosen.
 *
 * On the desktop, with "New agents run on this computer" on, it is a new
 * folder in this machine's own Loxaic folder, run directly — like opening a
 * terminal there. Everywhere else (a phone, the web, a desktop with the
 * switch off), and whenever anything that needs is missing, it is the
 * server's sandbox, as it always was: a default that cannot work would only
 * fail on the first message.
 */
import type { ExecutorView } from '@loxaic/api-client';
import type { WorkspaceChoice } from './types';

export const SERVER_WORKSPACE: WorkspaceChoice = { kind: 'scratch' };

export function defaultWorkspaceChoice(input: {
  /** This is the desktop app. */
  desktop: boolean;
  /** This desktop's executor id, as its main process reports it. */
  executorId: string | null;
  /** This desktop's executor is connected to the server right now. The list
   * below is what the server said while it was; it goes stale the moment the
   * connection drops, and a conversation created then would be refused. */
  executorOnline: boolean;
  newAgentsHere: boolean;
  /** This desktop's Loxaic folder, while it is still approved. */
  defaultFolder: string | null;
  /** The machines the server lists as connected; null until it has said. */
  serverExecutors: ExecutorView[] | null;
}): WorkspaceChoice {
  if (!input.desktop || !input.newAgentsHere || !input.defaultFolder || !input.executorId || !input.executorOnline) {
    return SERVER_WORKSPACE;
  }
  const mine = input.serverExecutors?.find((e) => e.id === input.executorId);
  // Connected, new enough to make a folder, with a folder to make it in, and
  // able to run a command directly (a Windows machine needs Git Bash).
  if (!mine?.defaultRoot || mine.capabilities.makeDir !== true || mine.capabilities.shell === false) return SERVER_WORKSPACE;
  return {
    kind: 'local',
    executorId: mine.id,
    executorName: mine.name,
    // The server's spelling of the folder (`C:/…` from Windows), which is what
    // it checks a new folder against.
    path: mine.defaultRoot,
    isolation: 'direct',
    newFolder: true,
  };
}
