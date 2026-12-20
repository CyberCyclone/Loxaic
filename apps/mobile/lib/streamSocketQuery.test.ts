import { describe, expect, it } from 'vitest';
import { streamSocketQuery } from '@loxaic/api-client';

/**
 * The query a chat or agent socket is opened with.
 *
 * `device_id` is the whole of the server's ability to suppress a notification on
 * the device that is already looking at the thread
 * (`apps/server/src/notifications/focus.ts`): a socket that omitted it is
 * accepted, works, and silently wakes that device for every finished run. So it
 * is pinned here, where a dropped parameter fails a test instead of shipping.
 */
describe('streamSocketQuery', () => {
  it('names the device when one is given', () => {
    const q = streamSocketQuery('tok', { deviceId: 'abc-123' });
    expect(q).toContain('token=tok');
    expect(q).toContain('device_id=abc-123');
  });

  it('carries the capability claim beside it, as the chat socket needs', () => {
    const q = streamSocketQuery('tok', { caps: 'location', deviceId: 'abc-123' });
    expect(q).toContain('caps=location');
    expect(q).toContain('device_id=abc-123');
  });

  it('omits the parameter rather than sending an empty one', () => {
    // An empty `device_id` is what the server reads as "no device", the same as
    // absent — but a literal `device_id=` in every URL is how a bug hides.
    expect(streamSocketQuery('tok', { deviceId: null })).not.toContain('device_id');
    expect(streamSocketQuery('tok', { deviceId: '   ' })).not.toContain('device_id');
    expect(streamSocketQuery('tok')).not.toContain('device_id');
  });

  it('encodes both values so neither can append a parameter', () => {
    const q = streamSocketQuery('a&b=c', { deviceId: 'x&admin=true' });
    // One `&` in the whole string: the one between the two parameters. Anything
    // else would be a parameter the value itself wrote.
    expect(q.match(/&/g)).toHaveLength(1);
    expect(q).toBe('token=a%26b%3Dc&device_id=x%26admin%3Dtrue');
  });
});
