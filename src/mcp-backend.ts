import { spawn } from "node:child_process";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { createServer as createListener, Socket } from "node:net";
import path from "node:path";
import { isSea } from "node:sea";
import { Transform } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates } from "node:tls";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { missingCatalogChanged, readPinnedCatalogSources, SCHEMA_VERSION } from "./catalog.ts";
import { createServer, validateSessionOptions, version } from "./mcp.ts";
import type { ServerOptions } from "./mcp.ts";
import { HANDSHAKE_MS, MAX_HANDSHAKE, MAX_SESSION_SETTINGS, observeLines, readLine, sendLine, SocketTransport } from "./mcp-framing.ts";
import { createHostedClient } from "./mcp-hosted-client.ts";
import type { HostedClient, HostedSettings } from "./mcp-hosted-client.ts";
import { migrateStore } from "./sources.ts";
import { sanitizeSourceUrl } from "./source-git.ts";
import { checkEntry, connect, createLock, prepareRuntime, runtimePaths, socketAbsent } from "./mcp-runtime.ts";
import type { Paths } from "./mcp-runtime.ts";
import { lstatOrMissing, MargraveError } from "./store-files.ts";

const STARTUP_MS = 30_000;
const MIGRATION_MS = 120_000;
const IDLE_MS = 2_000;
const DRAIN_MS = 30_000;
const IPC_PROTOCOL = `1:${SCHEMA_VERSION}`;
// Previous bridges accept any version string in this internal greeting and reject new fields.
const REDACTED_SOURCES = "+redacted-sources";
const OLD_CATALOG_CHANGED = "The store changed while using an older local MCP backend. Reconnect.";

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

async function listen(
  socket: Socket,
  p: Paths,
  ready: Promise<{ diagnostic?: string; error?: string }>,
): Promise<HostedClient | undefined> {
  socket.on("error", () => {});
  try {
    socket.once("end", () => socket.end());
    sendLine(socket, { endpoint: p.endpoint, version: `${version()}${REDACTED_SOURCES}`, protocol: IPC_PROTOCOL });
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
  const p = await runtimePaths();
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

function missingCatalog(error: NodeJS.ErrnoException): undefined {
  if ("ENOENT" !== error.code) throw error;
  return undefined;
}

function catalogStamp(info: BigIntStats | undefined): string | undefined {
  if (info === undefined) return undefined;
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
}

function guardOldCatalog(socket: Socket, store: string): Promise<() => Promise<void>> {
  const file = path.join(store, "index.db");
  const abort = new AbortController();
  const disconnected = new Error("local MCP connection closed during handshake");
  const closed = finished(socket, { cleanup: true })
    .catch(() => {})
    .then(() => abort.abort(disconnected));
  // Keep the inspected inode open so an atomic catalog replacement cannot reuse it.
  const opening = open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missingCatalog);
  void Promise.all([closed, opening])
    .then(([, handle]) => handle?.close())
    .catch(() => {});
  const validate = async (): Promise<() => Promise<void>> => {
    const handle = await opening;
    abort.signal.throwIfAborted();
    const info = await handle?.stat({ bigint: true });
    abort.signal.throwIfAborted();
    if (info !== undefined && !info.isFile()) throw new MargraveError("index.db is not a regular catalog file");
    if (handle === undefined) {
      // The generation check below handles a catalog published during validation.
      await missingCatalogChanged(file);
    } else {
      if (null !== (await lstatOrMissing(`${file}-journal`)) || null !== (await lstatOrMissing(`${file}-wal`)))
        throw new MargraveError("The local MCP catalog has a journal. Restart with the current Margrave CLI before reconnecting.");
      const sources = await readPinnedCatalogSources(handle, abort.signal);
      if (
        sources.some(
          (source) =>
            sanitizeSourceUrl(source.spec) !== source.spec || (source.url !== undefined && sanitizeSourceUrl(source.url) !== source.url),
        )
      )
        throw new MargraveError(
          "This local MCP backend cannot protect legacy source credentials. Close the other Margrave MCP clients, wait for the backend to exit, and reconnect.",
        );
    }
    const initial = catalogStamp(info);
    const guard = async (): Promise<void> => {
      const current = catalogStamp(await lstat(file, { bigint: true }).catch(missingCatalog));
      if (current !== initial) throw new MargraveError(OLD_CATALOG_CHANGED);
    };
    await guard();
    return guard;
  };
  return Promise.race([
    validate(),
    closed.then(() => {
      throw disconnected;
    }),
  ]);
}

async function connectBackend(p: Paths, hybrid: boolean): Promise<{ socket: Socket; legacy: boolean; guard?: () => Promise<void> }> {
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
      if (!socketAbsent(error)) throw error;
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
      // 51db05e sent readiness in the greeting. fb0f08a added the protocol and separate readiness messages.
      // Remove this exception after interim launchers and backends retire, or when 1:4 becomes incompatible.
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
      const redactsSources = greeting.version.endsWith(REDACTED_SOURCES);
      if (startup.error !== undefined)
        throw new Error(
          redactsSources
            ? startup.error
            : "The older local MCP backend could not open the store. Restart it with the current Margrave CLI.",
        );
      const guard = redactsSources ? undefined : await guardOldCatalog(candidate, p.store);
      if (startup.diagnostic !== undefined) process.stderr.write(startup.diagnostic);
      return guard === undefined ? { socket: candidate, legacy } : { socket: candidate, legacy, guard };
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
  const { socket, legacy, guard } = await connectBackend(await runtimePaths(), hosted !== undefined);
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
  if (guard === undefined) socket.pipe(process.stdout, { end: false });
  else {
    // Validate the catalog after receiving the bytes and before releasing them to the client.
    const output = new Transform({
      transform(chunk, _encoding, done) {
        void guard().then(() => done(null, chunk), done);
      },
    });
    output.once("error", () => {
      process.stderr.write(`margrave: ${OLD_CATALOG_CHANGED}\n`);
      process.exitCode = 1;
      socket.destroy();
    });
    socket.pipe(output).pipe(process.stdout, { end: false });
  }
  socket.resume();
}
