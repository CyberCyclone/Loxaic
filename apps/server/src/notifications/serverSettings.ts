/**
 * Server-level notification configuration: which channels this deployment may
 * use at all, and the keys they need.
 *
 * Its own module rather than a new group in `settings.ts`, which is already
 * several hundred lines of container-engine settings and would only grow:
 * nothing here can run code on the host or spend somebody's money, so it does
 * not need that file's fail-closed treatment.
 *
 * Precedence is the same one `settings.ts` documents — **env > stored >
 * default** — and both channels default **off**. Sending a push means this
 * server makes an outbound request to a third party (Expo, or a browser's push
 * service) carrying a notification about a person's work; a fresh install must
 * not do that before an operator has chosen to.
 */
import { db, eq } from "@loxaic/db";
import { serverSettings } from "@loxaic/db/schema";

export const NOTIFICATIONS_KEY = "notifications";

export interface NotificationServerSettings {
  /** Expo Push Service: this app's installs relay to APNs and FCM through it. */
  expoPush: boolean;
  /** Browser Web Push, with the VAPID keys this server signs with. */
  webPush: boolean;
  /** `mailto:` or `https:` address the push service can reach this server at.
   * Required by Web Push; empty means web push cannot be turned on. */
  vapidSubject: string;
  /** Public VAPID key (base64url), handed to browsers. */
  vapidPublicKey: string;
  /** Private VAPID key (base64url). Encrypted at rest by `vapid.ts`. */
  vapidPrivateKeyEnc: string;
  /** ntfy: a plain pub/sub POST, no Loxaic app involved. Kept because it works
   * with no credentials at all, which the other two do not. */
  ntfy: boolean;
}

export interface NotificationServerSettingsView extends NotificationServerSettings {
  envOverrides: { expoPush: boolean; webPush: boolean; ntfy: boolean };
}

const DEFAULTS: NotificationServerSettings = {
  expoPush: false,
  webPush: false,
  vapidSubject: "",
  vapidPublicKey: "",
  vapidPrivateKeyEnc: "",
  ntfy: false,
};

let persisted: Partial<NotificationServerSettings> = {};
let loadFailed = false;

/** Env resolution is read at call time, like every env-derived seam in the
 * server: a deployment may set these in its unit file rather than in the GUI. */
function envBool(name: string): boolean | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  return raw === "1" || raw.toLowerCase() === "true";
}

function coerce(raw: unknown): Partial<NotificationServerSettings> {
  if (typeof raw !== "object" || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const out: Partial<NotificationServerSettings> = {};
  if (typeof value.expoPush === "boolean") out.expoPush = value.expoPush;
  if (typeof value.webPush === "boolean") out.webPush = value.webPush;
  if (typeof value.ntfy === "boolean") out.ntfy = value.ntfy;
  for (const field of ["vapidSubject", "vapidPublicKey", "vapidPrivateKeyEnc"] as const) {
    if (typeof value[field] === "string") out[field] = value[field];
  }
  return out;
}

export async function loadNotificationSettings(): Promise<void> {
  // Its own try, for the reason `settings.ts` gives for each of its reads: a
  // blip here must not disturb any other group, and it must fail toward *off*
  // rather than toward sending.
  try {
    const row = await db.query.serverSettings.findFirst({ where: eq(serverSettings.key, NOTIFICATIONS_KEY) });
    persisted = coerce(row?.value);
    loadFailed = false;
  } catch (err) {
    persisted = {};
    loadFailed = true;
    console.error(
      "[settings] could not read notification settings — push stays off until this is fixed: " +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

export function getNotificationSettings(): NotificationServerSettingsView {
  const stored = loadFailed ? {} : persisted;
  const expoEnv = envBool("EXPO_PUSH_ENABLED");
  const webEnv = envBool("WEB_PUSH_ENABLED");
  const ntfyEnv = envBool("NTFY_ENABLED");
  const subject = process.env.VAPID_SUBJECT;
  return {
    expoPush: expoEnv ?? (loadFailed ? false : (stored.expoPush ?? DEFAULTS.expoPush)),
    webPush: webEnv ?? (loadFailed ? false : (stored.webPush ?? DEFAULTS.webPush)),
    ntfy: ntfyEnv ?? (loadFailed ? false : (stored.ntfy ?? DEFAULTS.ntfy)),
    vapidSubject: subject ?? stored.vapidSubject ?? DEFAULTS.vapidSubject,
    vapidPublicKey: stored.vapidPublicKey ?? DEFAULTS.vapidPublicKey,
    vapidPrivateKeyEnc: stored.vapidPrivateKeyEnc ?? DEFAULTS.vapidPrivateKeyEnc,
    envOverrides: { expoPush: expoEnv !== null, webPush: webEnv !== null, ntfy: ntfyEnv !== null },
  };
}

export class NotificationSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationSettingsError";
  }
}

/** Validates and persists a change. Partial, like every other settings patch.
 * Web push refuses to be turned on without a subject: a browser's push service
 * rejects a subscription request signed without one, and the failure would
 * otherwise appear as a silent no-op on every device. */
export async function updateNotificationSettings(input: unknown): Promise<NotificationServerSettingsView> {
  if (typeof input !== "object" || input === null) throw new NotificationSettingsError("body must be an object");
  const raw = input as Record<string, unknown>;
  const env = getNotificationSettings().envOverrides;
  const patch: Partial<NotificationServerSettings> = {};

  if (typeof raw.expoPush === "boolean" && !env.expoPush) patch.expoPush = raw.expoPush;
  if (typeof raw.ntfy === "boolean" && !env.ntfy) patch.ntfy = raw.ntfy;
  if (typeof raw.webPush === "boolean" && !env.webPush) patch.webPush = raw.webPush;
  if (raw.webPush === true && !getNotificationSettings().vapidSubject) {
    throw new NotificationSettingsError("Web push needs a VAPID subject first");
  }
  if (typeof raw.vapidSubject === "string" && raw.vapidSubject.trim()) {
    patch.vapidSubject = raw.vapidSubject.trim();
  }

  const merged = { ...getNotificationSettings(), ...patch };
  await db
    .insert(serverSettings)
    .values({ key: NOTIFICATIONS_KEY, value: merged })
    .onConflictDoUpdate({ target: serverSettings.key, set: { value: merged, updatedAt: new Date() } });
  persisted = coerce(merged);
  loadFailed = false;
  return getNotificationSettings();
}

/** For tests. */
export function __resetNotificationSettingsForTest(): void {
  persisted = {};
  loadFailed = false;
}
