/**
 * Which Web Push endpoints the server will POST to.
 *
 * A subscription is a user-supplied URL the server dials on every notification,
 * so this is the SSRF boundary. What is pinned:
 *
 * - the obvious registrations are refused outright, including the addresses a
 *   self-hosted server keeps nearby (its own llama.cpp router on loopback, the
 *   cloud metadata address, a tailnet host);
 * - the public push services are accepted, because refusing them makes web push
 *   not work;
 * - a hostname is *not* decided here (only the connect-time resolver can, and
 *   checking it twice would be the rebinding bug);
 * - the operator's opt-in relaxes the rules it is meant to relax.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOW_INSECURE_ENDPOINT_ENV,
  endpointAllowed,
  endpointRefusal,
  insecureEndpointsAllowed,
  pushAgent,
} from "../channels/pushEndpoint.ts";

/** An unset variable and an empty one read the same way (off), and assigning
 * avoids the dynamic-`delete` lint rule; nothing restores an env var by removing
 * it here, so a case that wants the default pins `OFF` rather than deleting. */
const saved = process.env[ALLOW_INSECURE_ENDPOINT_ENV] ?? "";
const OFF = "";
afterEach(() => {
  process.env[ALLOW_INSECURE_ENDPOINT_ENV] = saved;
});

describe("endpointRefusal", () => {
  it("accepts the push services browsers actually use", () => {
    // Mozilla auto-push, Chrome/Firefox through FCM, Apple's APNs web service,
    // and Edge's. Refusing any of them is web push not working.
    for (const endpoint of [
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://web.push.apple.com/b3fy1",
      "https://notify-edge.pushservices.microsoft.com/PUSH/abc",
    ]) {
      expect(endpointRefusal(endpoint), endpoint).toBeNull();
    }
  });

  it("refuses a plain http endpoint", () => {
    // Every real push service is https, and a plaintext POST would carry the
    // encrypted payload and the VAPID Authorization header in the clear.
    expect(endpointRefusal("http://push.example/abc")).toContain("https:");
  });

  it("refuses loopback, where this server's own services live", () => {
    // The review's exact case: port 4002 is the llama.cpp router.
    expect(endpointRefusal("http://127.0.0.1:4002/sdctl")).not.toBeNull();
    expect(endpointRefusal("https://127.0.0.1/x")).not.toBeNull();
    expect(endpointRefusal("https://[::1]/x")).not.toBeNull();
    expect(endpointRefusal("https://localhost/x")).not.toBeNull();
  });

  it("refuses the cloud metadata address", () => {
    // Link-local, and the reason a "private" filter that missed 169.254 would
    // still be a way to read a host's credentials.
    expect(endpointRefusal("http://169.254.169.254/latest/meta-data/")).not.toBeNull();
  });

  it("refuses private ranges a tailnet or LAN host would land in", () => {
    for (const endpoint of [
      "https://10.0.0.5/x",
      "https://192.168.1.1/x",
      "https://172.16.0.9/x",
      // 100.64.0.0/10: Tailscale's range, so a peer of the operator's mesh.
      "https://100.101.102.103/x",
    ]) {
      expect(endpointRefusal(endpoint), endpoint).not.toBeNull();
    }
  });

  it("refuses an IPv6 that carries a private IPv4 inside it", () => {
    // The mapping `getaddrinfo` and URL parsers both produce for 127.0.0.1, the
    // spelling a dotted-form filter never saw.
    expect(endpointRefusal("https://[::ffff:127.0.0.1]/x")).not.toBeNull();
    expect(endpointRefusal("https://[::1]/x")).not.toBeNull();
  });

  it("refuses a non-URL and a URL with no host", () => {
    expect(endpointRefusal("not a url")).not.toBeNull();
    expect(endpointRefusal("https://")).not.toBeNull();
    expect(endpointRefusal("file:///etc/passwd")).not.toBeNull();
  });

  it("leaves a hostname to the connect-time resolver", () => {
    // A name is not decided here. The one that resolves to a private address is
    // refused by the agent, where the answer is the address actually dialled —
    // deciding it here instead would be the rebinding bug.
    expect(endpointRefusal("https://internal.example/x")).toBeNull();
  });

  it("says what to do, not just no", () => {
    // A rejected registration is a client-facing 400; the operator's opt-in has
    // to be discoverable from the message.
    expect(endpointRefusal("http://127.0.0.1:4002/")).toContain("LOXAIC_WEBPUSH_ALLOW_INSECURE_ENDPOINT");
  });
});

describe("the insecure-endpoint opt-in", () => {
  it("is off unless the operator sets it", () => {
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = OFF;
    expect(insecureEndpointsAllowed()).toBe(false);
  });

  it("reads 1 and true, and nothing else", () => {
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "1";
    expect(insecureEndpointsAllowed()).toBe(true);
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "TRUE";
    expect(insecureEndpointsAllowed()).toBe(true);
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "0";
    expect(insecureEndpointsAllowed()).toBe(false);
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "";
    expect(insecureEndpointsAllowed()).toBe(false);
  });

  it("lets a self-hosted relay on the LAN through", () => {
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "1";
    expect(endpointRefusal("http://192.168.1.50:8080/push/abc")).toBeNull();
    expect(endpointRefusal("https://100.101.102.103/push")).toBeNull();
  });

  it("still refuses a scheme that is not http at all", () => {
    // The opt-in is about the network, not about letting anything through.
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "1";
    expect(endpointRefusal("file:///etc/passwd")).not.toBeNull();
    expect(endpointAllowed("gopher://push.example")).toBe(false);
  });
});

describe("pushAgent", () => {
  it("guards the connection by default", () => {
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = OFF;
    // An agent, because the address check has to happen inside the connection.
    expect(pushAgent()).not.toBeNull();
  });

  it("steps aside when the operator opted into insecure endpoints", () => {
    // `guardedLookup` refuses every private address with no exception list, so
    // keeping it on would ignore the setting and break the case it exists for.
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "1";
    expect(pushAgent()).toBeNull();
    process.env[ALLOW_INSECURE_ENDPOINT_ENV] = "0";
    expect(pushAgent()).not.toBeNull();
  });
});
