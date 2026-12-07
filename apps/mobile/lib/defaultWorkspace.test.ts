import { describe, expect, it } from 'vitest';
import type { ExecutorView } from '@loxaic/api-client';
import { defaultWorkspaceChoice, SERVER_WORKSPACE } from './defaultWorkspace';

const machine = (over: Partial<ExecutorView> = {}): ExecutorView => ({
  id: 'pc-1',
  name: "Casey's PC",
  platform: 'win32',
  capabilities: { direct: true, container: false, shell: true, makeDir: true },
  roots: ['C:/Users/Casey/Loxaic'],
  defaultRoot: 'C:/Users/Casey/Loxaic',
  connectedAt: '2026-12-07T00:00:00Z',
  ...over,
});

const here = {
  desktop: true,
  executorId: 'pc-1',
  executorOnline: true,
  newAgentsHere: true,
  defaultFolder: 'C:\\Users\\Casey\\Loxaic',
  serverExecutors: [machine()],
};

describe('where a new agent starts', () => {
  it('is a new folder in this computer’s Loxaic folder, run directly, on the desktop', () => {
    expect(defaultWorkspaceChoice(here)).toEqual({
      kind: 'local',
      executorId: 'pc-1',
      executorName: "Casey's PC",
      path: 'C:/Users/Casey/Loxaic',
      isolation: 'direct',
      newFolder: true,
    });
  });

  it('is the server everywhere but the desktop', () => {
    expect(defaultWorkspaceChoice({ ...here, desktop: false })).toBe(SERVER_WORKSPACE);
  });

  it('is the server when the switch is off', () => {
    expect(defaultWorkspaceChoice({ ...here, newAgentsHere: false })).toBe(SERVER_WORKSPACE);
  });

  it('is the server when the Loxaic folder was removed, here or as the server last heard', () => {
    expect(defaultWorkspaceChoice({ ...here, defaultFolder: null })).toBe(SERVER_WORKSPACE);
    expect(defaultWorkspaceChoice({ ...here, serverExecutors: [machine({ defaultRoot: null })] })).toBe(SERVER_WORKSPACE);
  });

  it('is the server once this machine drops off, though the server last listed it', () => {
    expect(defaultWorkspaceChoice({ ...here, executorOnline: false })).toBe(SERVER_WORKSPACE);
  });

  it('is the server until this machine is connected, and when another is', () => {
    expect(defaultWorkspaceChoice({ ...here, serverExecutors: null })).toBe(SERVER_WORKSPACE);
    expect(defaultWorkspaceChoice({ ...here, serverExecutors: [machine({ id: 'laptop-2' })] })).toBe(SERVER_WORKSPACE);
    expect(defaultWorkspaceChoice({ ...here, executorId: null })).toBe(SERVER_WORKSPACE);
  });

  it('is the server for a machine that cannot make the folder, or run a command', () => {
    expect(defaultWorkspaceChoice({ ...here, serverExecutors: [machine({ capabilities: { direct: true, container: false } })] })).toBe(SERVER_WORKSPACE);
    expect(
      defaultWorkspaceChoice({ ...here, serverExecutors: [machine({ capabilities: { direct: true, container: false, shell: false, makeDir: true } })] }),
    ).toBe(SERVER_WORKSPACE);
  });
});
