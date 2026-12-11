import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { createConnection, createServer as createListener, Socket } from "node:net";
import { userInfo } from "node:os";
import path from "node:path";
import { isSea } from "node:sea";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates } from "node:tls";
import { parseJSONRPCMessage } from "@modelcontextprotocol/server";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { SCHEMA_VERSION } from "./catalog.ts";
import { createServer, validateSessionOptions, version } from "./mcp.ts";
import type { ServerOptions } from "./mcp.ts";
import { createHostedClient } from "./mcp-hosted-client.ts";
import type { HostedClient, HostedSettings } from "./mcp-hosted-client.ts";
import { migrateStore } from "./sources.ts";
import { home } from "./store-files.ts";

const HANDSHAKE_MS = 10_000;
const STARTUP_MS = 30_000;
const MIGRATION_MS = 120_000;
const IDLE_MS = 2_000;
const DRAIN_MS = 30_000;
const MAX_HANDSHAKE = 16_384;
const MAX_SESSION_SETTINGS = 1024 * 1024;
const MAX_MCP_FRAME = 10 * 1024 * 1024;
const IPC_PROTOCOL = `1:${SCHEMA_VERSION}`;

const settingsSchema = z.strictObject({
  allowedSources: z.array(z.string()).optional(),
  skillsSh: z.boolean(),
  hosted: z.strictObject({ url: z.string(), token: z.string().optional(), ca: z.array(z.string()) }).optional(),
});
const startupSchema = z.strictObject({ diagnostic: z.string().optional(), error: z.string().optional() });
const greetingSchema = z.strictObject({
  ...startupSchema.shape,
  endpoint: z.string(),
  version: z.string(),
  protocol: z.string().optional(),
});
const acknowledgementSchema = z.strictObject({ ok: z.boolean(), error: z.string().optional() });
const cancellationSchema = z.object({ requestId: z.union([z.string(), z.int()]), reason: z.string().optional() });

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
  const dir = await runtimeDirectory(endpoint, uid);
  return { dir, socket: path.join(dir, "mcp.sock"), lock: path.join(dir, "process.db"), endpoint, store };
}

async function runtimeDirectory(endpoint: string, uid: number): Promise<string> {
  const root = path.join(userInfo().homedir, ".margrave-mcp");
  const privateDir = path.join(root, endpoint.slice(0, 24));
  const legacyDir = path.join("/tmp", `margrave-${uid}-${endpoint.slice(0, 24)}`);
  // Use the macOS Unix socket limit on both supported platforms.
  if (103 < Buffer.byteLength(path.join(privateDir, "mcp.sock"))) return legacyDir;
  if (!(await checkEntry(privateDir, "directory"))) {
    const legacy = await lstat(legacyDir).catch((error: NodeJS.ErrnoException) => {
      if ("ENOENT" !== error.code) throw error;
      return undefined;
    });
    if (legacy?.uid === uid && legacy.isDirectory() && 0 === (legacy.mode & 0o077)) return legacyDir;
  }
  try {
    await createPrivateDirectory(root);
    await createPrivateDirectory(privateDir);
    return privateDir;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ("EACCES" !== code && "EROFS" !== code) throw error;
    return legacyDir;
  }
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

async function createPrivateDirectory(dir: string): Promise<void> {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ("EEXIST" !== (error as NodeJS.ErrnoException).code) throw error;
  }
  if (!(await checkEntry(dir, "directory"))) throw new Error(`missing local MCP directory: ${dir}`);
}

async function prepareRuntime(p: Paths): Promise<void> {
  await createPrivateDirectory(p.dir);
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

function readLine(socket: Socket, timeout = HANDSHAKE_MS, maximum = MAX_HANDSHAKE, waitFor = "handshake"): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error(`local MCP ${waitFor} timed out`)), timeout);
    const finish = (error?: Error, line?: string): void => {
      clearTimeout(timer);
      socket.pause();
      socket.off("data", onData);
      socket.off("error", finish);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (error !== undefined) reject(error);
      else resolve(line!);
    };
    const onEnd = (): void => finish(new Error("local MCP connection closed during handshake"));
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end > maximum || (0 > end && buffer.length > maximum)) {
        finish(new Error("local MCP handshake is too large"));
      } else if (0 <= end) {
        const rest = buffer.subarray(end + 1);
        socket.pause();
        if (0 < rest.length) socket.unshift(rest);
        finish(undefined, buffer.subarray(0, end).toString("utf8"));
      }
    };
    socket.on("data", onData);
    socket.once("error", finish);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.resume();
  });
}

function sendLine(socket: Socket, value: unknown): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

class SocketTransport extends StdioServerTransport {
  private readonly socket: Socket;

  constructor(socket: Socket) {
    super(socket, socket, { maxBufferSize: MAX_MCP_FRAME });
    this.socket = socket;
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      this.socket.destroySoon();
    }
  }
}

async function listen(
  socket: Socket,
  p: Paths,
  ready: Promise<{ diagnostic?: string; error?: string }>,
): Promise<HostedClient | undefined> {
  socket.on("error", () => {});
  try {
    socket.once("end", () => socket.end());
    sendLine(socket, { endpoint: p.endpoint, version: version(), protocol: IPC_PROTOCOL });
    const startup = await ready;
    if (socket.destroyed || socket.writableEnded) return undefined;
    sendLine(socket, startup);
    if (startup.error !== undefined) {
      socket.end();
      return undefined;
    }
    const { hosted: hostedSettings, ...options } = settingsSchema.parse(
      JSON.parse(await readLine(socket, HANDSHAKE_MS, MAX_SESSION_SETTINGS)),
    );
    validateSessionOptions(options);
    const hosted = hostedSettings === undefined ? undefined : createHostedClient(hostedSettings, version());
    sendLine(socket, { ok: true });
    serveStdio(() => createServer(undefined, { ...options, hostedClient: hosted }), {
      transport: new SocketTransport(socket),
    });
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
    "__STRYKER_ACTIVE_MUTANT__",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const args = isSea() ? ["--internal-mcp-backend"] : [process.argv[1]!, "--internal-mcp-backend"];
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

function observeLines(onMessage: (message: JSONRPCMessage) => void, onOversize?: () => void): (chunk: Buffer) => void {
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    buffer += decoder.write(chunk);
    for (;;) {
      const end = buffer.indexOf("\n");
      const line = 0 > end ? buffer : buffer.slice(0, end);
      if (0 <= end) buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > MAX_MCP_FRAME) {
        if (0 > end) buffer = "";
        onOversize?.();
        return;
      }
      if (0 > end) return;
      try {
        onMessage(parseJSONRPCMessage(JSON.parse(line)));
      } catch {
        // The SDK handles malformed MCP messages.
      }
    }
  };
}

async function connectBackend(p: Paths, hybrid: boolean): Promise<{ socket: Socket; legacy: boolean }> {
  let deadline = Date.now() + STARTUP_MS;
  let migrationDeadline: number | undefined;
  let nextLaunch = 0;
  let launchAttempt = 0;
  let launchError: string | undefined;
  for (;;) {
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
        const attempt = ++launchAttempt;
        launchBackend(p.store, (message) => {
          if (launchAttempt === attempt) launchError ??= message;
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
      // The first shared backend identified its local-only contract by package version.
      const protocol = greeting.protocol ?? (!hybrid && /^0\.6\.5(?:-dirty)?$/.test(greeting.version) ? "1:4" : undefined);
      if (protocol !== IPC_PROTOCOL)
        throw new Error(
          "local MCP backend is incompatible. Close the other Margrave MCP clients, wait for the backend to exit, and reconnect",
        );
      launchAttempt++;
      launchError = undefined;
      const legacy = greeting.protocol === undefined;
      let startup: z.infer<typeof startupSchema> = greeting;
      if (!legacy) {
        migrationDeadline ??= Date.now() + MIGRATION_MS;
        deadline = migrationDeadline;
        const remaining = Math.max(1, deadline - Date.now());
        startup = startupSchema.parse(JSON.parse(await readLine(candidate, remaining, MAX_HANDSHAKE, "store readiness")));
      }
      if (startup.diagnostic !== undefined) process.stderr.write(startup.diagnostic);
      if (startup.error !== undefined) throw new Error(startup.error);
      return { socket: candidate, legacy };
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
}

export async function runBridge({ hosted, ...settings }: ServerOptions & { skillsSh: boolean; hosted?: HostedSettings }): Promise<void> {
  const { socket, legacy } = await connectBackend(await paths(), hosted !== undefined);
  try {
    sendLine(socket, hosted === undefined ? settings : { ...settings, hosted: { ...hosted, ca: getCACertificates("extra") } });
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

  const pending = new Map<string | number, string>();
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
    observeLines(
      (message) => {
        if (!("method" in message)) return;
        if ("id" in message) pending.set(message.id, message.method);
        else if ("notifications/cancelled" === message.method) {
          const cancellation = cancellationSchema.safeParse(message.params);
          if (cancellation.success && "initialize" !== pending.get(cancellation.data.requestId))
            pending.delete(cancellation.data.requestId);
        }
      },
      legacy ? () => socket.destroy() : undefined,
    ),
  );
  socket.on(
    "data",
    observeLines((message) => {
      if (!("method" in message) && "id" in message && null != message.id) {
        pending.delete(message.id);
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
