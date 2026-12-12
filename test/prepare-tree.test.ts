import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fsp, { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { promisify } from "node:util";
import { checkMacAcl, controlledDirectory, inventoryTree } from "../src/prepare-tree.ts";

test("preparation ACL checks accept read permissions and reject mutation grants in every batch", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const realExecFile = promisify(childProcess.execFile);
  let acl = "";
  let output: string | undefined;
  let failure: Error | undefined;
  const calls: string[][] = [];
  const execFile = Object.assign(childProcess.execFile.bind(childProcess), {
    [promisify.custom]: (file: string, args: string[], options: Parameters<typeof realExecFile>[2]) => {
      assert.equal(file, "/bin/ls");
      assert.deepEqual(args.slice(0, 2), ["-ldbenf", "--"]);
      assert.deepEqual(options, { env: { LC_ALL: "C" } });
      calls.push(args.slice(2));
      if (failure) return Promise.reject(failure);
      return Promise.resolve({
        stdout:
          output ??
          args
            .slice(2)
            .map((name) => `-rw-------  1 501 20 1 Dec 1 00:00 ${name}\n${acl}`)
            .join(""),
        stderr: "",
      });
    },
  });
  mock.property(childProcess, "execFile", execFile);
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
  });
  const paths = Array.from({ length: 65 }, (_, i) => `/fixture/file-${i}`);
  for (const permission of [
    "read",
    "list",
    "search",
    "execute",
    "readattr",
    "readextattr",
    "readsecurity",
    "synchronize",
    "file_inherit",
    "directory_inherit",
    "limit_inherit",
    "only_inherit",
    "inherited",
  ]) {
    acl = ` 0: everyone allow ${permission}\n`;
    await assert.doesNotReject(checkMacAcl([paths[0]!]));
  }
  acl = " 0: everyone deny write\n";
  await assert.doesNotReject(checkMacAcl([paths[0]!]));
  acl = " 0: everyone allow read,write\n";
  await assert.rejects(checkMacAcl([paths[0]!]), /ACL that grants mutation access/u);
  acl = "";
  calls.length = 0;
  await checkMacAcl(paths);
  assert.deepEqual(
    calls.map((batch) => batch.length),
    [64, 1],
  );
  calls.length = 0;
  await checkMacAcl(paths.slice(0, 64));
  assert.deepEqual(
    calls.map((batch) => batch.length),
    [64],
  );
  const tree = await mkdtemp(path.join(tmpdir(), "mg-prepare-acl-"));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(path.join(tree, "file"), "contents");
  calls.length = 0;
  const canonical = await controlledDirectory(tree, process.getuid!());
  const ancestors = [canonical];
  let current = canonical;
  do {
    current = path.dirname(current);
    ancestors.push(current);
  } while (path.dirname(current) !== current);
  assert.deepEqual(calls.flat(), ancestors);
  acl = " 0: everyone allow write\n";
  await assert.rejects(inventoryTree(tree, process.getuid!()), /ACL that grants mutation access/u);
  acl = "";
  acl = "    12: everyone allow read,readattr\n";
  await assert.doesNotReject(checkMacAcl([paths[0]!]));
  for (const invalid of [
    "prefix-rw-------  1 501 20 1 Dec 1 00:00 /fixture/file-0\n",
    "-rw-------  1 501 20 1 Dec 1 00:00 /fixture/file-0\nx 0: everyone allow read\n",
    "-rw-------  1 501 20 1 Dec 1 00:00 /fixture/file-0\n 0: everyone allow read trailing\n",
    " 0: everyone allow read\n",
    "",
  ]) {
    output = invalid;
    await assert.rejects(checkMacAcl([paths[0]!]), /could not read macOS file ACLs/u);
  }
  output = "-rw-------  1 501 20 1 Dec 1 00:00 /fixture/file-0\n";
  await assert.rejects(checkMacAcl(paths.slice(0, 2)), /could not read macOS file ACLs/u);
  output += "-rw-------  1 501 20 1 Dec 1 00:00 /fixture/extra\n 0: everyone allow write\n";
  await assert.rejects(checkMacAcl([paths[0]!]), /could not read macOS file ACLs/u);
  output = undefined;
  failure = new Error("fixture ls failure");
  await assert.rejects(checkMacAcl([paths[0]!]), (error: Error) => {
    assert.match(error.message, /could not read macOS file ACLs.*file-0/u);
    assert.equal(error.cause, failure);
    return true;
  });
  failure = undefined;
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  calls.length = 0;
  await checkMacAcl(paths);
  assert.equal(calls.length, 0);
});

test("preparation tree copies content and modes and rejects unsafe entries", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "mg-prepare-tree-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "source");
  const destination = path.join(root, "copy");
  await mkdir(source, { mode: 0o700 });
  await mkdir(path.join(source, "nested"), { mode: 0o750 });
  await writeFile(path.join(source, "z.txt"), "last\n", { mode: 0o600 });
  await writeFile(path.join(source, "nested", "a.txt"), "first\n", { mode: 0o640 });
  const directories: string[] = [];
  const uid = process.getuid!();
  const realOpen = fsp.open;
  const openMock = t.mock.method(fsp, "open", (async (file: string, ...args: unknown[]) => {
    if (file.startsWith(`${destination}/`)) assert.equal((await lstat(path.dirname(file))).mode & 0o777, 0o700);
    const handle = await (realOpen as (...values: unknown[]) => ReturnType<typeof realOpen>)(file, ...args);
    if (file.startsWith(`${destination}/`)) assert.equal((await handle.stat()).mode & 0o777, 0o600);
    return handle;
  }) as typeof fsp.open);
  const realReaddir = fsp.readdir;
  const readMock = t.mock.method(fsp, "readdir", (async (file: string, ...args: unknown[]) => {
    const names = await (realReaddir as (...values: unknown[]) => Promise<string[]>)(file, ...args);
    return names.reverse();
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  let entries: Awaited<ReturnType<typeof inventoryTree>>;
  try {
    entries = await inventoryTree(source, uid, { root: destination, directories });
  } finally {
    openMock.mock.restore();
    readMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual([...entries.keys()], ["", "nested", "nested/a.txt", "z.txt"]);
  assert.equal(entries.get("nested/a.txt")?.digest, createHash("sha256").update("first\n").digest("hex"));
  assert.equal(entries.get("nested")?.digest, null);
  assert.equal(await readFile(path.join(destination, "nested", "a.txt"), "utf8"), "first\n");
  assert.equal((await lstat(path.join(destination, "nested", "a.txt"))).mode & 0o777, 0o640);
  assert.equal((await lstat(path.join(destination, "nested"))).mode & 0o777, 0o750);
  assert.deepEqual(directories, [destination, path.join(destination, "nested")]);
  await symlink("z.txt", path.join(source, "link"));
  await assert.rejects(inventoryTree(source, uid), /requires regular files and directories/u);
  await rm(path.join(source, "link"));
  await chmod(path.join(source, "z.txt"), 0o666);
  await assert.rejects(inventoryTree(source, uid), /requires a path under your control/u);
  await chmod(path.join(source, "z.txt"), 0o4600);
  await assert.rejects(inventoryTree(source, uid), /cannot copy special permission bits/u);
});

test("preparation tree rejects files changed between inspection and opening", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "mg-prepare-changed-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, "file");
  await writeFile(file, "contents");
  const realOpen = fsp.open;
  for (const change of ["type", "device", "inode", "mode", "owner"] as const) {
    const openMock = t.mock.method(fsp, "open", (async (name: string, ...args: unknown[]) => {
      const handle = await (realOpen as (...values: unknown[]) => ReturnType<typeof realOpen>)(name, ...args);
      if (name === file) {
        const stat = await handle.stat();
        if ("type" === change) stat.isFile = () => false;
        if ("device" === change) stat.dev += 1;
        if ("inode" === change) stat.ino += 1;
        if ("mode" === change) stat.mode ^= 0o100;
        if ("owner" === change) stat.uid += 1;
        t.mock.method(handle, "stat", () => Promise.resolve(stat));
      }
      return handle;
    }) as typeof fsp.open);
    syncBuiltinESMExports();
    try {
      await assert.rejects(inventoryTree(root, process.getuid!()), /file that changed/u);
    } finally {
      openMock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("preparation tree accepts only controlled directories and safe ancestors", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  const uid = 501;
  const child = await lstat(tmpdir());
  const parent = await lstat(tmpdir());
  const root = await lstat(tmpdir());
  child.uid = uid;
  child.mode = 0o700;
  child.isDirectory = () => true;
  parent.uid = 0;
  parent.mode = 0o1777;
  root.uid = 0;
  root.mode = 0o755;
  const lstatMock = t.mock.method(fsp, "lstat", ((file: string) =>
    Promise.resolve("/fixture/child" === file ? child : "/fixture" === file ? parent : root)) as typeof fsp.lstat);
  const realpathMock = t.mock.method(fsp, "realpath", ((file: string) => Promise.resolve(file)) as typeof fsp.realpath);
  syncBuiltinESMExports();
  try {
    assert.equal(await controlledDirectory("/fixture/child", uid), "/fixture/child");
    parent.mode = 0o777;
    await assert.rejects(controlledDirectory("/fixture/child", uid), /requires a path under your control/u);
    parent.uid = uid;
    parent.mode = 0o1777;
    await assert.rejects(controlledDirectory("/fixture/child", uid), /requires a path under your control/u);
    parent.uid = 0;
    parent.mode = 0o755;
    child.uid = 502;
    await assert.rejects(controlledDirectory("/fixture/child", uid), /requires a path under your control/u);
    child.uid = 0;
    child.mode = 0o1777;
    await assert.rejects(controlledDirectory("/fixture/child", uid), /requires a path under your control/u);
    child.uid = uid;
    child.isDirectory = () => false;
    await assert.rejects(controlledDirectory("/fixture/child", uid), /requires a regular directory/u);
  } finally {
    lstatMock.mock.restore();
    realpathMock.mock.restore();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
  }
});
