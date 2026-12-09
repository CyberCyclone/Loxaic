// Headless client commands: join a host, sign out, and the "Run models on
// this device" switch, for an install nobody sits in front of. One-shot: each
// changes config.json / secrets.json and exits, and the service that runs the
// install (headless.js with no flags) picks the change up when it restarts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { buildConfig, hostUrlCandidates, loadConfig, saveConfig } from "./supervisor/config.js";
import { withRunModels } from "./supervisor/node.js";
import {
  ClientSessionError,
  clearClientSession,
  signIn as defaultSignIn,
  signOut as defaultSignOut,
  storeClientSession,
} from "./supervisor/client-session.js";
import { readSecrets } from "./supervisor/secrets.js";

/** Whether this data directory's own server is running (a Solo or Host stack
 * started from it): its pid file names a live process. Joining underneath it
 * would hand its database to the device node while it still serves. */
export function serverRunning(dataDir, { isAlive = pidAlive } = {}) {
  let pid;
  try {
    pid = Number(readFileSync(path.join(dataDir, "server.pid"), "utf8").trim());
  } catch {
    return false;
  }
  return Number.isInteger(pid) && pid > 0 && isAlive(pid);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive, someone else's. Not ours to judge, but not gone either.
    return err?.code === "EPERM";
  }
}

/**
 * A terminal's questions. `ask` echoes, `askHidden` does not (a password).
 * Built on the process's stdin/stdout by default; the tests pass their own.
 */
export function terminalPrompter({ input = process.stdin, output = process.stderr } = {}) {
  let lines = null;
  let rl = null;
  /** Non-TTY input (a pipe): answers are read a line at a time, in order. */
  const nextLine = () => {
    if (!rl) {
      rl = createInterface({ input, terminal: false });
      lines = rl[Symbol.asyncIterator]();
    }
    return lines.next().then((r) => (r.done ? null : r.value));
  };
  return {
    isInteractive: Boolean(input.isTTY),
    async ask(question) {
      output.write(question);
      const answer = await nextLine();
      return answer === null ? null : answer.trim();
    },
    async askHidden(question) {
      output.write(question);
      if (!input.isTTY || typeof input.setRawMode !== "function") return nextLine();
      // Raw mode, nothing echoed: readline would print each character.
      return new Promise((resolve, reject) => {
        let value = "";
        input.setRawMode(true);
        input.resume();
        const onData = (chunk) => {
          for (const ch of String(chunk)) {
            if (ch === "\r" || ch === "\n" || ch === "\u0004") {
              finish();
              resolve(value);
              return;
            }
            if (ch === "\u0003") {
              finish();
              reject(new ClientSessionError("Cancelled."));
              return;
            }
            if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
            else value += ch;
          }
        };
        const finish = () => {
          input.off("data", onData);
          input.setRawMode(false);
          input.pause();
          output.write("\n");
        };
        input.on("data", onData);
      });
    },
    close() {
      rl?.close();
    },
  };
}

/**
 * `--join <hostUrl>`: sign in to a host and make this install its client.
 *
 * The password comes from the terminal, unechoed, or with `passwordStdin`
 * from the first line of stdin — never argv or env, where `ps` and shell
 * history would keep it. A Solo or Host install is asked to confirm, since it
 * stops serving whoever used it.
 *
 * Resolves with the exit code; everything it says goes to `out`.
 */
export async function join({
  dataDir,
  hostUrl: typed,
  email: givenEmail,
  passwordStdin = false,
  runModels,
  yes = false,
  prompter = terminalPrompter(),
  out = (line) => { process.stderr.write(`${line}\n`); },
  signIn = defaultSignIn,
  isServerRunning = serverRunning,
}) {
  let candidates;
  try {
    candidates = hostUrlCandidates(typed);
  } catch (err) {
    out(err instanceof Error ? err.message : String(err));
    return 2;
  }
  if (isServerRunning(dataDir)) {
    out("This install's own server is running. Stop it first (for a service: systemctl --user stop <unit>), then run --join again.");
    return 1;
  }
  const previous = loadConfig(dataDir);
  if (previous && previous.mode !== "client" && !yes) {
    out(`This install is set up as a ${previous.mode === "host" ? "Host: the people who use it lose access" : "Solo install"} once it joins ${candidates[0]}.`);
    out("Its data stays on disk; run it with --as-host again to go back.");
    if (!prompter.isInteractive) {
      out("Run --join from a terminal to confirm, or add --yes.");
      return 2;
    }
    const answer = await prompter.ask("Type yes to continue: ");
    if (answer?.toLowerCase() !== "yes") {
      out("Nothing changed.");
      return 1;
    }
  }

  if (passwordStdin === false && !prompter.isInteractive) {
    out("No terminal to ask for the password on. Run --join from `ssh -t`, or pipe it in with --password-stdin.");
    return 2;
  }
  const email = givenEmail ?? (await prompter.ask("Email: "));
  if (!email) {
    out("An email is needed to sign in.");
    return 2;
  }
  const password = await prompter.askHidden("Password: ");
  if (!password) {
    out("A password is needed to sign in.");
    return 2;
  }

  let session = null;
  let hostUrl = null;
  for (const candidate of candidates) {
    try {
      session = await signIn(candidate, { email, password });
      hostUrl = candidate;
      break;
    } catch (err) {
      // Only an unreachable address tries the next scheme; a refused
      // password is refused whatever the scheme.
      const last = candidate === candidates.at(-1);
      if (!(err instanceof ClientSessionError) || err.status !== undefined || last) {
        out(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }
  }

  const config = buildConfig(
    { mode: "client", client: { hostUrl, ...(typeof runModels === "boolean" ? { runModels } : {}) } },
    previous,
  );
  storeClientSession(dataDir, hostUrl, session.token);
  saveConfig(dataDir, config);
  out(`Signed in to ${hostUrl} as ${session.email}.`);
  out(`Run models on this device: ${config.client.runModels === true ? "on" : "off (turn it on with --run-models)"}.`);
  out("Start (or restart) the service to connect.");
  return 0;
}

/** `--sign-out`: tell the host, then forget the token here. */
export async function signOutCommand({ dataDir, out = (line) => { process.stderr.write(`${line}\n`); }, signOut = defaultSignOut }) {
  const stored = readSecrets(dataDir).clientSession;
  if (!stored?.token) {
    out("Not signed in.");
    return 0;
  }
  await signOut(stored.hostUrl, stored.token);
  clearClientSession(dataDir);
  out(`Signed out of ${String(stored.hostUrl)}. Restart the service to disconnect.`);
  return 0;
}

/** `--run-models` / `--no-run-models` on their own: move the switch. */
export function setRunModelsCommand({ dataDir, enabled, out = (line) => { process.stderr.write(`${line}\n`); } }) {
  const next = withRunModels(loadConfig(dataDir), enabled);
  if (!next) {
    out("Run models on this device is only for an install that has joined a host (--join).");
    return 2;
  }
  saveConfig(dataDir, next);
  out(`Run models on this device: ${enabled ? "on" : "off"}. Restart the service to apply it.`);
  return 0;
}
