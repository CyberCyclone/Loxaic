import { readSecrets, updateSecrets } from "./secrets.js";

/**
 * A headless client's session with its host: signing in, out, and checking
 * the session is still good. The desktop app's renderer holds its own session
 * and hands the token to the main process; a headless install has no renderer,
 * so the token is kept here, in secrets.json (0600) under `clientSession`,
 * filed under the host it belongs to — never config.json, argv, env or logs.
 *
 * `fetchImpl` is injectable so the tests can stand in for the host.
 */

const REQUEST_TIMEOUT_MS = 15_000;

const trimSlash = (url) => url.replace(/\/+$/, "");

/** Thrown with a message meant for the person at the terminal. */
export class ClientSessionError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = "ClientSessionError";
    this.status = status;
  }
}

async function errorMessage(res) {
  try {
    const body = await res.json();
    if (typeof body?.message === "string" && body.message) return body.message;
    if (typeof body?.error === "string" && body.error) return body.error;
  } catch {
    // Not JSON: fall through to the status.
  }
  return `HTTP ${String(res.status)}`;
}

/**
 * Sign in to `hostUrl` with an email and password. Resolves with
 * `{ token, email }`; rejects with a ClientSessionError whose message says
 * why, for a wrong password, a suspended account, or a password that must be
 * changed first (which a headless install cannot do: there is no screen).
 */
export async function signIn(hostUrl, { email, password }, { fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${trimSlash(hostUrl)}/api/auth/sign-in`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ClientSessionError(`Could not reach ${hostUrl}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    throw new ClientSessionError(`Sign-in refused: ${await errorMessage(res)}`, { status: res.status });
  }
  const body = await res.json().catch(() => null);
  const token = typeof body?.token === "string" ? body.token : null;
  if (!token) throw new ClientSessionError("Sign-in answered without a session token. Is that a Loxaic host?");
  if (body.user?.mustChangePassword === true) {
    // Leave no live session behind for a password nobody can change here.
    await signOut(hostUrl, token, { fetchImpl });
    throw new ClientSessionError(
      "This account must choose a new password first. Sign in once in the app or the web, change it, then run --join again.",
      { status: 403 },
    );
  }
  return { token, email: typeof body.user?.email === "string" ? body.user.email : email };
}

/** Best effort: a host that is down still leaves this machine signed out. */
export async function signOut(hostUrl, token, { fetchImpl = fetch } = {}) {
  try {
    await fetchImpl(`${trimSlash(hostUrl)}/api/auth/sign-out`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Unreachable host: the local token is forgotten all the same.
  }
}

/**
 * Whether the host still accepts this session: `"ok"`, `"signed-out"` (the
 * host's own 401: expired, revoked, password changed or account suspended),
 * or `"unreachable"` (anything else — a host that is down or restarting must
 * never sign this machine out). A 401 counts only with the body Loxaic's
 * `/api/auth/session` sends (routes/auth.ts): one from a proxy or SSO gateway
 * in front of the host is not the host signing this machine out, and treating
 * it so would delete the token until someone ran --join again.
 *
 * It is also what keeps the session alive: better-auth renews a session only
 * when getSession sees it, and the executor's and node's sockets look at it
 * only when they connect.
 */
export async function checkSession(hostUrl, token, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`${trimSlash(hostUrl)}/api/auth/session`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401) return (await isHostSignOut(res)) ? "signed-out" : "unreachable";
    return res.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  }
}

async function isHostSignOut(res) {
  try {
    const body = await res.json();
    return body?.error === "No session" || body?.code === "account_suspended";
  } catch {
    return false;
  }
}

/** The stored token for `hostUrl`, or null (none, or one for another host). */
export function readClientSession(dataDir, hostUrl) {
  const stored = readSecrets(dataDir).clientSession;
  if (!stored || typeof stored.token !== "string" || !stored.token) return null;
  if (typeof stored.hostUrl !== "string" || trimSlash(stored.hostUrl) !== trimSlash(hostUrl)) return null;
  return stored.token;
}

export function storeClientSession(dataDir, hostUrl, token) {
  updateSecrets(dataDir, { clientSession: { hostUrl, token } });
}

export function clearClientSession(dataDir) {
  if (readSecrets(dataDir).clientSession === undefined) return;
  updateSecrets(dataDir, { clientSession: null });
}
