import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { ServerToExecutor } from "../protocol.ts";

/**
 * The executor process (`main.ts`) relaying its desktop's "Run models on this
 * device" (#371), run for real against a stand-in server that records every
 * frame. Its container probe is pointed at a socket that accepts and never
 * answers, which holds the hello back for a few seconds: the window in which
 * the desktop can already be talking to it.
 */
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

interface Frame {
  type: string;
  [key: string]: unknown;
}

let cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

/** A socket the engine probe connects to and hears nothing back from. */
async function silentEngine(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-silent-engine-"));
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\loxaic-silent-engine-${String(process.pid)}-${String(Date.now())}`
      : path.join(dir, "engine.sock");
  const held: net.Socket[] = [];
  const server = net.createServer((socket) => { held.push(socket); });
  await new Promise<void>((resolve) => { server.listen(socketPath, resolve); });
  cleanups.push(async () => {
    for (const s of held) s.destroy();
    await new Promise((r) => { server.close(r); });
    rmSync(dir, { recursive: true, force: true });
  });
  return socketPath;
}

async function standInServer(): Promise<{ url: string; frames: Frame[]; socket: () => WebSocket | null }> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const frames: Frame[] = [];
  let current: WebSocket | null = null;
  wss.on("connection", (ws) => {
    current = ws;
    ws.on("message", (data) => {
      const frame = JSON.parse((data as Buffer).toString()) as Frame;
      frames.push(frame);
      if (frame.type === "hello") ws.send(JSON.stringify({ type: "welcome" }));
    });
  });
  cleanups.push(() => new Promise<void>((r) => { wss.close(() => { r(); }); }));
  const { port } = wss.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, frames, socket: () => current };
}

function startExecutor(apiUrl: string, containerSocket: string): { child: ChildProcess; stdout: string[]; write: (line: string) => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-executor-main-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/executor/main.ts"], {
    cwd: SERVER_DIR,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      LOXAIC_API_URL: apiUrl,
      LOXAIC_EXECUTOR_ID: "pc-1",
      LOXAIC_EXECUTOR_NAME: "Gaming PC",
      LOXAIC_EXECUTOR_ROOTS_FILE: path.join(dir, "roots.json"),
      CONTAINER_SOCKET: containerSocket,
    },
  });
  const stdout: string[] = [];
  if (child.stdout) createInterface({ input: child.stdout }).on("line", (line) => stdout.push(line));
  cleanups.push(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { child, stdout, write: (line) => child.stdin?.write(`${line}\n`) };
}

async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const node = (available: boolean, enabled: boolean) => JSON.stringify({ type: "node", available, enabled });

describe("the executor relaying the node switch (#371)", () => {
  it("never sends the switch before its hello, and tells the server once welcomed", async () => {
    const server = await standInServer();
    const executor = startExecutor(server.url, await silentEngine());
    executor.write("token-1");
    // Connected, and still probing for an engine: no hello yet.
    await until(() => server.socket() !== null, "the executor to connect");
    expect(server.frames).toEqual([]);
    executor.write(node(true, false));

    await until(() => server.frames.some((f) => f.type === "node"), "the switch to reach the server");
    expect(server.frames[0]?.type).toBe("hello");
    expect(server.frames.at(-1)).toEqual({ type: "node", available: true, enabled: false });
  }, 30_000);

  it("carries the switch in its hello when told before connecting", async () => {
    const server = await standInServer();
    const executor = startExecutor(server.url, await silentEngine());
    executor.write("token-1");
    executor.write(node(true, true));
    await until(() => server.frames.some((f) => f.type === "hello"), "the hello");
    expect(server.frames.find((f) => f.type === "hello")?.node).toEqual({ available: true, enabled: true });
  }, 30_000);

  it("passes the owner's request down as a bare on or off, only where the switch is available", async () => {
    const server = await standInServer();
    const executor = startExecutor(server.url, await silentEngine());
    executor.write("token-1");
    executor.write(node(false, false));
    await until(() => server.frames.some((f) => f.type === "hello"), "the hello");
    const send = (msg: ServerToExecutor) => server.socket()?.send(JSON.stringify(msg));

    // Not a client of this server: nothing reaches the desktop.
    send({ type: "node.set", enabled: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(executor.stdout.filter((l) => l.startsWith("LOXAIC_EXECUTOR_RUN_MODELS"))).toEqual([]);

    executor.write(node(true, false));
    await until(() => server.frames.some((f) => f.type === "node" && f.available === true), "the switch to become available");
    send({ type: "node.set", enabled: true });
    send({ type: "node.set", enabled: "yes" } as unknown as ServerToExecutor);
    send({ type: "node.set", enabled: false });
    await until(() => executor.stdout.filter((l) => l.startsWith("LOXAIC_EXECUTOR_RUN_MODELS")).length >= 2, "the requests");
    expect(executor.stdout.filter((l) => l.startsWith("LOXAIC_EXECUTOR_RUN_MODELS"))).toEqual([
      "LOXAIC_EXECUTOR_RUN_MODELS on",
      "LOXAIC_EXECUTOR_RUN_MODELS off",
    ]);
  }, 30_000);
});
