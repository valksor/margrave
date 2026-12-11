import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { createConnection, createServer as createListener, Socket } from "node:net";
import path from "node:path";
import { isSea } from "node:sea";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { createServer, validateSessionOptions, version } from "./mcp.ts";
import type { ServerOptions } from "./mcp.ts";
import { createHostedClient } from "./mcp-hosted-client.ts";
import type { HostedClient, HostedSettings } from "./mcp-hosted-client.ts";
import { migrateStore } from "./sources.ts";
import { home } from "./store-files.ts";

const HANDSHAKE_MS = 10_000;
const STARTUP_MS = 30_000;
const IDLE_MS = 2_000;
const DRAIN_MS = 30_000;
const MAX_HANDSHAKE = 16_384;

const settingsSchema = z.strictObject({
  allowedSources: z.array(z.string()).optional(),
  skillsSh: z.boolean(),
  hosted: z.strictObject({ url: z.string(), token: z.string().optional() }).optional(),
});
const greetingSchema = z.strictObject({
  endpoint: z.string(),
  version: z.string(),
  diagnostic: z.string().optional(),
  error: z.string().optional(),
});
const acknowledgementSchema = z.strictObject({ ok: z.boolean(), error: z.string().optional() });

type Paths = { dir: string; socket: string; lock: string; endpoint: string; store: string };

async function paths(): Promise<Paths> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("local MCP requires a user ID");
  let existing = home();
  const missing: string[] = [];
  for (;;) {
    try {
      existing = await realpath(existing);
      break;
    } catch (error) {
      if ("ENOENT" !== (error as NodeJS.ErrnoException).code) throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const store = path.join(existing, ...missing);
  const endpoint = createHash("sha256").update(store).digest("hex");
  const dir = path.join("/tmp", `margrave-${uid}-${endpoint.slice(0, 24)}`);
  return { dir, socket: path.join(dir, "mcp.sock"), lock: path.join(dir, "process.db"), endpoint, store };
}

async function checkEntry(file: string, kind: "directory" | "socket" | "file"): Promise<boolean> {
  let stat;
  try {
    stat = await lstat(file);
  } catch (error) {
    if ("ENOENT" === (error as NodeJS.ErrnoException).code) return false;
    throw error;
  }
  const correctType = "directory" === kind ? stat.isDirectory() : "socket" === kind ? stat.isSocket() : stat.isFile();
  if (!correctType || stat.uid !== process.getuid?.() || 0 !== (stat.mode & 0o077) || ("file" === kind && 1 !== stat.nlink))
    throw new Error(`unsafe local MCP ${kind}: ${file}`);
  return true;
}

async function prepareRuntime(p: Paths): Promise<void> {
  try {
    await mkdir(p.dir, { mode: 0o700 });
  } catch (error) {
    if ("EEXIST" !== (error as NodeJS.ErrnoException).code) throw error;
  }
  if (!(await checkEntry(p.dir, "directory"))) throw new Error(`missing local MCP directory: ${p.dir}`);
  await checkEntry(p.lock, "file");
  await checkEntry(p.socket, "socket");
}

async function createLock(p: Paths): Promise<DatabaseSync | null> {
  try {
    const file = await open(p.lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    await file.close();
  } catch (error) {
    if ("EEXIST" !== (error as NodeJS.ErrnoException).code) throw error;
  }
  await checkEntry(p.lock, "file");
  const db = new DatabaseSync(p.lock, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if (5 === (error as { errcode?: number }).errcode) return null;
    throw error;
  }
}

function readLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("local MCP handshake timed out")), HANDSHAKE_MS);
    const finish = (error?: Error, line?: string): void => {
      clearTimeout(timer);
      socket.pause();
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (error !== undefined) reject(error);
      else resolve(line!);
    };
    const onError = (error: Error): void => finish(error);
    const onEnd = (): void => finish(new Error("local MCP connection closed during handshake"));
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end > MAX_HANDSHAKE || (0 > end && buffer.length > MAX_HANDSHAKE)) {
        finish(new Error("local MCP handshake is too large"));
      } else if (0 <= end) {
        const rest = buffer.subarray(end + 1);
        socket.pause();
        if (0 < rest.length) socket.unshift(rest);
        finish(undefined, buffer.subarray(0, end).toString("utf8"));
      }
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.resume();
  });
}

function sendLine(socket: Socket, value: unknown): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

async function listen(
  socket: Socket,
  p: Paths,
  ready: Promise<{ diagnostic?: string; error?: string }>,
): Promise<HostedClient | undefined> {
  socket.on("error", () => {});
  try {
    const startup = await ready;
    if (socket.destroyed) return undefined;
    sendLine(socket, { endpoint: p.endpoint, version: version(), ...startup });
    if (startup.error !== undefined) {
      socket.end();
      return undefined;
    }
    const { hosted: hostedSettings, ...options } = settingsSchema.parse(JSON.parse(await readLine(socket)));
    validateSessionOptions(options);
    const hosted = hostedSettings === undefined ? undefined : createHostedClient(hostedSettings, version());
    sendLine(socket, { ok: true });
    serveStdio(() => createServer(undefined, { ...options, hostedClient: hosted }), {
      transport: new StdioServerTransport(socket, socket),
    });
    socket.once("end", () => socket.end());
    socket.resume();
    return hosted;
  } catch {
    sendLine(socket, { ok: false, error: "Invalid local MCP session settings." });
    socket.end();
    return undefined;
  }
}

export async function runBackend(): Promise<void> {
  const p = await paths();
  await prepareRuntime(p);
  const lock = await createLock(p);
  if (null === lock) return;
  try {
    if (await checkEntry(p.socket, "socket")) await unlink(p.socket);
    let settle!: (result: { diagnostic?: string; error?: string }) => void;
    const ready = new Promise<{ diagnostic?: string; error?: string }>((resolve) => {
      settle = resolve;
    });
    let clients = 0;
    let startupComplete = false;
    let idle: NodeJS.Timeout;
    const listener = createListener({ allowHalfOpen: true }, (socket) => {
      clients++;
      clearTimeout(idle);
      const session = listen(socket, p, ready);
      socket.once("close", () => {
        void session
          .then((hosted) => hosted?.close())
          .catch(() => {})
          .finally(() => {
            clients--;
            if (0 === clients && startupComplete) idle = setTimeout(() => listener.close(), IDLE_MS);
          });
      });
    });
    const closed = new Promise<void>((resolve) => listener.once("close", resolve));
    const previousUmask = process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(p.socket, () => {
          listener.off("error", reject);
          resolve();
        });
      });
    } finally {
      process.umask(previousUmask);
    }
    let diagnostic = "";
    try {
      await migrateStore((message) => {
        diagnostic += message;
      });
      settle("" === diagnostic ? {} : { diagnostic });
    } catch (error) {
      settle({ error: error instanceof Error ? error.message : String(error) });
    }
    startupComplete = true;
    if (0 === clients) idle = setTimeout(() => listener.close(), IDLE_MS);
    await closed;
  } finally {
    lock.close();
  }
}

function launchBackend(store: string, failed: (message: string) => void): void {
  const env: NodeJS.ProcessEnv = { MARGRAVE_HOME: store };
  for (const key of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "NODE_V8_COVERAGE",
    "NODE_EXTRA_CA_CERTS",
    "__STRYKER_ACTIVE_MUTANT__",
    "FETCH_LOG",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const args = isSea() ? ["--internal-mcp-backend"] : [...process.execArgv, process.argv[1]!, "--internal-mcp-backend"];
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", "ignore", "pipe"], env });
  let diagnostic = "";
  child.stderr.on("data", (chunk: Buffer) => {
    diagnostic += chunk.toString("utf8");
  });
  if (child.stderr instanceof Socket) child.stderr.unref();
  child.once("error", (error) => failed(error.message));
  child.once("close", (code) => {
    if (0 !== code) failed(diagnostic.trim() || "local MCP backend exited during startup");
  });
  child.unref();
}

async function connect(p: Paths): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(p.socket);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
  });
}

function observeLines(onMessage: (message: Record<string, unknown>) => void): (chunk: Buffer) => void {
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    buffer += decoder.write(chunk);
    let end: number;
    while (0 <= (end = buffer.indexOf("\n"))) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const message: unknown = JSON.parse(line);
        if (null !== message && "object" === typeof message && !Array.isArray(message)) onMessage(message as Record<string, unknown>);
      } catch {
        // The SDK handles malformed MCP messages.
      }
    }
    if (buffer.length > 10 * 1024 * 1024) buffer = "";
  };
}

export async function runBridge(settings: ServerOptions & { skillsSh: boolean; hosted?: HostedSettings }): Promise<void> {
  const p = await paths();
  const deadline = Date.now() + STARTUP_MS;
  let nextLaunch = 0;
  let launchError: string | undefined;
  let socket: Socket | undefined;
  while (socket === undefined) {
    await prepareRuntime(p);
    let candidate: Socket;
    try {
      candidate = await connect(p);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ("ENOENT" !== code && "ECONNREFUSED" !== code) throw error;
      if (launchError !== undefined) throw new Error(launchError, { cause: error });
      if (Date.now() >= deadline) throw new Error("local MCP backend did not start", { cause: error });
      if (Date.now() >= nextLaunch) {
        launchBackend(p.store, (message) => {
          launchError ??= message;
        });
        nextLaunch = Date.now() + 1_000;
      }
      await delay(50);
      continue;
    }
    candidate.on("error", () => {});
    try {
      const greeting = greetingSchema.parse(JSON.parse(await readLine(candidate)));
      if (greeting.endpoint !== p.endpoint) throw new Error("local MCP backend endpoint does not match this store");
      if (greeting.version !== version())
        throw new Error(
          "local MCP backend version differs. Close the other Margrave MCP clients, wait for the backend to exit, and reconnect",
        );
      if (greeting.diagnostic !== undefined) process.stderr.write(greeting.diagnostic);
      if (greeting.error !== undefined) throw new Error(greeting.error);
      socket = candidate;
    } catch (error) {
      candidate.destroy();
      const code = (error as NodeJS.ErrnoException).code;
      if (
        Date.now() < deadline &&
        ("ECONNRESET" === code || (error instanceof Error && "local MCP connection closed during handshake" === error.message))
      ) {
        await delay(50);
        continue;
      }
      throw error;
    }
  }
  try {
    sendLine(socket, settings);
    const acknowledgementLine = await readLine(socket);
    let acknowledgement: z.infer<typeof acknowledgementSchema>;
    try {
      acknowledgement = acknowledgementSchema.parse(JSON.parse(acknowledgementLine));
    } catch {
      throw new Error("Invalid local MCP session response.");
    }
    if (!acknowledgement.ok) throw new Error("local MCP session setup failed");
  } catch (error) {
    socket.destroy();
    throw error;
  }

  const pending = new Set<string>();
  let ended = false;
  let drain: NodeJS.Timeout | undefined;
  const finish = (): void => {
    if (ended && 0 === pending.size) {
      if (drain !== undefined) clearTimeout(drain);
      socket.end();
    }
  };
  process.stdin.on(
    "data",
    observeLines((message) => {
      if ("string" === typeof message["method"] && ("string" === typeof message["id"] || "number" === typeof message["id"]))
        pending.add(JSON.stringify(message["id"]));
    }),
  );
  socket.on(
    "data",
    observeLines((message) => {
      if (message["method"] === undefined && ("string" === typeof message["id"] || "number" === typeof message["id"])) {
        pending.delete(JSON.stringify(message["id"]));
        finish();
      }
    }),
  );
  process.stdin.once("end", () => {
    ended = true;
    drain = setTimeout(() => socket.destroy(), DRAIN_MS);
    finish();
  });
  socket.once("close", () => {
    if (drain !== undefined) clearTimeout(drain);
    process.stdin.unpipe(socket);
    process.stdin.pause();
  });
  process.stdin.pipe(socket, { end: false });
  socket.pipe(process.stdout, { end: false });
  socket.resume();
}
