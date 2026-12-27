/**
 * The VAPID keys a deployment signs its Web Push requests with.
 *
 * Generated once, the first time an admin turns web push on, and never
 * regenerated: rotating them would invalidate every subscription browsers
 * already hold, and the clients would have to re-subscribe. The private half is
 * stored encrypted, with the same helper provider API keys use
 * (`inference/provider-secrets.ts`) — a key derived from this server's own
 * secret, so a database dump alone does not let somebody send notifications to
 * this server's users' browsers.
 */
import { generateVAPIDKeys } from "web-push";
import { decryptApiKey, encryptApiKey } from "../inference/provider-secrets.ts";

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** A new pair, the private half already encrypted for storage. */
export function generateStoredVapidKeys(): { publicKey: string; privateKeyEnc: string } {
  const keys = generateVAPIDKeys();
  return { publicKey: keys.publicKey, privateKeyEnc: encryptApiKey(keys.privateKey) };
}

/** Decrypt the stored private half. Throws when the encryption key has changed
 * (the admin then regenerates, and every browser re-subscribes). */
export function decryptStoredPrivateKey(privateKeyEnc: string): string {
  return decryptApiKey(privateKeyEnc);
}
