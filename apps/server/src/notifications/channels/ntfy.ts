/**
 * ntfy: a plain POST to a topic, no Loxaic app on the other end.
 *
 * This is the oldest notification path in the product (it lived in the routine
 * scheduler) and it survives because it is the only one that needs no
 * credentials at all: an operator who will not route notification text through
 * Expo can stand up their own ntfy, subscribe their phone to `loxaic-<userId>`,
 * and get the same notifications.
 *
 * It is generic-only — the topic is public to anyone who guesses it and ntfy
 * stores nothing, but the payload is not encrypted to the reader the way Web
 * Push is, so a preview never goes here.
 */
import type { Channel, NotificationPayload } from "../types.ts";

export const DEFAULT_NTFY_URL = "http://localhost:4003";
export const NTFY_TIMEOUT_MS = 5_000;

/** The topic a person's notifications go to. Stable, because a phone's
 * subscription is set up by hand and must survive a server restart. */
export function ntfyTopic(userId: string): string {
  return `loxaic-${userId}`;
}

export type NtfySender = (url: string, body: string) => Promise<{ ok: boolean }>;

export async function sendNtfy(
  userId: string,
  payload: NotificationPayload,
  sender: NtfySender = defaultSender,
): Promise<boolean> {
  const base = process.env.NTFY_URL ?? DEFAULT_NTFY_URL;
  const url = `${base.replace(/\/$/, "")}/${ntfyTopic(userId)}`;
  const body = JSON.stringify({
    topic: ntfyTopic(userId),
    title: payload.title,
    message: payload.body,
    tags: payload.trigger === "needs_you" ? ["bell"] : ["white_check_mark"],
  });
  try {
    const res = await sender(url, body);
    return res.ok;
  } catch {
    // ntfy may not be running: it is an optional service in docker-compose and
    // is absent from the desktop app entirely.
    return false;
  }
}

async function defaultSender(url: string, body: string): Promise<{ ok: boolean }> {
  const res = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(NTFY_TIMEOUT_MS) });
  return { ok: res.ok };
}

export const ntfyChannel: Channel = {
  name: "ntfy",
  async send(payload, target) {
    return (await sendNtfy(String(target), payload)) ? "ok" : "dead";
  },
};
