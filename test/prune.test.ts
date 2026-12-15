import { mcpTestEnv, mcpTestAccountHome } from "./mcp-test-env.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ownedStage } from "../src/source-files.ts";
import { sha256 } from "../src/store-files.ts";
import { CLI, catalogRecords, cliMg, cliSetup, git, localSource, makeRepo, runCli, tmp, useHome, writeCatalogRecords } from "./helpers.ts";

const snapshot = `${"a".repeat(40)}-${"b".repeat(16)}`;

async function fixture(t: TestContext) {
  const cli = await cliSetup();
  const { home, fakeBin } = cli;
  t.after(() => Promise.all([home, fakeBin].map((dir) => rm(dir, { recursive: true, force: true }))));
  const env = mcpTestEnv({ MARGRAVE_HOME: home });
  const exec = (args: string[], nodeArgs?: string[]) => cliMg(cli, args, env, nodeArgs);
  assert.equal((await exec(["reindex"])).code, 0);
  await mkdir(path.join(home, "staging"));
  const key = sha256(await realpath(home)).slice(0, 24);
  const runtime = path.join(mcpTestAccountHome(), ".margrave-mcp", key);
  const short = `/tmp/margrave-${process.getuid!()}-${key}`;
  t.after(() => rm(short, { recursive: true, force: true }));
  const retired = path.join(home, "snapshots", "retired", snapshot);
  const file = path.join(retired, "contents");
  await mkdir(retired, { recursive: true });
  await writeFile(file, "retired data");
  return { home, env, exec, runtime, short, retired, file };
}

async function createRuntime(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "process.db");
  await writeFile(lock, "", { mode: 0o600 });
  return lock;
}

test("offline prune reclaims retired and removed Git snapshots and keeps referenced bytes", async (t) => {
  const f = await fixture(t);
  const repo = await makeRepo();
  t.after(() => rm(repo.dir, { recursive: true, force: true }));
  const install = await f.exec(["install", repo.url]);
  assert.equal(install.code, 0, install.stderr);
  const [first] = catalogRecords(f.home);
  assert.ok(first?.snapshot);
  const dir = path.join(f.home, "snapshots", first.id);
  const old = path.join(dir, first.snapshot);
  assert.equal((await f.exec(["install", path.join(old, "skills")])).code, 0);
  const local = catalogRecords(f.home).find((rec) => "local" === rec.kind)!;
  const outside = await tmp();
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(path.join(old, "skills", "react-perf"), path.join(outside, "linked-skill"));
  assert.equal((await f.exec(["install", outside])).code, 0);
  const linked = catalogRecords(f.home).find((rec) => rec.spec === outside)!;
  await writeFile(path.join(repo.dir, "skills", "react-perf", "note.txt"), "new revision");
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-m", "New revision");
  const update = await f.exec(["update", first.id]);
  assert.equal(update.code, 0, update.stderr);
  const current = catalogRecords(f.home).find((rec) => rec.id === first.id)!;
  assert.notEqual(current.snapshot, first.snapshot);
  const active = path.join(dir, current.snapshot!);
  await writeFile(path.join(dir, "foreign"), "keep");
  const alias = path.join(dir, snapshot);
  await symlink(old, alias);
  const initial = await f.exec(["prune"]);
  assert.deepEqual(initial, { code: 0, stdout: "pruned 1 snapshots and 0 MCP runtime directories\n", stderr: "" });
  await assert.rejects(lstat(path.dirname(f.retired)), { code: "ENOENT" });
  assert.ok((await lstat(old)).isDirectory());
  assert.ok((await lstat(active)).isDirectory());
  assert.ok((await lstat(alias)).isSymbolicLink());
  const loaded = await f.exec(["load", `${first.id}/react-perf`, "--file", "note.txt"]);
  assert.equal(loaded.code, 0, loaded.stderr);
  assert.match(loaded.stdout, /new revision/u);
  assert.equal((await f.exec(["remove", local.id])).code, 0);
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 0 snapshots and 0 MCP runtime directories\n", stderr: "" });
  assert.equal((await f.exec(["load", `${linked.id}/react-perf`])).code, 0);
  assert.equal((await f.exec(["remove", linked.id])).code, 0);
  assert.equal((await f.exec(["remove", first.id])).code, 0);
  const final = await f.exec(["prune"]);
  assert.deepEqual(final, { code: 0, stdout: "pruned 2 snapshots and 0 MCP runtime directories\n", stderr: "" });
  await assert.rejects(lstat(old), { code: "ENOENT" });
  await assert.rejects(lstat(active), { code: "ENOENT" });
  assert.ok((await lstat(alias)).isSymbolicLink());
  assert.equal(await readFile(path.join(dir, "foreign"), "utf8"), "keep");
});

test("prune preserves active Git snapshots reached by an alternate directory spelling", async (t) => {
  const f = await fixture(t);
  const repo = await makeRepo();
  t.after(() => rm(repo.dir, { recursive: true, force: true }));
  assert.equal((await f.exec(["install", repo.url])).code, 0);
  const [record] = catalogRecords(f.home);
  assert.ok(record?.snapshot);
  const snapshots = path.join(f.home, "snapshots");
  const source = path.join(snapshots, record.id);
  const renamed = path.join(snapshots, record.id.toUpperCase());
  assert.notEqual(source, renamed);
  await rename(source, renamed);
  if (!(await lstat(source).catch(() => undefined))) await symlink(renamed, source);
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 1 snapshots and 0 MCP runtime directories\n", stderr: "" });
  assert.ok((await lstat(path.join(renamed, record.snapshot))).isDirectory());
});

test("prune can reclaim unrelated files when a registered Git snapshot is missing", async (t) => {
  const f = await fixture(t);
  const repo = await makeRepo();
  t.after(() => rm(repo.dir, { recursive: true, force: true }));
  assert.equal((await f.exec(["install", repo.url])).code, 0);
  const [record] = catalogRecords(f.home);
  assert.ok(record?.snapshot);
  await rm(path.join(f.home, "snapshots", record.id, record.snapshot), { recursive: true });
  await createRuntime(f.runtime);
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 1 snapshots and 1 MCP runtime directories\n", stderr: "" });
  assert.deepEqual(catalogRecords(f.home), [record]);
});

test("offline prune accepts a new store with no snapshots", async (t) => {
  const { home, fakeBin } = await cliSetup();
  t.after(async () => {
    await Promise.all([home, fakeBin].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const options = { home, extra: mcpTestEnv({}) };
  const result = await runCli(["prune"], options);
  assert.deepEqual(result, { code: 0, stdout: "pruned 0 snapshots and 0 MCP runtime directories\n", stderr: "" });
  const runtime = path.join(mcpTestAccountHome(), ".margrave-mcp", sha256(await realpath(home)).slice(0, 24));
  await mkdir(runtime, { mode: 0o700, recursive: true });
  assert.deepEqual(await runCli(["prune"], options), { code: 0, stdout: "pruned 0 snapshots and 1 MCP runtime directories\n", stderr: "" });
  await assert.rejects(lstat(runtime), { code: "ENOENT" });
});

test("offline prune clears both idle runtime paths and new bridges share one listener", async (t) => {
  const f = await fixture(t);
  await createRuntime(f.runtime);
  await createRuntime(f.short);
  const stale = path.join(f.runtime, "stale");
  const listener = createServer();
  listener.listen(stale);
  await once(listener, "listening");
  const socket = path.join(f.runtime, "mcp.sock");
  await rename(stale, socket);
  await chmod(socket, 0o600);
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 1 snapshots and 2 MCP runtime directories\n", stderr: "" });
  await assert.rejects(lstat(f.runtime), { code: "ENOENT" });
  await assert.rejects(lstat(f.short), { code: "ENOENT" });
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 0 snapshots and 0 MCP runtime directories\n", stderr: "" });

  const clients = [new Client({ name: "one", version: "1" }), new Client({ name: "two", version: "1" })];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
  });
  let inode: number | undefined;
  for (const client of clients) {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env: f.env }));
    assert.ok((await client.listTools()).tools.some(({ name }) => "find_skills" === name));
    const active = (await lstat(socket)).ino;
    inode ??= active;
    assert.equal(active, inode);
  }
  await clients[0]!.close();
  assert.ok((await clients[1]!.listTools()).tools.some(({ name }) => "find_skills" === name));
  assert.equal((await lstat(socket)).ino, inode);
  await clients[1]!.close();
});

test("offline prune preserves a runtime directory with an unknown entry", async (t) => {
  const f = await fixture(t);
  const lock = await createRuntime(f.runtime);
  const unowned = path.join(f.runtime, "foreign");
  await writeFile(unowned, "keep");
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 1 snapshots and 0 MCP runtime directories\n", stderr: "" });
  assert.equal(await readFile(unowned, "utf8"), "keep");
  assert.ok((await lstat(lock)).isFile());
});

test("prune tolerates a missing local path and unrelated stage and snapshot entries", async (t) => {
  const f = await fixture(t);
  const local = await localSource("alpha");
  writeCatalogRecords(f.home, [local.record("local")]);
  await rm(local.dir, { recursive: true });
  await writeFile(path.join(f.home, "staging", "unknown"), "keep");
  const stage = path.join(f.home, "staging", "s-ABCDE1");
  await mkdir(stage);
  const owner = new DatabaseSync(path.join(stage, ".margrave-owner.db"));
  try {
    owner.exec("CREATE TABLE owner(name TEXT NOT NULL)");
    owner.prepare("INSERT INTO owner(name) VALUES (?)").run(path.basename(stage));
  } finally {
    owner.close();
  }
  const foreign = path.join(f.home, "snapshots", "@foreign", snapshot);
  await mkdir(foreign, { recursive: true });
  await writeFile(path.join(f.home, "snapshots", "foreign"), "keep");
  assert.deepEqual(await f.exec(["prune"]), { code: 0, stdout: "pruned 1 snapshots and 0 MCP runtime directories\n", stderr: "" });
  assert.ok((await lstat(foreign)).isDirectory());
  assert.ok((await lstat(stage)).isDirectory());
});

async function runtimeContents(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if ("ENOENT" !== error.code) throw error;
    return null;
  });
  if (null === entries) return null;
  return Promise.all(
    entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => ({
        name: entry.name,
        socket: entry.isSocket(),
        data: entry.isFile() ? await readFile(path.join(dir, entry.name)) : null,
      })),
  );
}

test("prune refusals preserve snapshots and runtime entries", async (t) => {
  const cases = {
    "missing catalog": /cannot prune snapshots without a current catalog/u,
    "invalid catalog": /not a supported margrave catalog/u,
    "orphaned skill": /catalog with an unregistered skill source/u,
    "pending publication": /incomplete catalog publication/u,
    "pending restore": /incomplete lock restore/u,
    "unsafe restore path": /unsafe store directory/u,
    "unsafe staging directory": /unsafe staging directory/u,
    "stage entry is a file": /staging ownership is uncertain/u,
    "stage owner absent": /staging ownership is uncertain/u,
    "stage owner mismatched": /staging ownership is uncertain/u,
    "stage owner": /source operation is active/u,
    "invalid local path": /ENOTDIR/u,
    "invalid Git snapshot path": /ENOTDIR/u,
    "locked runtime": /backend holds its lock/u,
    "locked short runtime": /backend holds its lock/u,
    "read-only runtime directory": /EACCES/u,
    "read-only runtime parent": /EACCES/u,
    "runtime unlink denied": /runtime delete denied/u,
    "runtime rmdir denied": /runtime delete denied/u,
    "active socket": /backend is listening/u,
    "socket inspection failed": /runtime inspection failed/u,
    "unsafe short runtime parent": /unsafe short MCP runtime parent/u,
  } as const;
  for (const mode of Object.keys(cases) as (keyof typeof cases)[]) {
    await t.test(mode, async (caseTest) => {
      const f = await fixture(caseTest);
      const lockFile = await createRuntime(f.runtime);
      const catalog = path.join(f.home, "index.db");
      const stagePath = path.join(f.home, "staging", "s-ABCDE1");
      let nodeArgs: string[] | undefined;
      let heldRuntime: string | undefined;
      let orphanedSkill: string | undefined;
      switch (mode) {
        case "missing catalog":
          await rm(catalog);
          await rm(path.join(f.home, "catalog-published"), { force: true });
          break;
        case "invalid catalog":
          await writeFile(catalog, "invalid catalog");
          break;
        case "orphaned skill": {
          const repo = await makeRepo();
          caseTest.after(() => rm(repo.dir, { recursive: true, force: true }));
          assert.equal((await f.exec(["install", repo.url])).code, 0);
          const [installed] = catalogRecords(f.home);
          assert.ok(installed?.snapshot);
          orphanedSkill = path.join(f.home, "snapshots", installed.id, installed.snapshot, "skills", "react-perf", "SKILL.md");
          const db = new DatabaseSync(catalog);
          try {
            db.exec("DELETE FROM sources");
          } finally {
            db.close();
          }
          break;
        }
        case "pending publication":
          await writeFile(path.join(f.home, "catalog-published"), "pending incomplete\n");
          break;
        case "pending restore": {
          const pending = path.join(f.home, "restore-pending");
          await mkdir(pending);
          await writeFile(path.join(pending, "retired.json"), "pending");
          break;
        }
        case "unsafe restore path":
          await symlink(f.retired, path.join(f.home, "restore-pending"));
          break;
        case "unsafe staging directory":
          await rm(path.join(f.home, "staging"), { recursive: true });
          await writeFile(path.join(f.home, "staging"), "foreign");
          break;
        case "stage entry is a file":
          await writeFile(stagePath, "foreign");
          break;
        case "stage owner absent":
          await mkdir(stagePath);
          break;
        case "stage owner mismatched": {
          await mkdir(stagePath);
          const owner = new DatabaseSync(path.join(stagePath, ".margrave-owner.db"));
          owner.exec("CREATE TABLE owner(name TEXT NOT NULL); INSERT INTO owner(name) VALUES ('s-other1')");
          owner.close();
          break;
        }
        case "stage owner": {
          useHome(caseTest, f.home);
          const stage = await ownedStage("s-");
          caseTest.after(() => stage.close());
          const staging = path.join(stage.dir, "clone");
          await rename(f.retired, staging);
          await rename(staging, f.retired);
          break;
        }
        case "invalid local path": {
          const local = await localSource("alpha");
          caseTest.after(() => rm(local.dir, { recursive: true, force: true }));
          const record = local.record("local");
          writeCatalogRecords(f.home, [{ ...record, path: path.join(f.file, "not-a-directory") }]);
          break;
        }
        case "invalid Git snapshot path": {
          const repo = await makeRepo();
          caseTest.after(() => rm(repo.dir, { recursive: true, force: true }));
          assert.equal((await f.exec(["install", repo.url])).code, 0);
          const [installed] = catalogRecords(f.home);
          assert.ok(installed);
          const parent = path.join(f.home, "snapshots", installed.id);
          await rm(parent, { recursive: true });
          await writeFile(parent, "not a directory");
          break;
        }
        case "locked runtime":
        case "locked short runtime":
          heldRuntime = "locked runtime" === mode ? lockFile : await createRuntime(f.short);
          break;
        case "read-only runtime directory":
        case "read-only runtime parent": {
          const dir = "read-only runtime directory" === mode ? f.runtime : path.dirname(f.runtime);
          await chmod(dir, 0o500);
          caseTest.after(() => chmod(dir, 0o700));
          break;
        }
        case "runtime unlink denied":
        case "runtime rmdir denied": {
          const unlink = "runtime unlink denied" === mode;
          if (!unlink) await rm(lockFile);
          const preload = path.join(f.home, "deny-runtime-delete.mjs");
          await writeFile(
            preload,
            `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const name = ${JSON.stringify(unlink ? "unlink" : "rmdir")};
const file = ${JSON.stringify(unlink ? lockFile : f.runtime)};
const remove = fs[name];
fs[name] = async (target, ...args) => {
  if (target === file) throw Object.assign(new Error("runtime delete denied"), { code: "EACCES" });
  return remove(target, ...args);
};
syncBuiltinESMExports();`,
          );
          nodeArgs = ["--import", preload];
          break;
        }
        case "active socket":
        case "socket inspection failed": {
          const listener = createServer((connection) => connection.end());
          const socket = path.join(f.runtime, "mcp.sock");
          listener.listen(socket);
          await once(listener, "listening");
          await chmod(socket, 0o600);
          caseTest.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
          if ("socket inspection failed" === mode) {
            const preload = path.join(f.home, "runtime-inspection.mjs");
            await writeFile(
              preload,
              `import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
net.createConnection = () => {
  const socket = new net.Socket();
  queueMicrotask(() => socket.destroy(Object.assign(new Error("runtime inspection failed"), { code: "EIO" })));
  return socket;
};
syncBuiltinESMExports();`,
            );
            nodeArgs = ["--import", preload];
          }
          break;
        }
        case "unsafe short runtime parent": {
          await createRuntime(f.short);
          const preload = path.join(f.home, "short-parent.mjs");
          await writeFile(
            preload,
            `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const stat = fs.stat;
fs.stat = async (file, ...args) => {
  const info = await stat(file, ...args);
  if (file === "/tmp") info.mode = 0o777;
  return info;
};
syncBuiltinESMExports();`,
          );
          nodeArgs = ["--import", preload];
          break;
        }
      }
      const before = await Promise.all([runtimeContents(f.runtime), runtimeContents(f.short)]);
      // Reading process.db in the process that owns the transaction can release its file locks.
      const lock = heldRuntime === undefined ? undefined : new DatabaseSync(heldRuntime);
      let result;
      try {
        lock?.exec("BEGIN IMMEDIATE");
        result = await f.exec(["prune"], nodeArgs);
      } finally {
        lock?.close();
      }
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, cases[mode]);
      assert.equal(await readFile(f.file, "utf8"), "retired data");
      if (orphanedSkill !== undefined) assert.match(await readFile(orphanedSkill, "utf8"), /Body of react-perf/u);
      assert.deepEqual(await Promise.all([runtimeContents(f.runtime), runtimeContents(f.short)]), before);
    });
  }
});
