import { mcpTestEnv, mcpTestAccountHome } from "./mcp-test-env.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { SCHEMA_VERSION } from "../src/catalog.ts";
import { CLI, copyLegacyStoreFixture, runCli, tmp } from "./helpers.ts";

const envFor = (home: string, extra: Record<string, string> = {}) =>
  mcpTestEnv({ PATH: process.env["PATH"] ?? "", MARGRAVE_HOME: home, ...extra });

async function endpoint(home: string, accountHome = mcpTestAccountHome()): Promise<{ dir: string; socket: string; endpoint: string }> {
  const hash = createHash("sha256")
    .update(await realpath(home))
    .digest("hex");
  const dir = path.join(accountHome, ".margrave-mcp", hash.slice(0, 24));
  return { dir, socket: path.join(dir, "mcp.sock"), endpoint: hash };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function bridge(home: string, extra: Record<string, string> = {}, nodeArgs: string[] = [], args: string[] = []) {
  const child = spawn(process.execPath, [...nodeArgs, CLI, "mcp", ...args], { env: envFor(home, extra) });
  const exited = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  let id = 0;
  return {
    child,
    exited,
    stderr: () => stderr,
    async request(method: string, params: object) {
      const current = ++id;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: current, method, params })}\n`);
      const response = await Promise.race([
        lines.next(),
        exited.then(() => {
          throw new Error(`bridge exited: ${stderr}`);
        }),
      ]);
      if (response.done) throw new Error(`bridge exited: ${stderr}`);
      const message = JSON.parse(response.value) as { id: number; result?: unknown; error?: unknown };
      assert.equal(message.id, current);
      assert.equal(message.error, undefined);
      return message.result;
    },
    async initialize() {
      const result = await this.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      return result as { serverInfo: { version: string } };
    },
    async close() {
      if (null === child.exitCode && null === child.signalCode) child.stdin.end();
      await exited;
    },
  };
}

async function mockedBackend(t: { after: (callback: () => Promise<void>) => void }, home: string, preload: string, socket = "") {
  const child = spawn(process.execPath, ["--import", preload, CLI, "--internal-mcp-backend"], { env: envFor(home), stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => {
    if (null === child.exitCode && null === child.signalCode) child.kill();
    await exited;
  });
  const address = socket || (await endpoint(home)).socket;
  await until(() =>
    lstat(address).then(
      (s) => s.isSocket(),
      () => false,
    ),
  );
  return { exited };
}

const toolList = (client: ReturnType<typeof bridge>) => client.request("tools/list", {});

test("concurrent bridges share one backend per canonical store and survive the first exit", { timeout: 60_000 }, async (t) => {
  const root = await tmp("mg-shared-");
  const home = path.join(root, "store");
  const other = path.join(root, "other");
  const alias = path.join(root, "alias");
  await mkdir(home);
  await mkdir(other);
  await symlink(home, alias);
  const a = bridge(home);
  const b = bridge(alias);
  const c = bridge(other);
  t.after(async () => {
    await Promise.all([a.close(), b.close(), c.close()]);
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([a.initialize(), b.initialize(), c.initialize()]);
  const p = await endpoint(home);
  const q = await endpoint(other);
  assert.notEqual(p.socket, q.socket);
  const firstInode = (await lstat(p.socket)).ino;
  assert.equal((await lstat((await endpoint(alias)).socket)).ino, firstInode);
  await a.close();
  assert.ok(JSON.stringify(await toolList(b)).includes("find_skills"));
  assert.equal((await lstat(p.socket)).ino, firstInode);
  await Promise.all([b.close(), c.close()]);
  await until(
    async () =>
      !(await lstat(p.socket).then(
        () => true,
        () => false,
      )),
  );
  const replacement = bridge(home);
  t.after(() => replacement.close());
  await replacement.initialize();
  assert.ok(JSON.stringify(await toolList(replacement)).includes("find_skills"));
});

test("concurrent bridges wait for one legacy migration and receive its diagnostic", { timeout: 60_000 }, async (t) => {
  const root = await tmp("mg-shared-upgrade-");
  const home = path.join(root, "store");
  await copyLegacyStoreFixture(home);
  const lock = new DatabaseSync(path.join(home, "writer-lock.db"));
  lock.exec("BEGIN IMMEDIATE");
  const preload = path.join(root, "short-handshake.mjs");
  await writeFile(
    preload,
    `const original = globalThis.setTimeout;
globalThis.setTimeout = (callback, timeout, ...args) => {
  if (timeout > 10_000) {
    process.stderr.write('Waiting for migration\\n');
    original(() => process.stderr.write('Handshake window elapsed\\n'), 1_000).unref();
  }
  return original(callback, timeout === 10_000 ? 1_000 : timeout, ...args);
};`,
  );
  const a = bridge(home, {}, ["--import", preload]);
  const b = bridge(home, {}, ["--import", preload]);
  t.after(async () => {
    if (lock.isOpen) lock.close();
    await Promise.all([a.close(), b.close()]);
    await rm(root, { recursive: true, force: true });
  });
  const sessions = Promise.all([a.initialize(), b.initialize()]);
  void sessions.catch(() => {});
  await until(() => Promise.resolve([a, b].every((client) => client.stderr().includes("Handshake window elapsed"))));
  assert.equal(a.child.exitCode, null);
  assert.equal(b.child.exitCode, null);
  lock.close();
  await sessions;
  const result = await a.request("tools/call", { name: "find_skills", arguments: { category: "general", task: "release upgrade" } });
  assert.match(JSON.stringify(result), /release-upgrade/u);
  assert.ok(JSON.stringify(await toolList(b)).includes("find_skills"));
  assert.equal((await readdir(root)).filter((name) => name.startsWith(".margrave-upgrade-v2-")).length, 1);
  assert.match(a.stderr(), /margrave: store upgraded\. Backup:/u);
  assert.match(b.stderr(), /margrave: store upgraded\. Backup:/u);
});

test("migration failures reach waiting bridges", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-bad-store-");
  await writeFile(path.join(home, "sources.json"), "[]");
  const a = bridge(home);
  const b = bridge(home);
  t.after(async () => {
    await Promise.all([a.close(), b.close()]);
    await rm(home, { recursive: true, force: true });
  });
  await Promise.all([a.exited, b.exited]);
  assert.notEqual(a.child.exitCode, 0);
  assert.notEqual(b.child.exitCode, 0);
  assert.match(a.stderr(), /cannot upgrade.*index\.db.*missing/u);
  assert.match(b.stderr(), /cannot upgrade.*index\.db.*missing/u);
});

test("a backend with no clients exits and removes its socket", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-unused-");
  const runtime = await endpoint(home);
  t.after(async () => {
    await rm(runtime.dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  const result = await runCli(["--internal-mcp-backend"], { home });
  assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
  await assert.rejects(lstat(runtime.socket), { code: "ENOENT" });
});

test("a bridge disconnect during migration does not strand the backend lock", { timeout: 60_000 }, async (t) => {
  const root = await tmp("mg-shared-migration-disconnect-");
  const home = path.join(root, "store");
  await copyLegacyStoreFixture(home);
  const lock = new DatabaseSync(path.join(home, "writer-lock.db"));
  lock.exec("BEGIN IMMEDIATE");
  const preload = path.join(root, "first-connection.mjs");
  await writeFile(
    preload,
    `import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';
const createServer = net.createServer;
net.createServer = (...args) => {
  const server = createServer(...args);
  server.once('connection', (socket) => socket.destroy());
  return server;
};
syncBuiltinESMExports();`,
  );
  const daemon = spawn(process.execPath, ["--import", preload, CLI, "--internal-mcp-backend"], { env: envFor(home), stdio: "ignore" });
  const daemonExit = once(daemon, "exit");
  t.after(async () => {
    if (lock.isOpen) lock.close();
    if (null === daemon.exitCode && null === daemon.signalCode) daemon.kill("SIGKILL");
    await daemonExit;
    await rm(root, { recursive: true, force: true });
  });
  const p = await endpoint(home);
  await until(async () =>
    lstat(p.socket).then(
      (s) => s.isSocket(),
      () => false,
    ),
  );
  const socket = createConnection(p.socket);
  await once(socket, "connect");
  socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  lock.close();
  const client = bridge(home);
  t.after(() => client.close());
  await client.initialize();
  assert.ok(JSON.stringify(await toolList(client)).includes("find_skills"));
  await client.close();
  assert.deepEqual(await daemonExit, [0, null]);
});

test("unsafe lock and socket entries are rejected", { timeout: 60_000 }, async () => {
  for (const entry of ["process.db", "mcp.sock"]) {
    const home = await tmp("mg-shared-unsafe-");
    const p = await endpoint(home);
    await mkdir(p.dir, { mode: 0o700, recursive: true });
    await symlink(path.join(home, "target"), path.join(p.dir, entry));
    const client = bridge(home);
    await client.exited;
    assert.notEqual(client.child.exitCode, 0);
    assert.match(client.stderr(), /unsafe local MCP/u);
    await rm(p.dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("incompatible IPC and catalog versions reject a bridge without receiving settings", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-version-");
  const p = await endpoint(home);
  await mkdir(p.dir, { mode: 0o700, recursive: true });
  let received = "";
  const compatible = `1:${SCHEMA_VERSION}`;
  let protocol = compatible;
  let established: Socket | undefined;
  const { createServer: createMcpServer, version } = await import("../src/mcp.ts");
  const listener = createServer((socket) => {
    socket.write(`${JSON.stringify({ endpoint: p.endpoint, version: version(), protocol })}\n`);
    if (compatible === protocol) {
      established = socket;
      socket.write("{}\n");
      const lines = createInterface({ input: socket });
      lines.once("line", () => {
        lines.close();
        socket.write('{"ok":true}\n');
        serveStdio(() => createMcpServer(), { transport: new StdioServerTransport(socket, socket) });
        socket.resume();
      });
    } else
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString();
      });
  });
  await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
  await chmod(p.socket, 0o600);
  const active = bridge(home);
  t.after(async () => {
    established?.destroy();
    await active.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(p.dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  await active.initialize();
  for (const candidate of [`other:${SCHEMA_VERSION}`, `1:${SCHEMA_VERSION + 1}`]) {
    protocol = candidate;
    const client = bridge(home, { MARGRAVE_ALLOWED_SOURCES: "private-source" }, [], ["--hosted-url", "https://example.test/mcp"]);
    await client.exited;
    assert.notEqual(client.child.exitCode, 0);
    assert.match(client.stderr(), /backend is incompatible.*Close the other Margrave MCP clients/u);
    assert.equal(received, "");
    assert.ok(JSON.stringify(await toolList(active)).includes("find_skills"));
  }
});

test("compatible release versions share the listener while both sessions stay active", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-old-version-");
  const preload = path.join(home, "version.mjs");
  await writeFile(
    preload,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const pkg = ${JSON.stringify(new URL("../package.json", import.meta.url).href)};
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => file instanceof URL && file.href === pkg ? '{"version":"0.6.4"}' : read(file, ...args);
syncBuiltinESMExports();`,
  );
  await mockedBackend(t, home, preload);
  const old = bridge(home, {}, ["--import", preload]);
  t.after(async () => {
    await old.close();
    await rm(home, { recursive: true, force: true });
  });
  assert.equal((await old.initialize()).serverInfo.version, "0.6.4");
  const p = await endpoint(home);
  const inode = (await lstat(p.socket)).ino;
  const next = bridge(home);
  t.after(() => next.close());
  assert.equal((await next.initialize()).serverInfo.version, "0.6.4");
  const results = await Promise.all([toolList(old), toolList(next)]);
  assert.ok(results.every((result) => JSON.stringify(result).includes("find_skills")));
  assert.equal((await lstat(p.socket)).ino, inode);
});

test("an untrusted public runtime cannot block the private listener", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-squat-");
  const p = await endpoint(home);
  const legacy = path.join("/tmp", `margrave-${process.getuid!()}-${p.endpoint.slice(0, 24)}`);
  await symlink(home, legacy);
  const first = bridge(home);
  t.after(async () => {
    await first.close();
    await rm(home, { recursive: true, force: true });
    await rm(legacy, { force: true });
  });
  await first.initialize();
  const inode = (await lstat(p.socket)).ino;
  assert.ok((await lstat(legacy)).isSymbolicLink());
  await rm(legacy);
  const next = bridge(home);
  t.after(() => next.close());
  await next.initialize();
  assert.ok(JSON.stringify(await toolList(first)).includes("find_skills"));
  assert.ok(JSON.stringify(await toolList(next)).includes("find_skills"));
  assert.equal((await lstat(p.socket)).ino, inode);
});

test("a long account home uses a short socket without changing either process's cwd", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-long-home-");
  const accountHome = path.join(home, "long-account-".repeat(7));
  await mkdir(accountHome);
  const p = await endpoint(home, accountHome);
  assert.ok(107 < Buffer.byteLength(p.socket));
  const runtime = path.join("/tmp", `margrave-${process.getuid!()}-${p.endpoint.slice(0, 24)}`);
  const socket = path.join(runtime, "mcp.sock");
  const preload = path.join(home, "long-home.mjs");
  await writeFile(
    preload,
    `import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const info = os.userInfo();
os.userInfo = () => ({ ...info, homedir: path.join(import.meta.dirname, "long-account-".repeat(7)) });
process.chdir = () => { throw new Error("The working directory must stay unchanged"); };
syncBuiltinESMExports();`,
  );
  const daemon = await mockedBackend(t, home, preload, socket);
  const client = bridge(home, {}, ["--import", preload]);
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
    await rm(runtime, { recursive: true, force: true });
  });
  await client.initialize();
  assert.ok(JSON.stringify(await toolList(client)).includes("find_skills"));
  await client.close();
  assert.deepEqual(await daemon.exited, [0, null]);
  await assert.rejects(lstat(socket), { code: "ENOENT" });
});

test("a read-only account home can start and reuse a short private runtime", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-readonly-home-");
  const accountHome = await mkdtemp("/tmp/mg-rh-");
  const env = { TEST_ACCOUNT_HOME: accountHome };
  const p = await endpoint(home);
  const legacyDir = path.join("/tmp", `margrave-${process.getuid!()}-${p.endpoint.slice(0, 24)}`);
  const socket = path.join(legacyDir, "mcp.sock");
  const preload = path.join(home, "readonly-home.mjs");
  await writeFile(
    preload,
    `import fs from 'node:fs/promises';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
const info = os.userInfo();
const account = process.env.TEST_ACCOUNT_HOME;
os.userInfo = () => ({ ...info, homedir: account });
const mkdir = fs.mkdir;
fs.mkdir = (dir, ...args) => {
  if (dir.startsWith(account)) {
    process.stderr.write('read-only account home\\n');
    throw Object.assign(new Error('read-only account home'), { code: 'EROFS' });
  }
  return mkdir(dir, ...args);
};
syncBuiltinESMExports();`,
  );
  const clients = [bridge(home, env, ["--import", preload])];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await rm(home, { recursive: true, force: true });
    await rm(accountHome, { recursive: true, force: true });
  });
  await clients[0]!.initialize();
  assert.match(clients[0]!.stderr(), /read-only account home/u);
  const inode = (await lstat(socket)).ino;
  const next = bridge(home, env, ["--import", preload]);
  clients.push(next);
  await next.initialize();
  assert.ok(JSON.stringify(await toolList(next)).includes("find_skills"));
  assert.equal((await lstat(socket)).ino, inode);
});

for (const version of ["0.6.5", "0.6.5-dirty"]) {
  test(`legacy ${version} serves local sessions and rejects hybrid sessions`, { timeout: 30_000 }, async (t) => {
    const home = await tmp("mg-shared-legacy-limit-");
    const p = await endpoint(home);
    await mkdir(p.dir, { mode: 0o700, recursive: true });
    const listener = createServer((socket) => {
      socket.pause();
      socket.write(`${JSON.stringify({ endpoint: p.endpoint, version })}\n`);
      const lines = createInterface({ input: socket });
      lines.once("line", () => {
        socket.write('{"ok":true}\n');
        lines.once("line", (line) => {
          const { id, method } = JSON.parse(line) as { id: number; method: string };
          assert.equal(method, "initialize");
          const result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "margrave", version } };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
          lines.close();
          socket.on("data", () => {});
          socket.resume();
        });
      });
      socket.resume();
    });
    await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
    await chmod(p.socket, 0o600);
    const hosted = bridge(home, {}, [], ["--hosted-url", "https://example.test/mcp"]);
    const first = bridge(home);
    t.after(async () => {
      await Promise.all([hosted.close(), first.close()]);
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await rm(p.dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });
    await hosted.exited;
    assert.match(hosted.stderr(), /backend is incompatible/u);
    assert.equal((await first.initialize()).serverInfo.version, version);
    first.child.stdin.once("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "EPIPE"));
    first.child.stdin.write(Buffer.alloc(11 * 1024 * 1024, "x"));
    await first.exited;
    assert.equal(first.child.stdin.writableEnded, false);
    assert.equal(first.child.exitCode, 0, first.stderr());
  });
}

test("an oversized MCP input closes only that bridge even if stdin remains open", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-message-limit-");
  const first = bridge(home);
  const second = bridge(home);
  t.after(async () => {
    await Promise.all([first.close(), second.close()]);
    await rm(home, { recursive: true, force: true });
  });
  await Promise.all([first.initialize(), second.initialize()]);
  first.child.stdin.once("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "EPIPE"));
  first.child.stdin.write(Buffer.alloc(11 * 1024 * 1024, "x"));
  await first.exited;
  assert.equal(first.child.stdin.writableEnded, false);
  assert.ok(JSON.stringify(await toolList(second)).includes("find_skills"));
});

test("cancelling a hosted request lets stdin drain immediately", { timeout: 15_000 }, async (t) => {
  const home = await tmp("mg-shared-cancel-eof-");
  const waiting = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const host = createHttpServer((req, res) => {
    if ("GET" === req.method) {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const { id, method } = JSON.parse(body) as { id?: number; method: string };
      if ("initialize" === method) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
          }),
        );
      } else if ("notifications/initialized" === method) res.writeHead(202).end();
      else if ("tools/call" === method) {
        res.on("close", disconnected.resolve);
        waiting.resolve();
      } else res.writeHead(202).end();
    });
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  const address = host.address();
  assert.ok(address && "object" === typeof address);
  const client = bridge(home, {}, [], ["--hosted-url", `http://127.0.0.1:${address.port}/mcp`]);
  t.after(async () => {
    host.close();
    host.closeAllConnections();
    if (null === client.child.exitCode && null === client.child.signalCode) client.child.kill();
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.initialize();
  const result = client.request("tools/call", { name: "hosted_load_skill", arguments: { id: "fixture" } });
  const exited = assert.rejects(result, /bridge exited/u);
  await waiting.promise;
  client.child.stdin.end('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}\n');
  await Promise.all([disconnected.promise, exited, client.exited]);
  assert.equal(client.child.exitCode, 0);
});

test("a listener that closes before its greeting is retried", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-retry-");
  const p = await endpoint(home);
  await mkdir(p.dir, { mode: 0o700, recursive: true });
  const listener = createServer((socket) => {
    socket.destroy();
    listener.close();
  });
  await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
  await chmod(p.socket, 0o600);
  const client = bridge(home);
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.initialize();
  assert.ok(JSON.stringify(await toolList(client)).includes("find_skills"));
});

test("a bridge can recover from a backend crash past the initial startup window", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-readiness-retry-");
  const p = await endpoint(home);
  const { version } = await import("../src/mcp.ts");
  await mkdir(p.dir, { mode: 0o700, recursive: true });
  const accepted = Promise.withResolvers<Socket>();
  const listener = createServer((socket) => {
    listener.close();
    socket.write(`${JSON.stringify({ endpoint: p.endpoint, version: version(), protocol: `1:${SCHEMA_VERSION}` })}\n`);
    accepted.resolve(socket);
  });
  await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
  await chmod(p.socket, 0o600);
  const preload = path.join(home, "clock.mjs");
  await writeFile(
    preload,
    `const original = globalThis.setTimeout;
const now = Date.now;
globalThis.setTimeout = (callback, timeout, ...args) => {
  if (timeout > 110_000) {
    Date.now = () => now() + 45_000;
    process.stderr.write('Waiting for migration\\n');
  }
  return original(callback, timeout, ...args);
};`,
  );
  const client = bridge(home, {}, ["--import", preload]);
  const old = await accepted.promise;
  t.after(async () => {
    old.destroy();
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await until(() => Promise.resolve(client.stderr().includes("Waiting for migration")));
  old.destroy();
  await client.initialize();
  assert.ok(JSON.stringify(await toolList(client)).includes("find_skills"));
});

test("the backend rejects invalid session settings before serving MCP", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-invalid-settings-");
  const client = bridge(home);
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.initialize();
  const p = await endpoint(home);
  const socket = createConnection(p.socket);
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  assert.match((await lines.next()).value ?? "", /"protocol"/u);
  assert.equal((await lines.next()).value, "{}");
  socket.write('{"allowedSources":["bad/id"],"skillsSh":false}\n');
  assert.match((await lines.next()).value ?? "", /"ok":false/u);
  assert.equal((await lines.next()).done, true);
  assert.ok(JSON.stringify(await toolList(client)).includes("find_skills"));
});

test("a stalled handshake fails without forwarding session settings", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-stall-");
  const p = await endpoint(home);
  await mkdir(p.dir, { mode: 0o700, recursive: true });
  let received = "";
  const listener = createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString();
    });
  });
  await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
  await chmod(p.socket, 0o600);
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(p.dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  const client = bridge(home, { MARGRAVE_ALLOWED_SOURCES: "private-source" });
  await client.exited;
  assert.notEqual(client.child.exitCode, 0);
  assert.match(client.stderr(), /handshake timed out/u);
  assert.equal(received, "");

  const preload = path.join(home, "socket-error.mjs");
  await writeFile(
    preload,
    `import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';
const connect = net.createConnection;
net.createConnection = (...args) => {
  const socket = connect(...args);
  socket.once('connect', () => setImmediate(() => socket.destroy(new Error('greeting read failed'))));
  return socket;
};
syncBuiltinESMExports();`,
  );
  const interrupted = bridge(home, {}, ["--import", preload]);
  await interrupted.exited;
  assert.notEqual(interrupted.child.exitCode, 0);
  assert.match(interrupted.stderr(), /greeting read failed/u);
});

test("Skills.sh opt-in is isolated per shared session", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-skills-sh-");
  const preload = path.join(home, "fetch.mjs");
  await writeFile(preload, 'globalThis.fetch = async () => Response.json({ skills: [{ source: "owner/repo", skillId: "remote" }] });\n');
  await mockedBackend(t, home, preload);
  const enabled = bridge(home, { MARGRAVE_SKILLS_SH: "1" });
  t.after(async () => {
    await enabled.close();
    await rm(home, { recursive: true, force: true });
  });
  await enabled.initialize();
  const disabled = bridge(home, { MARGRAVE_SKILLS_SH: "0" });
  t.after(() => disabled.close());
  await disabled.initialize();
  const args = { name: "find_skills", arguments: { category: "general", task: "no local matches", catalogQuery: "public query" } };
  assert.match(JSON.stringify(await enabled.request("tools/call", args)), /owner\/repo\/remote/u);
  assert.doesNotMatch(JSON.stringify(await disabled.request("tools/call", args)), /owner\/repo\/remote/u);
});

test("stdin EOF drains a delayed accepted request", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-eof-");
  const preload = path.join(home, "fetch.mjs");
  await writeFile(
    preload,
    'globalThis.fetch = async () => { await new Promise((resolve) => setTimeout(resolve, 500)); return Response.json({ skills: [{ source: "owner/repo", skillId: "delayed" }] }); };\n',
  );
  await mockedBackend(t, home, preload);
  const client = bridge(home, { MARGRAVE_SKILLS_SH: "1" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.initialize();
  const result = client.request("tools/call", {
    name: "find_skills",
    arguments: { category: "general", task: "no local matches", catalogQuery: "public query" },
  });
  client.child.stdin.write('{"jsonrpc":"1.0","method":"notifications/cancelled","params":{"requestId":2}}\n');
  client.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2,"reason":1}}\n');
  client.child.stdin.end();
  assert.match(JSON.stringify(await result), /owner\/repo\/delayed/u);
  await client.exited;
  assert.equal(client.child.exitCode, 0);
});

test("piped server discovery replies after stdin closes", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-pipe-");
  const client = bridge(home);
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  const result = client.request("server/discover", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  });
  client.child.stdin.end();
  assert.match(JSON.stringify(await result), /margrave/u);
  await client.exited;
  assert.equal(client.child.exitCode, 0);
});

test("a killed backend releases its lock and the next bridge recovers", { timeout: 60_000 }, async (t) => {
  const home = await tmp("mg-shared-crash-");
  const p = await endpoint(home);
  const preload = path.join(home, "fetch.mjs");
  const marker = path.join(home, "pending");
  await writeFile(
    preload,
    `import { writeFileSync } from 'node:fs';
import path from 'node:path';
globalThis.fetch = async () => {
  writeFileSync(path.join(process.env.MARGRAVE_HOME, 'pending'), 'started');
  await new Promise((resolve) => setTimeout(resolve, 20000));
  return Response.json({ skills: [] });
};
`,
  );
  const daemon = spawn(process.execPath, ["--import", preload, CLI, "--internal-mcp-backend"], { env: envFor(home), stdio: "ignore" });
  const daemonExit = once(daemon, "exit");
  t.after(async () => {
    if (null === daemon.exitCode && null === daemon.signalCode) daemon.kill("SIGKILL");
    await daemonExit;
    await rm(home, { recursive: true, force: true });
  });
  await until(async () =>
    lstat(p.socket).then(
      (s) => s.isSocket(),
      () => false,
    ),
  );
  const first = bridge(home, { MARGRAVE_SKILLS_SH: "1" });
  t.after(() => first.close());
  await first.initialize();
  const pending = first.request("tools/call", {
    name: "find_skills",
    arguments: { category: "general", task: "no local matches", catalogQuery: "public query" },
  });
  const rejected = assert.rejects(pending, /bridge exited/u);
  await until(async () =>
    lstat(marker).then(
      () => true,
      () => false,
    ),
  );
  daemon.kill("SIGKILL");
  await daemonExit;
  await rejected;
  await first.exited;
  const next = bridge(home);
  t.after(() => next.close());
  await next.initialize();
  assert.ok(JSON.stringify(await toolList(next)).includes("find_skills"));
});

test("unsafe runtime directories and lock permissions are rejected", { timeout: 60_000 }, async () => {
  for (const entry of ["directory", "lock-mode", "lock-links"]) {
    const home = await tmp("mg-shared-unsafe-runtime-");
    const p = await endpoint(home);
    try {
      await mkdir(p.dir, { mode: "directory" === entry ? 0o755 : 0o700, recursive: true });
      if ("directory" === entry) await chmod(p.dir, 0o755);
      if ("directory" !== entry) {
        await writeFile(path.join(p.dir, "process.db"), "", { mode: 0o600 });
        if ("lock-mode" === entry) await chmod(path.join(p.dir, "process.db"), 0o644);
        else {
          const { link } = await import("node:fs/promises");
          await link(path.join(p.dir, "process.db"), path.join(home, "linked-lock"));
        }
      }
      const client = bridge(home);
      await client.exited;
      assert.notEqual(client.child.exitCode, 0);
      assert.match(client.stderr(), /unsafe local MCP (directory|file)/u);
    } finally {
      await rm(p.dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("bridge rejects wrong endpoints, oversized greetings, and invalid session responses", { timeout: 60_000 }, async () => {
  const { version } = await import("../src/mcp.ts");
  for (const scenario of ["endpoint", "large-line", "large-buffer", "invalid-ack", "negative-ack"]) {
    const home = await tmp("mg-shared-handshake-");
    const p = await endpoint(home);
    await mkdir(p.dir, { mode: 0o700, recursive: true });
    let received = "";
    const listener = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString();
        if ("invalid-ack" === scenario) socket.write("not json\n");
        if ("negative-ack" === scenario) socket.write('{"ok":false}\n');
      });
      if ("large-line" === scenario) socket.write(`${"x".repeat(16_385)}\n`);
      else if ("large-buffer" === scenario) socket.write("x".repeat(16_385));
      else
        socket.write(
          `${JSON.stringify({
            endpoint: "endpoint" === scenario ? "wrong" : p.endpoint,
            version: version(),
            protocol: `1:${SCHEMA_VERSION}`,
          })}\n{}\n`,
        );
    });
    await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
    await chmod(p.socket, 0o600);
    const client = bridge(home, { MARGRAVE_ALLOWED_SOURCES: "private-source" });
    try {
      await client.exited;
      assert.notEqual(client.child.exitCode, 0);
      const expected =
        "endpoint" === scenario
          ? /endpoint does not match/u
          : scenario.startsWith("large")
            ? /handshake is too large/u
            : "invalid-ack" === scenario
              ? /Invalid local MCP session response/u
              : /session setup failed/u;
      assert.match(client.stderr(), expected);
      if ("endpoint" === scenario || scenario.startsWith("large")) assert.equal(received, "");
      else assert.match(received, /private-source/u);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await rm(p.dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("bridge preserves buffered handshake tails and forwards malformed MCP input", { timeout: 60_000 }, async (t) => {
  const { version } = await import("../src/mcp.ts");
  const home = await tmp("mg-shared-buffered-");
  const p = await endpoint(home);
  await mkdir(p.dir, { mode: 0o700, recursive: true });
  let received = "";
  let bytes = 0;
  const largeInput = Promise.withResolvers<void>();
  const listener = createServer((socket) => {
    socket.on("error", () => {});
    socket.write(`${JSON.stringify({ endpoint: p.endpoint, version: version(), protocol: `1:${SCHEMA_VERSION}` })}\n{}\n{"ok":true}\n`);
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      received = (received + chunk.toString()).slice(-1024);
      if (10 * 1024 * 1024 + 16_384 < bytes) largeInput.resolve();
      if (received.includes("not-json\n") && received.includes('"method":"tools/list"')) {
        socket.write('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n');
      }
    });
  });
  await new Promise<void>((resolve) => listener.listen(p.socket, resolve));
  await chmod(p.socket, 0o600);
  const client = bridge(home);
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(p.dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  client.child.stdin.write(Buffer.alloc(11 * 1024 * 1024, "x"));
  await largeInput.promise;
  client.child.stdin.write('\nnot-json\n[]\n{"jsonrpc":"2.0","id":99,"result":{}}\n');
  const result = client.request("tools/list", {});
  client.child.stdin.end();
  assert.deepEqual(await result, { tools: [] });
  await client.exited;
  assert.equal(client.child.exitCode, 0);
  assert.match(received, /not-json\n\[\]\n/u);
});

test("backend launch failures report child diagnostics or a fallback", { timeout: 60_000 }, async () => {
  for (const diagnostic of ["backend launch failed", ""]) {
    const home = await tmp("mg-shared-launch-");
    const preload = path.join(home, "spawn.mjs");
    await writeFile(
      preload,
      `import childProcess from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; const spawn = childProcess.spawn; childProcess.spawn = function(file, args, options) { return spawn(file, ['-e', 'process.stderr.write(process.argv[1]); process.exit(1)', '--', process.env.TEST_BACKEND_DIAGNOSTIC], options); }; syncBuiltinESMExports();\n`,
    );
    const client = bridge(home, { TEST_BACKEND_DIAGNOSTIC: diagnostic }, ["--import", preload]);
    try {
      await client.exited;
      assert.notEqual(client.child.exitCode, 0);
      assert.match(client.stderr(), diagnostic ? /backend launch failed/u : /local MCP backend exited during startup/u);
    } finally {
      await client.close();
      const p = await endpoint(home);
      await rm(p.dir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("runtime errors retain their diagnostic and stop startup", { timeout: 60_000 }, async (t) => {
  const root = await tmp("mg-shared-errors-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const preload = path.join(root, "failure.mjs");
  await writeFile(
    preload,
    `import fs from 'node:fs/promises';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
const mode = process.env.TEST_MCP_FAILURE ?? process.env.MARGRAVE_HOME.split('/').at(-1);
const fail = (code) => { throw Object.assign(new Error(mode), { code }); };
const { lstat, mkdir, open } = fs;
if (mode === 'uid') process.getuid = undefined;
if (mode === 'store inaccessible') fs.realpath = async () => fail('EACCES');
if (mode === 'store root missing') fs.realpath = async () => fail('ENOENT');
if (mode === 'runtime inspect failed') fs.lstat = async (file, ...args) =>
  String(file).includes('/.margrave-mcp') ? fail('EIO') : lstat(file, ...args);
if (mode === 'runtime removed') fs.lstat = async (file, ...args) =>
  String(file).includes('/.margrave-mcp') ? fail('ENOENT') : lstat(file, ...args);
if (mode === 'migration value') fs.lstat = (file, ...args) => {
  if (String(file).endsWith('/index.db')) throw 'migration value';
  return lstat(file, ...args);
};
if (mode === 'runtime create failed') fs.mkdir = async (file, ...args) =>
  String(file).includes('/.margrave-mcp') ? fail('EIO') : mkdir(file, ...args);
if (mode === 'legacy inspect failed') fs.lstat = async (file, ...args) =>
  String(file).startsWith('/tmp/margrave-') ? fail('EIO') : lstat(file, ...args);
if (mode === 'lock open failed') fs.open = async (file, ...args) =>
  String(file).endsWith('/process.db') ? fail('EACCES') : open(file, ...args);
if (mode === 'lock transaction failed') {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql) {
    if (sql === 'BEGIN IMMEDIATE') throw Object.assign(new Error(mode), { errcode: 26 });
    return exec.call(this, sql);
  };
}
if (mode === 'connection failed') {
  net.createConnection = () => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.destroy(Object.assign(new Error(mode), { code: 'EIO' })));
    return socket;
  };
}
if (mode === 'spawn failed') process.execPath = process.env.MARGRAVE_HOME + '/missing-executable';
if (mode === 'startup deadline') {
  let now = Date.now();
  Date.now = () => now += 60_000;
}
syncBuiltinESMExports();
`,
  );
  for (const [mode, command, message] of [
    ["uid", "mcp", /requires a user ID/u],
    ["store inaccessible", "mcp", /store inaccessible/u],
    ["store root missing", "mcp", /store root missing/u],
    ["runtime inspect failed", "mcp", /runtime inspect failed/u],
    ["runtime removed", "mcp", /missing local MCP directory/u],
    ["runtime create failed", "mcp", /runtime create failed/u],
    ["legacy inspect failed", "mcp", /legacy inspect failed/u],
    ["migration value", "mcp", /^margrave: migration value\n$/u],
    ["lock open failed", "--internal-mcp-backend", /lock open failed/u],
    ["lock transaction failed", "--internal-mcp-backend", /lock transaction failed/u],
    ["connection failed", "mcp", /connection failed/u],
    ["spawn failed", "mcp", /spawn .*missing-executable ENOENT/u],
    ["startup deadline", "mcp", /backend did not start/u],
  ] as const) {
    const home = path.join(root, mode);
    await mkdir(home);
    const runtime = await endpoint(home);
    try {
      if ("mcp" === command) {
        if ("migration value" === mode) await mockedBackend(t, home, preload);
        const client = bridge(home, { TEST_MCP_FAILURE: mode }, ["--import", preload]);
        await client.close();
        assert.equal(client.child.exitCode, 1, mode);
        assert.match(client.stderr(), message, mode);
        if ("migration value" === mode) {
          await until(async () =>
            lstat(runtime.socket).then(
              () => false,
              (error: NodeJS.ErrnoException) => {
                if ("ENOENT" === error.code) return true;
                throw error;
              },
            ),
          );
        }
      } else {
        const result = await runCli([command], {
          home,
          nodeArgs: ["--import", preload],
          extra: { TEST_MCP_FAILURE: mode },
        });
        assert.equal(result.code, 1, mode);
        assert.match(result.stderr, message, mode);
        assert.equal(result.stdout, "");
      }
    } finally {
      await rm(runtime.dir, { recursive: true, force: true });
    }
  }
});

test("the standalone bridge launches the same executable with only the backend command", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-standalone-");
  const preload = path.join(home, "standalone.mjs");
  await writeFile(
    preload,
    `import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
export function isSea() { return true; }
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:sea') return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const spawn = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  assert.equal(file, process.execPath);
  assert.deepEqual(args, ['--internal-mcp-backend']);
  return spawn(file, [process.argv[1], ...args], options);
};
syncBuiltinESMExports();`,
  );
  const client = bridge(home, {}, ["--import", preload]);
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.initialize();
  assert.ok(JSON.stringify(await toolList(client)).includes("find_skills"));
});

test("a connecting bridge reuses the backend while a hosted session terminates", { timeout: 30_000 }, async (t) => {
  const home = await tmp("mg-shared-hosted-close-");
  const p = await endpoint(home);
  const termination = Promise.withResolvers<() => void>();
  const host = createHttpServer((req, res) => {
    if ("DELETE" === req.method) {
      termination.resolve(() => {
        res.writeHead(204).end();
      });
      return;
    }
    if ("GET" === req.method) {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const message = JSON.parse(body) as { id?: number; method: string };
      if ("notifications/initialized" === message.method) {
        res.writeHead(202).end();
        return;
      }
      const initialize = "initialize" === message.method;
      if (initialize) res.setHeader("mcp-session-id", "idle-fixture");
      res.setHeader("content-type", "application/json");
      const result = initialize
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { content: [{ type: "text", text: "hosted reply" }] };
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  const address = host.address();
  assert.ok(address && "object" === typeof address);
  const hybrid = bridge(home, {}, [], ["--hosted-url", `http://127.0.0.1:${address.port}/mcp`]);
  t.after(async () => {
    await hybrid.close();
    const closed = once(host, "close");
    host.close();
    host.closeAllConnections();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  await hybrid.initialize();
  const socketId = (await lstat(p.socket)).ino;
  assert.match(
    JSON.stringify(await hybrid.request("tools/call", { name: "hosted_load_skill", arguments: { id: "fixture" } })),
    /hosted reply/u,
  );
  await hybrid.close();
  const finish = await termination.promise;
  try {
    // Keep teardown pending past the listener's idle period.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const other = bridge(home);
    t.after(() => other.close());
    await other.initialize();
    assert.equal((await lstat(p.socket)).ino, socketId);
  } finally {
    finish();
  }
});
