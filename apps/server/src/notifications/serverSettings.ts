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
import { db, eq, sql } from "@loxaic/db";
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

/** `VAPID_SUBJECT`, or undefined. An empty value means unset, as `envBool` treats
 * it: `VAPID_SUBJECT=` in an operator's env file must not shadow a subject saved
 * from the admin UI. */
function envSubject(): string | undefined {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty value must fall through to the stored subject; ?? would keep "" and blank it.
  return process.env.VAPID_SUBJECT?.trim() || undefined;
}

export function getNotificationSettings(): NotificationServerSettingsView {
  const stored = loadFailed ? {} : persisted;
  const expoEnv = envBool("EXPO_PUSH_ENABLED");
  const webEnv = envBool("WEB_PUSH_ENABLED");
  const ntfyEnv = envBool("NTFY_ENABLED");
  const subject = envSubject();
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

/** The stored row as it would read with a patch applied, before env: what a
 * validation must judge. `getNotificationSettings` is the *effective* view, and
 * merging a patch onto that would persist env-derived values as if an admin had
 * chosen them (`apps/server/AGENTS.md`: patch the row, never the cache). */
function storedWith(patch: Partial<NotificationServerSettings>): NotificationServerSettings {
  return { ...DEFAULTS, ...(loadFailed ? {} : persisted), ...patch };
}

/** A web push that could actually be sent: on, with a subject the push services
 * accept and a key pair to sign with. Checked against the merged result, so a
 * request that turns web push on and supplies its own subject in the same call
 * passes, and one that turns it on with no keys fails here rather than on every
 * send. */
function webPushIsUsable(s: NotificationServerSettings): true | string {
  const subject = s.vapidSubject.trim();
  if (!subject) return "Web push needs a VAPID subject first";
  if (!subject.startsWith("mailto:") && !subject.startsWith("https:")) {
    return "The VAPID subject must be a mailto: address or an https: URL";
  }
  if (!s.vapidPublicKey || !s.vapidPrivateKeyEnc) {
    return "Web push needs VAPID keys — generate them before switching it on";
  }
  return true;
}

/** `invalid` is the request's fault (400), `envOverride` names a field the
 * environment pins (409, as every other settings route answers it), and
 * `unavailable` is a server whose boot read failed (503). */
export type NotificationSettingsErrorCode = "invalid" | "envOverride" | "unavailable";

export class NotificationSettingsError extends Error {
  readonly code: NotificationSettingsErrorCode;
  constructor(message: string, code: NotificationSettingsErrorCode = "invalid") {
    super(message);
    this.name = "NotificationSettingsError";
    this.code = code;
  }
}

const ENV_NAME = { expoPush: "EXPO_PUSH_ENABLED", webPush: "WEB_PUSH_ENABLED", ntfy: "NTFY_ENABLED" } as const;

const UNAVAILABLE = "Notification settings could not be read; nothing was saved";

/** Validates and persists a change. Partial, like every other settings patch.
 * Web push refuses to be turned on without a subject *and* keys: a browser's
 * push service rejects a subscription request signed without them, and the
 * failure would otherwise appear as a silent no-op on every device. */
export async function updateNotificationSettings(input: unknown): Promise<NotificationServerSettingsView> {
  if (typeof input !== "object" || input === null) throw new NotificationSettingsError("body must be an object");
  // A failed boot read means `persisted` is empty and says nothing about the
  // row. Merging onto it now would put empty VAPID keys over real ones, losing
  // the private half and invalidating every browser subscription — the one
  // write that must not happen until the read works again. (The merge below is
  // done in the database, so the row itself is safe either way; refusing is
  // about not *saving* a change an admin cannot see the effect of.)
  if (loadFailed) throw new NotificationSettingsError(UNAVAILABLE, "unavailable");
  const raw = input as Record<string, unknown>;
  const env = getNotificationSettings().envOverrides;
  const patch: Partial<NotificationServerSettings> = {};

  for (const field of ["expoPush", "ntfy", "webPush"] as const) {
    if (typeof raw[field] !== "boolean") continue;
    // Refused, not dropped: a write the server ignores answers 200 and looks
    // like it worked (`apps/server/AGENTS.md`: an env-pinned field answers 409).
    if (env[field]) {
      throw new NotificationSettingsError(`${field} is pinned by the ${ENV_NAME[field]} environment variable`, "envOverride");
    }
    patch[field] = raw[field];
  }
  if (typeof raw.vapidSubject === "string" && raw.vapidSubject.trim()) {
    patch.vapidSubject = raw.vapidSubject.trim();
  }

  // Validated against the row this patch would produce, not against the row
  // before it: `{ webPush: true, vapidSubject: "mailto:…" }` is a complete
  // request, and `{ webPush: true }` with no keys anywhere is not. The subject
  // judged is the one sends will sign with, so `VAPID_SUBJECT` counts: the admin
  // UI has no subject field, and the env var is how most deployments set it.
  const mergedStored = storedWith(patch);
  if (mergedStored.webPush) {
    const verdict = webPushIsUsable({ ...mergedStored, vapidSubject: envSubject() ?? mergedStored.vapidSubject });
    if (verdict !== true) throw new NotificationSettingsError(verdict);
  }

  // Only the patched fields go to the database (`|| excluded.value`, as
  // `settings.ts` does it), and the cache is set from the row that came back:
  // never merge onto the cache and write that, which is how an env-pinned value
  // gets stored as if an admin chose it.
  const [row] = await db
    .insert(serverSettings)
    .values({ key: NOTIFICATIONS_KEY, value: patch, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: serverSettings.key,
      set: { value: sql`${serverSettings.value} || excluded.value`, updatedAt: new Date() },
    })
    .returning({ value: serverSettings.value });
  persisted = coerce(row.value);
  return getNotificationSettings();
}

/** False after a failed boot read: the view then says "off, no keys" whatever
 * the row holds, and every write refuses. */
export function notificationSettingsReadable(): boolean {
  return !loadFailed;
}

/**
 * Record freshly generated VAPID keys.
 *
 * The cache is refreshed from the row that came back, in the same statement: a
 * write that left `persisted` stale made `/webpush/key` answer null until a
 * restart, and let the next settings PATCH write the stale cache over the new
 * keys.
 */
export async function storeVapidKeys(keys: { publicKey: string; privateKeyEnc: string }): Promise<void> {
  // After a failed boot read the view says "no keys" whatever the row holds, so
  // the route's "already has keys" guard cannot see them, and this write would
  // put a fresh pair over the real one: every browser subscription lost. Refused
  // until a read works, exactly as `updateNotificationSettings` is.
  if (loadFailed) throw new NotificationSettingsError(UNAVAILABLE, "unavailable");
  const patch = { vapidPublicKey: keys.publicKey, vapidPrivateKeyEnc: keys.privateKeyEnc };
  const [row] = await db
    .insert(serverSettings)
    .values({ key: NOTIFICATIONS_KEY, value: patch, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: serverSettings.key,
      set: { value: sql`${serverSettings.value} || excluded.value`, updatedAt: new Date() },
    })
    .returning({ value: serverSettings.value });
  persisted = coerce(row.value);
}

/** For tests. */
export function __resetNotificationSettingsForTest(): void {
  persisted = {};
  loadFailed = false;
}

/** For tests: the state a boot read leaves when it fails — an empty cache that
 * must not be writable over. */
export function __failNotificationLoadForTest(): void {
  persisted = {};
  loadFailed = true;
}
