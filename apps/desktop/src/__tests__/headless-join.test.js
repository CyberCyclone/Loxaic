import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { backupPath, join, serverRunning, setRunModelsCommand, signOutCommand, terminalPrompter } from "../headless-client.js";
import { checkSession, readClientSession, signIn } from "../supervisor/client-session.js";
import { readSecrets, updateSecrets } from "../supervisor/secrets.js";

/** A stand-in host: better-auth's answers on the three routes a headless
 * client uses, and a log of what reached it. */
let host;
let requests;
let behaviour;

beforeEach(async () => {
  requests = [];
  behaviour = { password: "right-pw", mustChangePassword: false, session: 200, sessionBody: { error: "No session" } };
  host = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/auth/sign-in") {
        const { email, password } = JSON.parse(body);
        if (password !== behaviour.password) {
          res.statusCode = 401;
          res.end(JSON.stringify({ message: "Invalid email or password" }));
          return;
        }
        res.end(JSON.stringify({ token: "tok-from-host", user: { email, mustChangePassword: behaviour.mustChangePassword } }));
        return;
      }
      if (req.url === "/api/auth/sign-out") {
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.url === "/api/auth/session") {
        res.statusCode = behaviour.session;
        res.end(behaviour.session === 200 ? JSON.stringify({ session: {}, user: {} }) : JSON.stringify(behaviour.sessionBody));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
});

let dir;
afterEach(async () => {
  await new Promise((r) => host.close(r));
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

const hostUrl = () => `http://127.0.0.1:${String(host.address().port)}`;

function dataDir(config) {
  dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-join-"));
  const d = path.join(dir, "data");
  mkdirSync(d, { recursive: true });
  if (config) writeFileSync(path.join(d, "config.json"), JSON.stringify(config));
  return d;
}

/** A terminal with scripted answers; records which questions were hidden. */
function scripted({ interactive = true, answers = [], hidden = [] } = {}) {
  const asked = [];
  return {
    asked,
    isInteractive: interactive,
    ask: async (q) => { asked.push({ q, hidden: false }); return answers.shift() ?? null; },
    askHidden: async (q) => { asked.push({ q, hidden: true }); return hidden.shift() ?? null; },
  };
}

const notRunning = () => false;

describe("client-session", () => {
  it("signIn returns the token; a wrong password is refused with the host's reason", async () => {
    await expect(signIn(hostUrl(), { email: "a@b.c", password: "right-pw" })).resolves.toEqual({ token: "tok-from-host", email: "a@b.c" });
    await expect(signIn(hostUrl(), { email: "a@b.c", password: "nope" })).rejects.toThrow(/Invalid email or password/);
  });

  it("signIn refuses an account that must change its password, and signs that session out", async () => {
    behaviour.mustChangePassword = true;
    // With a status, so --join reads it as an answer and tries no other scheme.
    await expect(signIn(hostUrl(), { email: "a@b.c", password: "right-pw" })).rejects.toMatchObject({
      message: expect.stringMatching(/new password first/),
      status: 403,
    });
    expect(requests.at(-1)).toMatchObject({ url: "/api/auth/sign-out", auth: "Bearer tok-from-host" });
  });

  it("signIn says when the host cannot be reached", async () => {
    await expect(signIn("http://127.0.0.1:1", { email: "a", password: "b" })).rejects.toThrow(/Could not reach/);
  });

  it("checkSession: ok, signed-out on the host's own 401, unreachable otherwise", async () => {
    expect(await checkSession(hostUrl(), "t")).toBe("ok");
    expect(requests.at(-1)).toMatchObject({ url: "/api/auth/session", auth: "Bearer t" });
    behaviour.session = 401;
    expect(await checkSession(hostUrl(), "t")).toBe("signed-out");
    behaviour.sessionBody = { error: "Account suspended", code: "account_suspended" };
    expect(await checkSession(hostUrl(), "t")).toBe("signed-out");
    // A 401 from a proxy or SSO gateway in front of the host is not a sign-out.
    behaviour.sessionBody = { message: "Unauthorized" };
    expect(await checkSession(hostUrl(), "t")).toBe("unreachable");
    behaviour.session = 502;
    expect(await checkSession(hostUrl(), "t")).toBe("unreachable");
    expect(await checkSession("http://127.0.0.1:1", "t")).toBe("unreachable");
  });
});

describe("--join", () => {
  it("signs in, stores the token (0600) and writes a client config", async () => {
    const d = dataDir(null);
    const prompter = scripted({ answers: ["me@example.com"], hidden: ["right-pw"] });
    const lines = [];
    const code = await join({ dataDir: d, hostUrl: hostUrl(), runModels: true, prompter, out: (l) => lines.push(l), isServerRunning: notRunning });
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(path.join(d, "config.json"), "utf8"));
    expect(config).toMatchObject({ mode: "client", client: { hostUrl: hostUrl(), runModels: true } });
    expect(readClientSession(d, hostUrl())).toBe("tok-from-host");
    expect(statSync(path.join(d, "secrets.json")).mode & 0o777).toBe(0o600);
    // Neither the token nor the password is in config.json or anything said.
    const said = lines.join("\n");
    for (const secret of ["tok-from-host", "right-pw"]) {
      expect(readFileSync(path.join(d, "config.json"), "utf8")).not.toContain(secret);
      expect(said).not.toContain(secret);
    }
    expect(JSON.stringify(readSecrets(d))).not.toContain("right-pw");
    // The password was asked for without echo; the email with.
    expect(prompter.asked).toEqual([{ q: "Email: ", hidden: false }, { q: "Password: ", hidden: true }]);
    expect(said).toContain("Signed in to");
  });

  it("keeps the install's identity when a Host joins (the same device comes back)", async () => {
    const d = dataDir({ version: 1, mode: "host", instanceId: "keep-me", host: { name: "Pheonix", port: 4100, bind: "lan", db: { kind: "embedded" } } });
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["yes", "me@x"], hidden: ["right-pw"] }), out: () => {}, isServerRunning: notRunning });
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(path.join(d, "config.json"), "utf8"));
    expect(config.instanceId).toBe("keep-me");
    expect(config.mode).toBe("client");
    expect(config.host).toBeUndefined();
  });

  it("a Host that does not type yes is left as it was", async () => {
    const before = { version: 1, mode: "host", instanceId: "h", host: { name: "Pheonix", port: 4100, bind: "lan", db: { kind: "embedded" } } };
    const d = dataDir(before);
    const lines = [];
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["no"] }), out: (l) => lines.push(l), isServerRunning: notRunning });
    expect(code).toBe(1);
    expect(JSON.parse(readFileSync(path.join(d, "config.json"), "utf8"))).toEqual(before);
    expect(requests).toHaveLength(0);
    expect(lines.join("\n")).toMatch(/lose access/);
  });

  it("a Host with no terminal and no --yes is refused, untouched", async () => {
    const before = { version: 1, mode: "host", instanceId: "h", host: { name: "P", port: 4100, bind: "lan", db: { kind: "embedded" } } };
    const d = dataDir(before);
    const code = await join({ dataDir: d, hostUrl: hostUrl(), passwordStdin: true, prompter: scripted({ interactive: false, hidden: ["right-pw"] }), email: "a@b", out: () => {}, isServerRunning: notRunning });
    expect(code).toBe(2);
    expect(JSON.parse(readFileSync(path.join(d, "config.json"), "utf8"))).toEqual(before);
  });

  it("--yes with --password-stdin joins with no terminal", async () => {
    const d = dataDir({ version: 1, mode: "host", instanceId: "h", host: { name: "P", port: 4100, bind: "lan", db: { kind: "embedded" } } });
    const code = await join({ dataDir: d, hostUrl: hostUrl(), email: "a@b", passwordStdin: true, yes: true, prompter: scripted({ interactive: false, hidden: ["right-pw"] }), out: () => {}, isServerRunning: notRunning });
    expect(code).toBe(0);
  });

  it("no terminal and no --password-stdin: refused before anything is asked", async () => {
    const d = dataDir(null);
    const prompter = scripted({ interactive: false });
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter, out: () => {}, isServerRunning: notRunning });
    expect(code).toBe(2);
    expect(prompter.asked).toHaveLength(0);
  });

  it("a wrong password writes nothing", async () => {
    const d = dataDir(null);
    const lines = [];
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["wrong"] }), out: (l) => lines.push(l), isServerRunning: notRunning });
    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/Invalid email or password/);
    expect(() => readFileSync(path.join(d, "config.json"))).toThrow();
    expect(readSecrets(d).clientSession).toBeUndefined();
  });

  it("an account that must change its password writes nothing", async () => {
    behaviour.mustChangePassword = true;
    const d = dataDir(null);
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: () => {}, isServerRunning: notRunning });
    expect(code).toBe(1);
    expect(readSecrets(d).clientSession).toBeUndefined();
  });

  it("refuses while this install's own server is running", async () => {
    const d = dataDir(null);
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: () => {}, isServerRunning: () => true });
    expect(code).toBe(1);
    expect(requests).toHaveLength(0);
  });

  it("an address with no scheme is tried over https only, never falling back to http with the password", async () => {
    const d = dataDir(null);
    const bare = `127.0.0.1:${String(host.address().port)}`;
    const lines = [];
    const code = await join({ dataDir: d, hostUrl: bare, prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: (l) => lines.push(l), isServerRunning: notRunning });
    expect(code).toBe(1);
    // The plain-HTTP host never saw a sign-in: https failed, and that was all.
    expect(requests.filter((r) => r.url === "/api/auth/sign-in")).toHaveLength(0);
    expect(lines.join("\n")).toContain(`join it as http://${bare}`);
    expect(readSecrets(d).clientSession).toBeUndefined();
  });

  it("an explicit http:// address is joined as typed", async () => {
    const d = dataDir(null);
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: () => {}, isServerRunning: notRunning });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(path.join(d, "config.json"), "utf8")).client.hostUrl).toBe(hostUrl());
  });

  it("joining again signs the session it replaces out on its host", async () => {
    const d = dataDir(null);
    updateSecrets(d, { clientSession: { hostUrl: "https://old-host.example", token: "old-token" } });
    const signedOut = [];
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: () => {}, isServerRunning: notRunning, signOut: async (h, t) => { signedOut.push([h, t]); } });
    expect(code).toBe(0);
    expect(signedOut).toEqual([["https://old-host.example", "old-token"]]);
    expect(readClientSession(d, hostUrl())).toBe("tok-from-host");
  });

  it("a refused sign-in leaves the old session alone", async () => {
    const d = dataDir(null);
    updateSecrets(d, { clientSession: { hostUrl: hostUrl(), token: "old-token" } });
    const signedOut = [];
    const code = await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["wrong"] }), out: () => {}, isServerRunning: notRunning, signOut: async (h, t) => { signedOut.push([h, t]); } });
    expect(code).toBe(1);
    expect(signedOut).toEqual([]);
    expect(readClientSession(d, hostUrl())).toBe("old-token");
  });

  it("keeps a Host's own settings beside the client config, so going back restores them", async () => {
    const before = { version: 1, mode: "host", instanceId: "h", host: { name: "Pheonix", port: 4321, bind: "lan", db: { kind: "external", url: "postgres://db/loxaic" }, advertiseUrl: "https://p.example" } };
    const d = dataDir(before);
    const lines = [];
    const code = await join({ dataDir: d, hostUrl: hostUrl(), yes: true, prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: (l) => lines.push(l), isServerRunning: notRunning });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(backupPath(d), "utf8"))).toEqual(before);
    expect(JSON.parse(readFileSync(path.join(d, "config.json"), "utf8")).mode).toBe("client");
  });

  it("writes no backup when nothing changed hands (a refused sign-in)", async () => {
    const d = dataDir({ version: 1, mode: "host", instanceId: "h", host: { name: "P", port: 4100, bind: "lan", db: { kind: "embedded" } } });
    await join({ dataDir: d, hostUrl: hostUrl(), yes: true, prompter: scripted({ answers: ["a@b"], hidden: ["wrong"] }), out: () => {}, isServerRunning: notRunning });
    expect(() => readFileSync(backupPath(d))).toThrow();
  });

  it("a refused password at https is not retried over http", async () => {
    const d = dataDir(null);
    let calls = 0;
    const refuse = async () => { calls++; const { ClientSessionError } = await import("../supervisor/client-session.js"); throw new ClientSessionError("Sign-in refused: nope", { status: 401 }); };
    const code = await join({ dataDir: d, hostUrl: "box.lan", prompter: scripted({ answers: ["a@b"], hidden: ["x"] }), out: () => {}, isServerRunning: notRunning, signIn: refuse });
    expect(code).toBe(1);
    expect(calls).toBe(1);
  });
});

describe("--sign-out and --run-models", () => {
  it("signs out on the host and forgets the token", async () => {
    const d = dataDir(null);
    await join({ dataDir: d, hostUrl: hostUrl(), prompter: scripted({ answers: ["a@b"], hidden: ["right-pw"] }), out: () => {}, isServerRunning: notRunning });
    expect(await signOutCommand({ dataDir: d, out: () => {} })).toBe(0);
    expect(requests.at(-1)).toMatchObject({ url: "/api/auth/sign-out", auth: "Bearer tok-from-host" });
    expect(readSecrets(d).clientSession).toBeUndefined();
    // The generated secrets survive: they are the install's own database's.
    expect(readSecrets(d).pgPassword).toBeTruthy();
  });

  it("moves the switch for a client, and refuses for a host", () => {
    const d = dataDir({ version: 1, mode: "client", instanceId: "i", client: { hostUrl: "https://h" } });
    expect(setRunModelsCommand({ dataDir: d, enabled: true, out: () => {} })).toBe(0);
    expect(JSON.parse(readFileSync(path.join(d, "config.json"), "utf8")).client.runModels).toBe(true);
    expect(setRunModelsCommand({ dataDir: d, enabled: false, out: () => {} })).toBe(0);
    expect(JSON.parse(readFileSync(path.join(d, "config.json"), "utf8")).client.runModels).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
    const h = dataDir({ version: 1, mode: "host", instanceId: "i", host: { name: "n", port: 4100 } });
    expect(setRunModelsCommand({ dataDir: h, enabled: true, out: () => {} })).toBe(2);
  });
});

describe("serverRunning", () => {
  it("is true only for a server.pid naming a live Loxaic server", () => {
    const d = dataDir(null);
    expect(serverRunning(d)).toBe(false);
    writeFileSync(path.join(d, "server.pid"), `${String(process.pid)}\n`);
    const server = () => "/opt/Loxaic/loxaic /opt/Loxaic/resources/server/dist/index.js";
    expect(serverRunning(d, { commandOf: server })).toBe(true);
    // A pid left by a crash and since reused by something else.
    expect(serverRunning(d, { commandOf: () => "/usr/bin/vim notes.txt" })).toBe(false);
    // Where the command line cannot be read, a live pid counts.
    expect(serverRunning(d, { commandOf: () => null })).toBe(true);
    writeFileSync(path.join(d, "server.pid"), "999999999\n");
    expect(serverRunning(d, { isAlive: () => false })).toBe(false);
    writeFileSync(path.join(d, "server.pid"), "garbage\n");
    expect(serverRunning(d)).toBe(false);
  });
});

describe("terminalPrompter", () => {
  function tty() {
    const input = new PassThrough();
    input.isTTY = true;
    const modes = [];
    input.setRawMode = (on) => { modes.push(on); };
    const output = new PassThrough();
    let written = "";
    output.on("data", (c) => { written += String(c); });
    return { input, output, modes, written: () => written };
  }

  it("reads a password in raw mode without echoing it, honouring backspace", async () => {
    const t = tty();
    const p = terminalPrompter({ input: t.input, output: t.output });
    const answer = p.askHidden("Password: ");
    t.input.write("hunter3\u007f2\r");
    expect(await answer).toBe("hunter2");
    expect(t.modes).toEqual([true, false]);
    expect(t.written()).toBe("Password: \n");
  });

  it("Ctrl-C cancels and leaves raw mode", async () => {
    const t = tty();
    const p = terminalPrompter({ input: t.input, output: t.output });
    const answer = p.askHidden("Password: ");
    t.input.write("abc\u0003");
    await expect(answer).rejects.toThrow(/Cancelled/);
    expect(t.modes).toEqual([true, false]);
  });

  it("reads piped answers a line at a time, in order", async () => {
    const input = new PassThrough();
    const p = terminalPrompter({ input, output: new PassThrough() });
    expect(p.isInteractive).toBe(false);
    input.end("me@example.com\nsecret\n");
    expect(await p.ask("Email: ")).toBe("me@example.com");
    expect(await p.askHidden("Password: ")).toBe("secret");
    p.close();
  });
});
