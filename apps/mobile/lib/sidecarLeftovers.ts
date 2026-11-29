/**
 * What earlier desktop builds left behind for a Tailscale client.
 *
 * They filed the session token and the offline cache under the sidecar's
 * loopback address, whose port was new on every launch: one live bearer token
 * and a copy of the conversations per launch, which nothing reads any more.
 * A Solo or Host stack is also on loopback, at its own port, and its session
 * is real; those ports are kept.
 */
const TOKEN_PREFIX = 'loxaic-session-token:';
const CACHE_PREFIX = 'loxaic-cache:';
const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)$/;

/** The loopback endpoints among `keys` (token and cache keys) whose port is not in `keepPorts`. */
export function sidecarLeftovers(keys: readonly string[], keepPorts: readonly number[]): string[] {
  const endpoints = new Set<string>();
  for (const key of keys) {
    let endpoint: string | null = null;
    if (key.startsWith(TOKEN_PREFIX)) endpoint = key.slice(TOKEN_PREFIX.length);
    else if (key.startsWith(CACHE_PREFIX)) endpoint = key.slice(CACHE_PREFIX.length).split('|')[0] ?? null;
    const port = endpoint ? LOOPBACK.exec(endpoint)?.[1] : undefined;
    if (endpoint && port && !keepPorts.includes(Number(port))) endpoints.add(endpoint);
  }
  return [...endpoints];
}
