import { describe, expect, it } from 'vitest';
import { sidecarLeftovers } from './sidecarLeftovers';

describe('sidecarLeftovers', () => {
  const keys = [
    'loxaic-session-token:http://127.0.0.1:59733',
    'loxaic-session-token:http://127.0.0.1:49216',
    'loxaic-cache:http://127.0.0.1:49216|user-1|c|abc',
    'loxaic-cache:http://127.0.0.1:52952|user|',
    'loxaic-session-token:tsnet+tailscale+https://loxaic-nuke.tail47eac7.ts.net',
    'loxaic-cache:tsnet+tailscale+https://loxaic-nuke.tail47eac7.ts.net|user-1|list',
    'loxaic-session-token:http://127.0.0.1:4100',
    'loxaic-cache:http://localhost:4100|user-1|list',
    'loxaic-session-token:https://box.example',
    'loxaic-session-token',
    'loxaic-theme',
  ];

  it('names every old sidecar port, from tokens and caches alike, once each', () => {
    expect(sidecarLeftovers(keys, [4100]).sort()).toEqual([
      'http://127.0.0.1:49216',
      'http://127.0.0.1:52952',
      'http://127.0.0.1:59733',
    ]);
  });

  it("keeps a Solo or Host stack's own port, and anything not on loopback", () => {
    const left = sidecarLeftovers(keys, [4100]);
    expect(left).not.toContain('http://127.0.0.1:4100');
    expect(left).not.toContain('http://localhost:4100');
    expect(left.some((e) => !e.startsWith('http://127.0.0.1:'))).toBe(false);
  });

  it('keeps nothing on loopback when no port is kept', () => {
    expect(sidecarLeftovers(keys, [])).toContain('http://localhost:4100');
  });
});
