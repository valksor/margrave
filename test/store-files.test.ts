import assert from "node:assert/strict";
import fsPromises, { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  home as storeHome,
  readLegacySources,
  atomicWrite,
  sourcesRoot,
  stagingRoot,
  reportsRoot,
  sourcesFile,
  indexDbFile,
  publishedMarker,
  ensureDirs,
  readIfExists,
  lstatOrMissing,
  sha256,
  syncPath,
  lstatIfExists,
  MargraveError,
  isRecord,
  isSha256,
  validSelection,
  validSource,
  validScan,
} from "../src/store-files.ts";
import { insertSkills, readSources, temporaryCatalog } from "../src/catalog.ts";
import { runtimePaths } from "../src/mcp-runtime.ts";
import { findSkillsWithCount, formatFind, readSelectedFileBytes } from "../src/skills.ts";

import { fakeRipwire, runCli, tmp, writeSkill, useHome, cliSetup as setup, cliMg as mg, installLocalDir, newEntry } from "./helpers.ts";
import { DatabaseSync } from "node:sqlite";

test("store files corrupt catalog metadata stays out of read diagnostics", async () => {
  const marker = "catalog-marker\u001b[31m";
  const revision = `sha256:${"a".repeat(64)}`;
  const entry = { id: "local/demo", name: "demo", description: "Demo", source: "local", dir: ".", revision, frontmatter: "" };
  for (const manifest of [marker, JSON.stringify([{ path: "SKILL.md", digest: marker, size: 1 }])]) {
    await assert.rejects(readSelectedFileBytes({ ...entry, manifest }, "SKILL.md", revision), (err: unknown) => {
      assert.ok(err instanceof MargraveError);
      assert.equal(err.message, "invalid skill manifest in the catalog. Restore a verified lock or a known-good backup");
      assert.ok(!("cause" in err));
      return true;
    });
  }
  const output = formatFind([{ ...entry, revision: marker, score: 1 }], false);
  assert.match(output, /^   revision: catalog-marker$/mu);
  assert.ok(!output.includes("\u001b"));
});

test("store files search reports a fixed diagnostic for a binary catalog revision", async (t) => {
  const home = await tmp("mg-invalid-revision-");
  t.after(() => rm(home, { recursive: true, force: true }));
  useHome(t, home);
  const { db } = await temporaryCatalog();
  try {
    const entry = newEntry("local", "demo");
    insertSkills(db, [entry]);
    db.prepare("UPDATE skills SET hash = ? WHERE id = ?").run(Buffer.from([27]), entry.id);
    assert.throws(() => findSkillsWithCount(db, entry.id, 1), {
      name: "Error",
      message: "invalid skill revision in the catalog",
    });
  } finally {
    db.close();
  }
});

test("store files use the short MCP runtime when the private runtime cannot be inspected", async (t) => {
  const fixture = await mkdtemp("/tmp/mg-rprobe-");
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const store = path.join(await realpath(fixture), "store");
  const account = path.join(fixture, "user");
  await mkdir(store);
  useHome(t, store);
  const info = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...info, homedir: account }));
  const prefix = sha256(store).slice(0, 24);
  const privateDir = path.join(account, ".margrave-mcp", prefix);
  const stat = fsPromises.lstat;
  const probe = t.mock.method(fsPromises, "lstat", (file: string) => {
    if (file === privateDir) return Promise.reject(Object.assign(new Error("injected private runtime denial"), { code: "EACCES" }));
    return stat(file);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal((await runtimePaths()).dir, `/tmp/margrave-${process.getuid!()}-${prefix}`);
  assert.equal(probe.mock.callCount(), 1);
});

test("a malformed sources.json is an error and nothing is written", async () => {
  const home = await tmp("mg-home-");
  const bin = await fakeRipwire();
  const file = path.join(home, "sources.json");
  await writeFile(file, "{ not json");

  process.env["MARGRAVE_HOME"] = home;
  await assert.rejects(readLegacySources(), /not valid JSON/u);
  await writeFile(file, JSON.stringify([{ id: 1 }]));
  await assert.rejects(readLegacySources(), /malformed/u);

  const src = await tmp("mg-src-");
  await writeSkill(src, "a-skill", "a skill");
  for (const content of ["{ not json", JSON.stringify([{ id: 1 }])]) {
    await writeFile(file, content);
    const r = await runCli(["install", src], { home, fakeBin: bin });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /index\.db is missing/u);
    assert.equal(await readFile(file, "utf8"), content, "sources.json unchanged");
    assert.equal((await readdir(home)).includes("index.db"), false, "no index.db written");
    assert.deepEqual(
      (await readdir(home)).filter((n) => n.endsWith(".tmp")),
      [],
    );
  }
});

test("a missing sources.json is an empty list", async () => {
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  assert.deepEqual(await readSources(), []);
  assert.deepEqual(await readLegacySources(), []);
});

test("home() is MARGRAVE_HOME when set, and ~/.margrave when it is unset or empty", (t) => {
  const prev = process.env["MARGRAVE_HOME"];
  t.after(() => {
    if (prev === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = prev;
  });
  process.env["MARGRAVE_HOME"] = "/some/where";
  assert.equal(storeHome(), "/some/where");
  delete process.env["MARGRAVE_HOME"];
  assert.equal(storeHome(), path.join(homedir(), ".margrave"));
  process.env["MARGRAVE_HOME"] = "";
  assert.equal(storeHome(), path.join(homedir(), ".margrave"));
});

test("a sources.json that cannot be read for a reason other than ENOENT is an error, not an empty list", async (t) => {
  const h = await tmp("mg-home-");
  useHome(t, h);
  await mkdir(path.join(h, "sources.json"));
  await assert.rejects(readLegacySources(), /EISDIR/u);
});

test("every field of a source record is checked", async (t) => {
  const h = await tmp("mg-home-");
  useHome(t, h);
  const good = {
    id: "o__r",
    kind: "git",
    spec: "o/r",
    url: "u",
    subpath: "",
    ref: "refs/heads/main",
    commit: "a".repeat(40),
    snapshot: `${"a".repeat(40)}-${"b".repeat(16)}`,
    installedAt: "now",
  };
  const local = { id: "l", kind: "local", spec: "/p", path: "/p", subpath: "", ref: null, commit: null, installedAt: "now" };
  await writeFile(path.join(h, "sources.json"), JSON.stringify([good, local]));
  assert.equal((await readLegacySources()).length, 2);

  const { url: _url, ...noUrl } = good;
  const bad: Record<string, unknown> = {
    "not an object": 1,
    "a list instead of an object": [],
    "null instead of an object": null,
    "id is not a string": { ...good, id: 1 },
    "id traverses directories": { ...good, id: "../outside" },
    "id is dot": { ...good, id: "." },
    "id is dot-dot": { ...good, id: ".." },
    "spec is not a string": { ...good, spec: 1 },
    "kind is unknown": { ...good, kind: "svn" },
    "subpath is not a string": { ...good, subpath: 1 },
    "ref is neither null nor a string": { ...good, ref: 1 },
    "commit is neither null nor a string": { ...good, commit: 1 },
    "installedAt is not a string": { ...good, installedAt: 1 },
    "a git record without url": noUrl,
    "a local record without path": { ...local, path: undefined },
    "a local record with a relative path": { ...local, path: "relative" },
    "snapshot on a local source": { ...local, snapshot: `${"a".repeat(40)}-${"b".repeat(16)}` },
    "git record without snapshot": { ...good, snapshot: undefined },
    "git record with short ref": { ...good, ref: "main" },
    "snapshot traversal": { ...good, commit: "a".repeat(40), snapshot: `../${"a".repeat(40)}-${"b".repeat(16)}` },
    "snapshot commit mismatch": { ...good, commit: "c".repeat(40), snapshot: `${"a".repeat(40)}-${"b".repeat(16)}` },
    "snapshot nonce malformed": { ...good, commit: "a".repeat(40), snapshot: `${"a".repeat(40)}-${"B".repeat(16)}` },
  };
  for (const [why, record] of Object.entries(bad)) {
    await writeFile(path.join(h, "sources.json"), JSON.stringify([record]));
    await assert.rejects(readLegacySources(), /malformed/u, why);
  }
  await writeFile(path.join(h, "sources.json"), JSON.stringify({ not: "a list" }));
  await assert.rejects(readLegacySources(), /malformed/u, "not a list");
});

test("atomic writes leave no temp file and a reader never sees a partial file", async () => {
  const dir = await tmp("mg-atomic-");
  const file = path.join(dir, "data.json");
  const big = (n: number): string => JSON.stringify({ n, pad: "x".repeat(200_000) });
  await atomicWrite(file, big(0));
  let stop = false;
  const writer = (async () => {
    // oxlint-disable-next-line no-unmodified-loop-condition -- `stop` is set by the reader below while the writer runs
    for (let i = 1; 40 >= i && !stop; i++) await atomicWrite(file, big(i));
  })();
  let reads = 0;
  for (;;) {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { n: number };
    assert.equal(typeof parsed.n, "number");
    reads++;
    if (400 < reads) break;
    if (0 === reads % 20) await new Promise((r) => setImmediate(r));
  }
  stop = true;
  await writer;
  assert.deepEqual(
    (await readdir(dir)).filter((n) => n.endsWith(".tmp")),
    [],
  );
});

test("a catalog record with no url, no path, or an unknown kind stops every command that reads it", async () => {
  const env = await setup();
  const dir = await tmp();
  await writeSkill(dir, "alpha", "alpha skill");
  await installLocalDir(env, dir);
  const base = { spec: "x", subpath: "", ref: null, commit: null, installedAt: "now" };
  const records: Record<string, unknown> = {
    "a git record without url": { ...base, id: "bad__git", kind: "git" },
    "a local record without path": { ...base, id: "bad__local", kind: "local" },
    "a record of an unknown kind": { ...base, id: "bad__kind", kind: "svn", url: "u", path: "/p" },
  };
  for (const [why, record] of Object.entries(records)) {
    const db = new DatabaseSync(path.join(env.home, "index.db"));
    db.prepare("UPDATE sources SET record = ?").run(JSON.stringify(record));
    db.close();
    const before = await readFile(path.join(env.home, "index.db"));
    const id = (record as { id: string }).id;
    for (const args of [["update"], ["update", id], ["remove", id], ["reindex"], ["list"]]) {
      const r = await mg(env, args);
      assert.equal(r.code, 1, `${why}: ${args.join(" ")}`);
      assert.match(r.stderr, /invalid current catalog: source row 1: invalid source record\./u, `${why}: ${args.join(" ")}`);
    }
    assert.deepEqual(await readFile(path.join(env.home, "index.db")), before, `${why}: catalog is unchanged`);
  }
});

test("store files syncPath syncs once and closes after a successful or a failed sync", async (t) => {
  const dir = await tmp("mg-sync-");
  t.after(() => fsPromises.rm(dir, { recursive: true, force: true }));
  for (const fails of [false, true]) {
    const events: string[] = [];
    const open = fsPromises.open.bind(fsPromises);
    const spy = t.mock.method(fsPromises, "open", (async (...args: Parameters<typeof fsPromises.open>) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.push("sync");
        if (fails) throw new Error("sync failed");
        await sync();
      };
      const close = handle.close.bind(handle);
      handle.close = async () => {
        events.push("close");
        await close();
      };
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();
    try {
      if (fails) await assert.rejects(syncPath(dir), /sync failed/u);
      else await syncPath(dir);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(events, ["sync", "close"], fails ? "failed sync" : "successful sync");
  }
});

test("store files lstatOrMissing distinguishes a missing path and rethrows other errors", async (t) => {
  const base = await tmp("mg-lstat-");
  t.after(() => fsPromises.rm(base, { recursive: true, force: true }));
  assert.equal(await lstatOrMissing(path.join(base, "absent")), null);
  assert.ok((await lstatOrMissing(base))?.isDirectory());
  const denied = Object.assign(new Error("injected"), { code: "EACCES" });
  const original = fsPromises.lstat.bind(fsPromises);
  const spy = t.mock.method(fsPromises, "lstat", ((p: string, ...args: unknown[]) =>
    p === base ? Promise.reject(denied) : (original as (...a: unknown[]) => unknown)(p, ...args)) as typeof fsPromises.lstat);
  syncBuiltinESMExports();
  try {
    await assert.rejects(lstatOrMissing(base), (err) => err === denied);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("store files sha256 returns the known digest of a fixed input", () => {
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256(Buffer.from("abc")), sha256("abc"));
});

test("store files paths resolve each home and create both directories", async (t) => {
  const base = await tmp("mg-paths-");
  const homes = [path.join(base, "nested", "one"), path.join(base, "two")];
  useHome(t, homes[0]!);
  for (const h of homes) {
    process.env["MARGRAVE_HOME"] = h;
    assert.equal(storeHome(), h);
    assert.equal(sourcesRoot(), path.join(h, "sources"));
    assert.equal(stagingRoot(), path.join(h, "staging"));
    assert.equal(reportsRoot(), path.join(h, "reports"));
    assert.equal(sourcesFile(), path.join(h, "sources.json"));
    assert.equal(indexDbFile(), path.join(h, "index.db"));
    assert.equal(publishedMarker(), path.join(h, "catalog-published"));
    await ensureDirs();
    await ensureDirs();
    assert.equal((await lstat(path.join(h, "sources"))).isDirectory(), true);
    assert.equal((await lstat(path.join(h, "staging"))).isDirectory(), true);
  }
  process.env["MARGRAVE_HOME"] = path.relative(process.cwd(), homes[0]!);
  assert.equal(storeHome(), homes[0]);
  assert.equal(sourcesFile(), path.join(homes[0]!, "sources.json"));
});

test("store files atomic writes and reads preserve UTF-8 content", async () => {
  const dir = await tmp("mg-atomic-direct-");
  const file = path.join(dir, "nested", "data");
  const content = "héllo 🌿\n";
  await atomicWrite(file, content);
  assert.equal(await readFile(file, "utf8"), content);
  assert.equal(await readIfExists(file), content);
  await atomicWrite(file, "updated");
  assert.equal(await readFile(file, "utf8"), "updated");
  assert.equal(await readIfExists(path.join(dir, "missing")), null);
});

test("store files keep writes preserve existing content and clean up failed links", async (t) => {
  const dir = await tmp("mg-atomic-keep-");
  t.after(() => fsPromises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "report");
  await atomicWrite(file, "first", "keep");
  await atomicWrite(file, "second", "keep");
  assert.equal(await readFile(file, "utf8"), "first");
  assert.deepEqual(await readdir(dir), ["report"]);
  const denied = Object.assign(new Error("link denied"), { code: "EACCES" });
  const mock = t.mock.method(fsPromises, "link", () => Promise.reject(denied));
  syncBuiltinESMExports();
  try {
    await assert.rejects(atomicWrite(path.join(dir, "other"), "data", "keep"), (error) => error === denied);
    assert.deepEqual(await readdir(dir), ["report"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("store files atomic write cleans up rename and open failures", async (t) => {
  const dir = await tmp("mg-atomic-failure-");
  const target = path.join(dir, "target");
  await mkdir(target);
  await assert.rejects(atomicWrite(target, "data"), (err: NodeJS.ErrnoException) => {
    assert.ok("EISDIR" === err.code || "ENOTEMPTY" === err.code || "EEXIST" === err.code);
    return true;
  });
  assert.deepEqual(await readdir(dir), ["target"]);
  const failure = new Error("synthetic open failure");
  const openMock = t.mock.method(fsPromises, "open", () => Promise.reject(failure));
  syncBuiltinESMExports();
  try {
    await assert.rejects(atomicWrite(path.join(dir, "other"), "data"), (err) => err === failure);
    assert.deepEqual(await readdir(dir), ["target"]);
  } finally {
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("store files lstat distinguishes missing and inaccessible paths", async () => {
  const dir = await tmp("mg-lstat-");
  const file = path.join(dir, "file");
  await writeFile(file, "x");
  assert.equal((await lstatIfExists(file))?.isFile(), true);
  assert.equal(await lstatIfExists(path.join(dir, "missing")), null);
  const child = path.join(file, "child");
  await assert.rejects(lstatIfExists(child), (err: Error) => {
    assert.ok(err instanceof MargraveError);
    assert.match(err.message, /^cannot read /u);
    assert.ok(err.message.includes(child));
    assert.ok(err.message.includes("ENOTDIR"));
    return true;
  });
});

test("store files record and digest guards reject coercion and unanchored values", () => {
  assert.equal(isRecord({}), true);
  for (const value of [[], null, 1, "x", () => {}]) assert.equal(isRecord(value), false);
  const digest = "a".repeat(64);
  assert.equal(isSha256(digest), true);
  for (const value of [digest.toUpperCase(), "g".repeat(64), "a", `x${digest}`, `${digest}x`, [digest], null])
    assert.equal(isSha256(value), false);
});

test("store files selection requires sorted nonempty trimmed strings", () => {
  for (const value of [["a"], ["a", "b", "c"]]) assert.equal(validSelection(value), true);
  for (const value of [["a", "a"], ["b", "a"], [" "], [" a"], ["a "], [""], [], null, "a", ["a", 1]])
    assert.equal(validSelection(value), false, JSON.stringify(value));
});

test("store files sources validate location selection refs and scans", () => {
  const sha1 = "a".repeat(40);
  const sha256Commit = "b".repeat(64);
  const git = {
    id: "valid.id",
    kind: "git",
    spec: "x",
    url: "u",
    subpath: "",
    ref: "refs/heads/main",
    commit: sha1,
    snapshot: `${sha1}-${"c".repeat(16)}`,
    installedAt: "now",
  };
  const local = { id: "local", kind: "local", spec: "/p", path: "/p", subpath: "", ref: null, commit: null, installedAt: "now" };
  const scan = { tree: null, version: null, overridden: false, verdict: "clean", code: 0, keys: [], files: [] };
  for (const value of [
    git,
    { ...git, id: ".name" },
    { ...git, id: "..name" },
    local,
    { ...git, selection: ["a", "b"] },
    { ...local, selection: ["a"] },
    { ...git, ref: "refs/tags/v1" },
    { ...git, commit: sha256Commit, snapshot: `${sha256Commit}-${"c".repeat(16)}` },
    { ...git, scan },
    { ...git, reviewedScan: "d".repeat(64) },
    { ...local, ref: "x", commit: "x" },
  ])
    assert.equal(validSource(value), true, JSON.stringify(value));
  const bad = [
    { ...git, selection: [] },
    { ...local, selection: ["b", "a"] },
    { ...local, commit: 1 },
    { ...local, ref: 1 },
    { ...git, ref: [git.ref] },
    ...["", ".", "..", "bad/id", " bad", "bad "].map((id) => ({ ...git, id })),
    { ...git, kind: "other" },
    { ...git, snapshot: [git.snapshot] },
    { ...git, commit: null },
    ...[
      `x${git.snapshot}`,
      `${git.snapshot}x`,
      `${sha1.slice(1)}-${"c".repeat(16)}`,
      `${sha1}-${"c".repeat(15)}`,
      `${sha1}-${"C".repeat(16)}`,
    ].map((snapshot) => ({ ...git, snapshot })),
    { ...git, commit: `x${sha1}`, snapshot: `x${git.snapshot}` },
    { ...git, commit: `x${sha1}` },
    { ...git, commit: `${sha1}x` },
    { ...git, commit: "g".repeat(40) },
    { ...git, ref: "xrefs/heads/main" },
    { ...git, ref: "xrefs/tags/v1" },
    { ...git, ref: "refs/heads/" },
    { ...local, scan },
    { ...local, reviewedScan: "d".repeat(64) },
    { ...git, reviewedScan: "bad" },
    { ...git, reviewedScan: null },
    { ...git, scan: { ...scan, code: 1 } },
  ];
  for (const value of bad) assert.equal(validSource(value), false, JSON.stringify(value));
});

test("store files scans validate verdicts trees and rows", () => {
  const digest = "a".repeat(64);
  const key = (file: unknown, rule: unknown = "rule", severity: unknown = "warn", hash: unknown = digest): string =>
    JSON.stringify([file, rule, severity, hash]);
  const nested = ["nested", "file"].join(path.sep);
  const good = {
    tree: digest,
    version: "1",
    overridden: false,
    verdict: "clean",
    code: 0,
    keys: [
      [key(nested), 1],
      [key("other", "r", "critical"), Number.MAX_SAFE_INTEGER],
    ],
    files: [
      [nested, digest],
      ["other", digest],
    ],
  };
  for (const value of [
    good,
    { ...good, tree: null, version: null, overridden: true },
    { ...good, version: "not a version" },
    { ...good, verdict: "warn", code: 1 },
    { ...good, verdict: "critical", code: 2 },
    { ...good, verdict: "failed", code: null },
    { ...good, verdict: "failed", code: 7 },
  ])
    assert.equal(validScan(value), true, JSON.stringify(value));
  const badPaths = [
    1,
    "",
    path.resolve("absolute"),
    ["..", "file"].join(path.sep),
    ["a", "..", "b"].join(path.sep),
    ["a", "", "b"].join(path.sep),
  ];
  const badKeys: unknown[] = [
    null,
    [],
    [key("x")],
    [key("x"), 1, 2],
    [1, 1],
    [[key("x")], 1],
    [JSON.stringify({ 0: "x", 1: "rule", 2: "warn", 3: digest, length: 4 }), 1],
    [JSON.stringify(["x", "rule", "warn", digest, "extra"]), 1],
    [key("x"), 0],
    [key("x"), 1.5],
    [key("x"), Number.MAX_SAFE_INTEGER + 1],
    ["{", 1],
    [JSON.stringify({}), 1],
    [JSON.stringify(["x"]), 1],
    [key("x", 1), 1],
    [key("x", "r", "low"), 1],
    [key("x", "r", "warn", "bad"), 1],
    ...badPaths.map((p) => [key(p), 1]),
  ];
  const badFiles: unknown[] = [null, [], ["x"], ["x", digest, 1], ["x", 1], ["x", "bad"], ...badPaths.map((p) => [p, digest])];
  const bad: unknown[] = [
    null,
    [],
    { ...good, extra: true },
    { ...good, tree: 1 },
    { ...good, tree: "bad" },
    { ...good, tree: `x${digest}` },
    { ...good, tree: `${digest}x` },
    { ...good, version: 1 },
    { ...good, overridden: 1 },
    { ...good, verdict: "other" },
    { ...good, code: 1 },
    { ...good, verdict: "warn", code: 0 },
    { ...good, verdict: "critical", code: 1 },
    { ...good, verdict: "failed", code: "1" },
    { ...good, keys: null },
    { ...good, files: null },
    ...badKeys.map((row) => ({ ...good, keys: [good.keys[0], row] })),
    ...badFiles.map((row) => ({ ...good, files: [good.files[0], row] })),
  ];
  for (const value of bad) assert.equal(validScan(value), false, JSON.stringify(value));
});

test("store files scan checks the absolute path guard", (t) => {
  const digest = "a".repeat(64);
  const scan = { tree: null, version: null, overridden: false, verdict: "clean", code: 0, keys: [], files: [["C:\\file", digest]] };
  const absoluteMock = t.mock.method(path, "isAbsolute", path.win32.isAbsolute);
  try {
    assert.equal(validScan(scan), false);
    assert.equal(validScan({ ...scan, files: [[["nested", "file"].join(path.sep), digest]] }), true);
  } finally {
    absoluteMock.mock.restore();
  }
});

test("store files legacy parsing reports stable errors and conflict precedence", async (t) => {
  const h = await tmp("mg-legacy-direct-");
  useHome(t, h);
  const file = path.join(h, "sources.json");
  const malformed = `${file} is malformed (expected a list of source records); fix or delete it`;
  const conflict = (row: number): string =>
    `cannot upgrade source row ${row} with scan or selection metadata. Restore a known-good backup or recover the source from a verified lock`;
  const local = { id: "local", kind: "local", spec: "/p", path: "/p", subpath: "", ref: null, commit: null, installedAt: "now" };
  const invalidJson = "credential-marker\u001b";
  assert.throws(
    () => JSON.parse(invalidJson),
    (err: unknown) => {
      assert.ok(err instanceof SyntaxError);
      assert.ok(err.message.includes(invalidJson));
      return true;
    },
  );
  await assert.rejects(readLegacySources(invalidJson), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message, `${file} is not valid JSON. Restore a known-good backup or recover the source from a verified lock`);
    assert.ok(!("cause" in err));
    return true;
  });
  for (const records of [[{ id: invalidJson, scan: null }], [{ id: "selection-only", selection: [] }], [1, { id: "later", scan: null }]]) {
    await assert.rejects(readLegacySources(JSON.stringify(records)), { name: "Error", message: conflict(records.length) });
  }
  for (const value of [[local, 1], [1, local], [{ id: 1, scan: null, selection: [] }], {}]) {
    await assert.rejects(readLegacySources(JSON.stringify(value)), { name: "Error", message: malformed });
  }
  assert.deepEqual(await readLegacySources(JSON.stringify([local])), [local]);
});
