/**
 * Which push-service endpoints this server will POST to.
 *
 * A Web Push subscription is **a URL supplied by the signed-in user**, and the
 * server POSTs to it every time something happens in one of their conversations.
 * Without a policy that is a server-side request forgery with a friendly face:
 * register `{"endpoint":"http://127.0.0.1:4002/…"}` and the server will call its
 * own llama.cpp router, a cloud metadata address, or a host on the operator's
 * tailnet, on a schedule the attacker sets by finishing runs.
 *
 * Two checks, because one is not enough:
 *
 * 1. **`endpointRefusal`**, on registration and again before a send: the scheme,
 *    and a host written as an address. Cheap, and it answers a bad registration
 *    with a reason the client can show.
 * 2. **`pushAgent`**, at connect time, using the same resolver as the agent's own
 *    outbound fetches (`agent/address-guard.ts`): every A/AAAA record must be
 *    public, and the name is resolved *inside* the connection. A host that
 *    answers public for a check and private for the send — DNS rebinding, which
 *    is why a lookup at registration time proves nothing — has nothing to exploit.
 *
 * An endpoint may legitimately be an insecure or private address on a deployment
 * that runs its own relay on a LAN or tailnet (a self-hosted gateway, a reverse
 * proxy with no public certificate). `LOXAIC_WEBPUSH_ALLOW_INSECURE_ENDPOINT=1`
 * says so, once, for the whole server. It is the operator's network, and the
 * alternative would be that Loxaic cannot drive a self-hosted relay at all. It
 * risks reachability rather than content: the payload is still encrypted to the
 * subscription, and an attacker who can register a token on someone else's
 * account already has their notifications.
 */
import { Agent } from "node:https";
import { isIP } from "node:net";
import { guardedLookup, isBlockedAddress } from "../../agent/address-guard.ts";

/** The env var that relaxes both rules. Read at call time, like every other
 * env-derived seam, so a test can pin it per case. */
export const ALLOW_INSECURE_ENDPOINT_ENV = "LOXAIC_WEBPUSH_ALLOW_INSECURE_ENDPOINT";

export function insecureEndpointsAllowed(): boolean {
  const raw = process.env[ALLOW_INSECURE_ENDPOINT_ENV];
  return raw === "1" || raw?.toLowerCase() === "true";
}

const RELAX_HINT = " (set LOXAIC_WEBPUSH_ALLOW_INSECURE_ENDPOINT for a relay on your own network)";

/**
 * Is this endpoint one we will send to? Returns null when it is, or the reason
 * it is not.
 *
 * A *hostname* is deliberately not decided here: only a lookup can tell a public
 * name from a private one, and a lookup here would be a lookup the connection
 * does not share — the rebinding hole. What can be judged without one is the
 * scheme and a host already spelled as an address.
 */
export function endpointRefusal(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "the subscription's endpoint is not a valid URL";
  }
  const relaxed = insecureEndpointsAllowed();
  if (url.protocol !== "https:" && !(relaxed && url.protocol === "http:")) {
    return relaxed
      ? "the endpoint must be an http: or https: URL"
      : "the endpoint must be an https: URL" + RELAX_HINT;
  }
  // Strip the brackets of a literal IPv6 and any zone id (`fe80::1%en0`), which
  // names an interface and says nothing about where the address points.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!host) return "the endpoint has no host";
  const family = isIP(host);
  if (!family) {
    // A name. Loopback names are refused on sight because they need no lookup to
    // recognise and the resolver would otherwise be asked about them anyway.
    if (!relaxed && (host === "localhost" || host.endsWith(".localhost"))) {
      return "the endpoint cannot be this machine" + RELAX_HINT;
    }
    return null;
  }
  // A literal address, judged as an address. `isBlockedAddress` is the same table
  // the resolver uses — loopback, RFC1918, link-local (so the metadata IP), CGNAT,
  // multicast, and every way an IPv4 can ride inside an IPv6.
  if (!relaxed && isBlockedAddress(host, family)) {
    return "the endpoint cannot be a private or loopback address" + RELAX_HINT;
  }
  return null;
}

/** Is an already-parsed endpoint acceptable? Used by the sender, which must not
 * fail a send open: a subscription that was fine at registration and is refused
 * now (the operator tightened the setting) is dropped, not delivered. */
export function endpointAllowed(endpoint: string): boolean {
  return endpointRefusal(endpoint) === null;
}

/**
 * An agent that refuses to connect to a private address, for every Web Push
 * send. `web-push` accepts an `https.Agent` in its options and the address check
 * then happens in the connection itself.
 *
 * Null when the operator has opted into insecure endpoints: that setting says
 * "a relay on my own network is intended", and `guardedLookup` refuses every
 * private address with no exception list, so handing it over would ignore the
 * operator's own decision and break the case the setting exists for. Without an
 * agent, `web-push` resolves as Node does by default.
 */
let cachedAgent: Agent | null = null;
let cachedForPolicy: boolean | null = null;

export function pushAgent(): Agent | null {
  // Reused across sends (a push service is one host, and a fresh agent would
  // redo the TLS handshake for every notification), rebuilt if the setting
  // changes under us so a test that pins the env var gets the matching agent.
  const relaxed = insecureEndpointsAllowed();
  if (cachedForPolicy !== relaxed || (cachedAgent === null && !relaxed)) {
    cachedForPolicy = relaxed;
    cachedAgent = relaxed ? null : new Agent({ lookup: guardedLookup, timeout: 10_000 });
  }
  return cachedAgent;
}
