import assert from "node:assert/strict";
import crypto, { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import fsp, { chmod, cp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { mock } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { LockFile } from "../src/lock-format.ts";
import { insertSkills } from "../src/catalog.ts";
import { restoreLock } from "../src/lock.ts";
import { parseLock } from "../src/lock-format.ts";

import { exportLock, indexedEntries, matchesLock, sameInventory, verifyInstalled } from "../src/lock-format.ts";
import { scanSource } from "../src/scan.ts";
import { scanInventory } from "../src/safety.ts";
import { toEntries } from "../src/source-files.ts";
import { parseSpec } from "../src/source-git.ts";
import { installSource } from "../src/sources.ts";
import { atomicWrite } from "../src/store-files.ts";
import {
  catalogRecords,
  changeAtLock,
  fakeRipwire,
  indexRows,
  makeRepo,
  newEntry,
  realExec,
  seedIndex,
  tmp,
  useHome,
  writeCatalogRecords,
  writeIndexRows,
  withPath,
} from "./helpers.ts";

test("keeping an immutable report cleans up after an unexpected link failure", async (t) => {
  const dir = await tmp("mg-review-report-");
  const error = Object.assign(new Error("link denied"), { code: "EACCES" });
  mock.method(fsp, "link", () => Promise.reject(error));
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(atomicWrite(path.join(dir, "report.xml"), "content", "keep"), (failure) => failure === error);
  assert.deepEqual(await fsp.readdir(dir), []);
});

test("lock pending direct validates markers before touching sources", async (t) => {
  const previous = process.env["MARGRAVE_HOME"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  t.after(async () => {
    if (previous === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previous;
    await rm(home, { recursive: true, force: true });
  });
  const spec = pathToFileURL(path.join(home, "nonexistent-repository")).href;
  const parsed = parseSpec(spec);
  assert.equal(parsed.kind, "git");
  const commit = "a".repeat(40);
  const source = {
    spec,
    id: parsed.id,
    url: parsed.url,
    subpath: parsed.subpath,
    ref: "refs/heads/main",
    commit,
    skills: [{ id: `${parsed.id}/skill`, revision: `sha256:${"b".repeat(64)}` }],
  };
  const record = {
    ...parsed,
    spec,
    ref: source.ref,
    commit,
    installedAt: "2026-01-01T00:00:00.000Z",
    snapshot: `${commit}-${"d".repeat(16)}`,
  };
  const scan = { code: 0, files: [], keys: [], overridden: false, tree: null, verdict: "clean", version: null };
  const lock = parseLock({ version: 1, sources: [source] });
  const selectedSource = { ...source, selection: ["skill"] };
  const selectedLock = parseLock({ version: 2, sources: [selectedSource] });
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const marker = path.join(home, "restore-pending", `${source.id}.json`);
  const sentinel = path.join(home, "sources");
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(sentinel, "sentinel");

  const check = async (contents: string, expected: object, expectedLock = lock): Promise<void> => {
    await writeFile(marker, contents);
    await assert.rejects(
      restoreLock(expectedLock, ctx, () => {}),
      expected,
    );
    assert.equal(await readFile(marker, "utf8"), contents);
    assert.equal(await readFile(sentinel, "utf8"), "sentinel");
  };
  const malformed = { message: `pending restore record is malformed: ${source.id}` };
  for (const [pending, expectedLock] of [
    [{ source, record }, lock],
    [{ source, record: { ...record, scan }, original: "c".repeat(64) }, lock],
    [{ source: selectedSource, record: { ...record, selection: ["skill"] } }, selectedLock],
    [{ source: selectedSource, record: { ...record, scan, selection: ["skill"] } }, selectedLock],
    [{ source: selectedSource, record: { ...record, scan, selection: ["skill"], reviewedScan: "a".repeat(64) } }, selectedLock],
  ] as const) {
    await check(JSON.stringify(pending), { code: "EEXIST" }, expectedLock);
  }
  await rm(marker);
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    { code: "EEXIST" },
  );
  assert.deepEqual(await fsp.readdir(path.dirname(marker)), []);
  assert.equal(await readFile(sentinel, "utf8"), "sentinel");
  await mkdir(marker);
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    { code: "EISDIR" },
  );
  assert.deepEqual(await fsp.readdir(marker), []);
  assert.equal(await readFile(sentinel, "utf8"), "sentinel");
  await rm(marker, { recursive: true });

  const otherParsed = parseSpec(pathToFileURL(path.join(home, "other-repository")).href);
  assert.equal(otherParsed.kind, "git");
  const invalidMarkers: unknown[] = [
    null,
    [],
    "marker",
    {},
    { source },
    { source, record, extra: true },
    ...[null, 1, [], ["c".repeat(64)], "c".repeat(63), "c".repeat(65), "C".repeat(64), `x${"c".repeat(64)}`, `${"c".repeat(64)}x`].map(
      (original) => ({
        source,
        record,
        original,
      }),
    ),
    { source: null, record },
    { source: { ...source, extra: true }, record },
    { source: { ...source, ref: "main" }, record },
    { source: { ...source, spec: otherParsed.url, id: otherParsed.id, url: otherParsed.url }, record },
    {
      source: {
        ...source,
        spec: otherParsed.url,
        id: otherParsed.id,
        url: otherParsed.url,
        subpath: otherParsed.subpath,
        skills: [{ id: `${otherParsed.id}/skill`, revision: source.skills[0]!.revision }],
      },
      record: { ...record, ...otherParsed, spec: otherParsed.url },
    },
  ];
  const { installedAt: _installedAt, ...missingInstalledAt } = record;
  const invalidRecords: unknown[] = [
    null,
    [],
    "record",
    missingInstalledAt,
    { ...record, extra: true },
    { ...record, installedAt: null },
    { ...record, scan: null },
    { ...record, selection: null },
    { ...record, selection: ["other"] },
    { ...record, id: "wrong" },
    { ...record, kind: "local" },
    { ...record, ref: "refs/heads/other" },
    { ...record, snapshot: 1 },
    { ...record, snapshot: `x${record.snapshot}` },
    { ...record, snapshot: `${record.snapshot}x` },
    { ...record, snapshot: `${"e".repeat(40)}-${"d".repeat(16)}` },
    { ...record, snapshot: `${commit}-${"d".repeat(15)}` },
    { ...record, snapshot: `${commit}-${"D".repeat(16)}` },
    { ...record, snapshot: [record.snapshot] },
  ];
  await check("{", malformed);
  for (const pending of invalidMarkers) await check(JSON.stringify(pending), malformed);
  for (const invalidRecord of invalidRecords) await check(JSON.stringify({ source, record: invalidRecord }), malformed);
  const otherSource = { ...source, ref: "refs/heads/other" };
  await check(JSON.stringify({ source: otherSource, record: { ...record, ref: otherSource.ref } }), {
    message: `restore is pending for a different lock source: ${source.id}`,
  });

  await rm(sentinel);
  const originalMarker = JSON.stringify({ source, record, original: "c".repeat(64) });
  await writeFile(marker, originalMarker);
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    { message: `installed source differs from the lock: ${source.id}` },
  );
  assert.equal(await readFile(marker, "utf8"), originalMarker);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  assert.equal(existsSync(path.join(home, "sources", source.id)), false);
  assert.equal(existsSync(path.join(home, "snapshots", source.id)), false);
});

test("lock inventory compares source identity and unordered skill revisions", () => {
  const spec = "example/project/skills";
  const parsed = parseSpec(spec);
  assert.equal(parsed.kind, "git");
  const rec = {
    ...parsed,
    spec,
    ref: "refs/heads/main",
    commit: "a".repeat(40),
    installedAt: "2026-01-01T00:00:00.000Z",
    snapshot: `${"a".repeat(40)}-${"d".repeat(16)}`,
  };
  const revision = `sha256:${"b".repeat(64)}`;
  const locked = {
    spec,
    id: parsed.id,
    url: parsed.url,
    subpath: parsed.subpath,
    ref: rec.ref,
    commit: rec.commit,
    skills: [
      { id: `${parsed.id}/a`, revision },
      { id: `${parsed.id}/b`, revision },
    ],
  };
  assert.equal(matchesLock(rec, locked), true);
  assert.equal(matchesLock(rec, { ...locked, selection: null }), true);
  assert.equal(matchesLock({ ...rec, selection: ["a"] }, { ...locked, selection: ["a"] }), true);
  assert.equal(matchesLock({ ...rec, selection: ["a"] }, { ...locked, selection: ["b"] }), false);
  assert.equal(matchesLock({ ...rec, kind: "local" }, locked), false);
  for (const field of ["id", "spec", "url", "subpath", "ref", "commit"] as const)
    assert.equal(matchesLock({ ...rec, [field]: `${rec[field]}-other` }, locked), false, field);

  const entries = [
    { ...locked.skills[1]!, dir: "b", manifest: "b" },
    { ...locked.skills[0]!, dir: "a", manifest: "a" },
  ];
  assert.equal(sameInventory(entries, locked), true);
  assert.equal(sameInventory(entries.slice(1), locked), false);
  assert.equal(sameInventory([...entries, { ...entries[0]!, id: `${parsed.id}/c` }], locked), false);
  assert.equal(sameInventory([{ ...entries[0]!, id: `${parsed.id}/c` }, entries[1]!], locked), false);
  assert.equal(sameInventory([{ ...entries[0]!, revision: `sha256:${"c".repeat(64)}` }, entries[1]!], locked), false);
  const duplicate = { ...entries[1]!, revision: `sha256:${"d".repeat(64)}` };
  const duplicateLock = { ...locked, skills: [locked.skills[0]!, { id: duplicate.id, revision: duplicate.revision }, locked.skills[1]!] };
  assert.equal(sameInventory([entries[0]!, entries[1]!, duplicate], duplicateLock), true);
  assert.equal(sameInventory([entries[0]!, duplicate, entries[1]!], duplicateLock), false);
});

test("lock export API reads sorted source entries and closes the catalog", async (t) => {
  const previous = process.env["MARGRAVE_HOME"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  t.after(() => {
    mock.restoreAll();
    if (previous === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previous;
  });
  assert.deepEqual(await exportLock([]), { version: 2, sources: [] });
  await assert.rejects(exportLock(["missing"]), { message: "--source must be an installed Git source ID" });
  await seedIndex([]);
  assert.deepEqual(await exportLock([]), { version: 2, sources: [] });

  const spec = "example/project";
  const parsed = parseSpec(spec);
  assert.equal(parsed.kind, "git");
  const rec = {
    ...parsed,
    spec,
    ref: "refs/heads/main",
    commit: "a".repeat(40),
    installedAt: "2026-01-01T00:00:00.000Z",
    snapshot: `${"a".repeat(40)}-${"d".repeat(16)}`,
  };
  const local = {
    id: "local",
    kind: "local" as const,
    spec: "/local",
    path: "/local",
    subpath: "",
    ref: null,
    commit: null,
    installedAt: rec.installedAt,
  };
  const revision = `sha256:${"b".repeat(64)}`;
  const a = { ...newEntry(rec.id, "a"), revision, manifest: '["a"]', dir: "skills/a" };
  const b = { ...newEntry(rec.id, "b"), revision, manifest: '["b"]', dir: "skills/b" };
  await rm(path.join(home, "index.db"));
  await seedIndex([b, newEntry(local.id, "other"), a], [rec, local]);
  const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  try {
    assert.deepEqual(
      indexedEntries(db, rec.id).map((row) => ({ ...row })),
      [
        { id: a.id, revision, manifest: a.manifest, dir: a.dir },
        { id: b.id, revision, manifest: b.manifest, dir: b.dir },
      ],
    );
    assert.deepEqual(indexedEntries(db, "missing"), []);
  } finally {
    db.close();
  }
  const closeDescriptor = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "close");
  assert.ok(closeDescriptor?.value);
  let closes = 0;
  mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    closes++;
    return (closeDescriptor.value as typeof DatabaseSync.prototype.close).call(this);
  });
  await assert.rejects(exportLock([]), { message: "select Git sources with --source when the store contains local directories" });
  assert.equal(closes, 1);
  for (const id of ["missing", local.id])
    await assert.rejects(exportLock([id]), { message: "--source must be an installed Git source ID" });
  const wholeLock = {
    version: 2,
    sources: [
      {
        spec,
        id: rec.id,
        url: rec.url,
        subpath: rec.subpath,
        ref: rec.ref,
        commit: rec.commit,
        skills: [
          { id: a.id, revision },
          { id: b.id, revision },
        ],
        selection: null,
      },
    ],
  };
  assert.deepEqual(await exportLock([rec.id]), wholeLock);
  assert.equal(closes, 4);
  mock.restoreAll();
  await rm(path.join(home, "index.db"));
  await seedIndex([b, a], [rec]);
  assert.deepEqual(await exportLock([]), wholeLock);
  assert.deepEqual(await exportLock([rec.id]), wholeLock);
  await rm(path.join(home, "index.db"));
  await seedIndex([a], [{ ...rec, selection: ["a"] }, local]);
  assert.deepEqual(await exportLock([rec.id]), {
    version: 2,
    sources: [
      {
        spec,
        id: rec.id,
        url: rec.url,
        subpath: rec.subpath,
        ref: rec.ref,
        commit: rec.commit,
        skills: [{ id: a.id, revision }],
        selection: ["a"],
      },
    ],
  });
  for (const change of [{ spec: "https://example.invalid/repo?query" }, { url: "https://@example.invalid/repo" }]) {
    await rm(path.join(home, "index.db"));
    await seedIndex([a, b], [rec, { ...rec, id: "other", ...change }]);
    const prepareDescriptor = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "prepare");
    assert.ok(prepareDescriptor?.value);
    const prepareMock = mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if ("SELECT id, hash AS revision, manifest, dir FROM skills WHERE source = ? ORDER BY id" === sql)
        throw new Error("inventory query reached");
      return (prepareDescriptor.value as typeof DatabaseSync.prototype.prepare).call(this, sql);
    });
    const closed: DatabaseSync[] = [];
    const closeMock = mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
      closed.push(this);
      return (closeDescriptor.value as typeof DatabaseSync.prototype.close).call(this);
    });
    try {
      await assert.rejects(exportLock([rec.id, "other"]), {
        message: "lock source URL must not contain credentials, a query, or a fragment",
      });
      assert.equal(closed.length, 1);
      assert.equal(closed[0]?.isOpen, false);
    } finally {
      prepareMock.mock.restore();
      closeMock.mock.restore();
    }
  }
});

test("lock verification compares the real snapshot, indexed inventory, manifest and directory", async (t) => {
  const previous = process.env["MARGRAVE_HOME"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  t.after(() => {
    if (previous === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previous;
  });
  const spec = "example/project";
  const parsed = parseSpec(spec);
  assert.equal(parsed.kind, "git");
  const rec = {
    ...parsed,
    spec,
    ref: "refs/heads/main",
    commit: "a".repeat(40),
    installedAt: "2026-01-01T00:00:00.000Z",
    snapshot: `${"a".repeat(40)}-${"d".repeat(16)}`,
  };
  const dir = path.join(home, "snapshots", rec.id, rec.snapshot);
  for (const name of ["skill", "second"]) {
    await mkdir(path.join(dir, name), { recursive: true });
    await writeFile(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: A skill\n---\n\nContent\n`);
  }
  await symlink(path.join(dir, "skill"), path.join(dir, "link"));
  const scan = await scanSource(dir, false, dir);
  assert.ok(0 < scan.warnings.length);
  const entries = toEntries(rec.id, scan.skills, (d) => path.relative(dir, d));
  assert.equal(entries.length, 2);
  const entry = entries[0]!;
  const locked = {
    spec,
    id: rec.id,
    url: rec.url,
    subpath: rec.subpath,
    ref: rec.ref,
    commit: rec.commit,
    skills: entries.map(({ id, revision }) => ({ id, revision })),
  };
  await seedIndex(entries, [rec]);
  const db = new DatabaseSync(path.join(home, "index.db"));
  t.after(() => db.close());
  await verifyInstalled(rec, locked, db);
  const stale = `sha256:${"c".repeat(64)}`;
  const failure = { message: `installed source differs from the lock: ${rec.id}` };
  db.prepare("UPDATE skills SET hash = ? WHERE id = ?").run(stale, entry.id);
  await assert.rejects(
    verifyInstalled(
      rec,
      { ...locked, skills: locked.skills.map((skill) => (skill.id === entry.id ? { ...skill, revision: stale } : skill)) },
      db,
    ),
    failure,
  );
  await assert.rejects(verifyInstalled(rec, locked, db), failure);
  db.prepare("UPDATE skills SET hash = ?, manifest = ? WHERE id = ?").run(entry.revision, "changed", entry.id);
  await assert.rejects(verifyInstalled(rec, locked, db), failure);
  db.prepare("UPDATE skills SET manifest = ?, dir = ? WHERE id = ?").run(entry.manifest, "changed", entry.id);
  await assert.rejects(verifyInstalled(rec, locked, db), failure);
});

test("an empty store exports and restores an empty lock", async (t) => {
  const previous = process.env["MARGRAVE_HOME"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  t.after(() => {
    if (previous === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previous;
  });
  const lock = await exportLock([]);
  assert.deepEqual(lock, { version: 2, sources: [] });
  const output: string[] = [];
  await restoreLock(lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
  assert.deepEqual(output, []);
  assert.deepEqual(await fsp.readdir(home), []);
});

async function directRestoreFixture(home: string, selected: boolean) {
  const spec = pathToFileURL(path.join(home, "nonexistent-repository")).href;
  const parsed = parseSpec(spec);
  assert.equal(parsed.kind, "git");
  const commit = "a".repeat(40);
  const selection = selected ? ["first", "second"] : null;
  const record = {
    ...parsed,
    spec,
    ref: "refs/heads/main",
    commit,
    snapshot: `${commit}-${"d".repeat(16)}`,
    installedAt: "2026-01-01T00:00:00.000Z",
    ...(null === selection ? {} : { selection }),
  };
  const dir = path.join(home, "snapshots", record.id, record.snapshot);
  for (const name of selected ? ["first", "second", "third"] : ["first", "second"]) {
    await mkdir(path.join(dir, name), { recursive: true });
    await writeFile(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: A skill\n---\n\nContent\n`);
  }
  const scan = await scanSource(dir, false, dir);
  assert.equal(scan.skills.length, selected ? 3 : 2);
  const entries = toEntries(
    record.id,
    scan.skills.filter((skill) => null === selection || selection.includes(skill.name)),
    (d) => path.relative(dir, d),
  );
  const lock = parseLock({
    version: 2,
    sources: [
      {
        spec,
        id: record.id,
        url: record.url,
        subpath: record.subpath,
        ref: record.ref,
        commit,
        selection,
        skills: entries.map(({ id, revision }) => ({ id, revision })),
      },
    ],
  });
  return { record, dir, entries, lock };
}

async function unrelatedLocalFixture(home: string, fixture: Awaited<ReturnType<typeof directRestoreFixture>>) {
  const localDir = path.join(home, "local-source");
  await mkdir(path.join(localDir, "other"), { recursive: true });
  await writeFile(path.join(localDir, "other", "SKILL.md"), "---\nname: other\ndescription: Another skill\n---\n\nContent\n");
  const scan = await scanSource(localDir, false, localDir);
  const local = {
    id: "0-unrelated",
    kind: "local" as const,
    spec: localDir,
    path: localDir,
    subpath: "",
    ref: null,
    commit: null,
    installedAt: fixture.record.installedAt,
  };
  return { local, entries: toEntries(local.id, scan.skills, (dir) => dir) };
}

async function directPending(home: string, fixture: Awaited<ReturnType<typeof directRestoreFixture>>) {
  const { record, dir, lock } = fixture;
  const scan = {
    code: 0,
    files: [],
    keys: [],
    overridden: false,
    tree: await scanInventory(dir),
    verdict: "clean" as const,
    version: null,
  };
  const marker = path.join(home, "restore-pending", `${record.id}.json`);
  const contents = JSON.stringify({ source: lock.sources[0], record: { ...record, scan } });
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, contents);
  return { marker, contents, scan };
}

test("lock restore direct propagates a pending destination lstat error", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await directRestoreFixture(home, false);
  await seedIndex(fixture.entries, [fixture.record]);
  const { marker, contents } = await directPending(home, fixture);
  const before = await readFile(path.join(home, "index.db"));
  const error = Object.assign(new Error("destination denied"), { code: "EACCES" });
  const real = fsp.lstat;
  mock.method(fsp, "lstat", ((file: string, ...args: unknown[]) =>
    file === fixture.dir ? Promise.reject(error) : (real as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.lstat);
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}),
      (err) => err === error,
    );
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(marker, "utf8"), contents);
  assert.deepEqual(await readFile(path.join(home, "index.db")), before);
});

for (const mode of ["success", "identity", "ref", "row", "already"] as const)
  test(`lock restore direct handles an existing pending destination with ${mode}`, async (t) => {
    const home = await tmp("mg-home-");
    useHome(t, home);
    t.after(async () => rm(home, { recursive: true, force: true }));
    const fixture = await directRestoreFixture(home, false);
    const { marker, scan } = await directPending(home, fixture);
    const old = {
      ...fixture.record,
      snapshot: "already" === mode ? fixture.record.snapshot : `${fixture.record.commit}-${"e".repeat(16)}`,
      ...("ref" === mode ? { ref: "refs/heads/other" } : {}),
      ...("already" === mode ? { scan } : {}),
    };
    if ("success" === mode) await cp(fixture.dir, path.join(home, "snapshots", old.id, old.snapshot), { recursive: true });
    const { local, entries: localEntries } = await unrelatedLocalFixture(home, fixture);
    assert.ok(local.id < fixture.record.id);
    await seedIndex([...localEntries, ...fixture.entries], [local, old]);
    if ("row" === mode) {
      const db = new DatabaseSync(path.join(home, "index.db"));
      try {
        db.prepare("UPDATE skills SET manifest = ? WHERE id = ?").run("changed", fixture.entries[0]!.id);
      } finally {
        db.close();
      }
    }
    const originalRecord = catalogRecords(home).find((record) => record.id === fixture.record.id)!;
    const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
    const rows = indexedEntries(db, fixture.record.id).map((row) => ({ ...row }));
    const localRows = indexedEntries(db, local.id).map((row) => ({ ...row }));
    if ("success" === mode) {
      await verifyInstalled(old, fixture.lock.sources[0]!, db);
      await verifyInstalled({ ...fixture.record, scan }, fixture.lock.sources[0]!, db);
    }
    db.close();
    const original = createHash("sha256")
      .update(JSON.stringify([originalRecord, rows]))
      .digest("hex");
    const next = { ...fixture.record, scan };
    const contents = JSON.stringify({
      source: fixture.lock.sources[0],
      record: next,
      original: "identity" === mode ? "f".repeat(64) : original,
    });
    await writeFile(marker, contents);
    const before = await readFile(path.join(home, "index.db"));
    const output: string[] = [];
    const restore = () => restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
    if ("identity" === mode || "ref" === mode || "row" === mode) {
      const real = fsp.readdir;
      let destinationReads = 0;
      if ("identity" === mode) {
        mock.method(fsp, "readdir", ((dir: string, ...args: unknown[]) => {
          if (dir === fixture.dir) destinationReads++;
          return (real as (...a: unknown[]) => Promise<unknown>)(dir, ...args);
        }) as typeof fsp.readdir);
        syncBuiltinESMExports();
      }
      try {
        await assert.rejects(restore(), { message: `installed source differs from the lock: ${fixture.record.id}` });
        if ("identity" === mode) assert.equal(destinationReads, 0);
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
      }
      assert.deepEqual(await readFile(path.join(home, "index.db")), before);
      assert.equal(await readFile(marker, "utf8"), contents);
      assert.deepEqual(output, []);
    } else {
      await restore();
      assert.deepEqual(output, [`${"already" === mode ? "already restored" : "restored"} ${fixture.record.id}`]);
      assert.deepEqual(catalogRecords(home), [local, "already" === mode ? originalRecord : next]);
      const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
      try {
        assert.deepEqual(
          indexedEntries(after, fixture.record.id).map((row) => ({ ...row })),
          rows,
        );
        assert.deepEqual(
          indexedEntries(after, local.id).map((row) => ({ ...row })),
          localRows,
        );
      } finally {
        after.close();
      }
      if ("already" === mode) assert.deepEqual(await readFile(path.join(home, "index.db")), before);
      assert.equal(existsSync(marker), false);
    }
    assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  });

test("lock restore direct recovers a pending snapshot beside an unrelated catalog source", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  const { local, entries: localEntries } = await unrelatedLocalFixture(home, fixture);
  await seedIndex(localEntries, [local]);
  const before = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  const localRows = indexedEntries(before, local.id).map((row) => ({ ...row }));
  before.close();
  const { marker, scan: pendingScan } = await directPending(home, fixture);
  const output: string[] = [];
  await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
  assert.deepEqual(output, [`restored ${fixture.record.id}`]);
  assert.deepEqual(catalogRecords(home), [local, { ...fixture.record, scan: pendingScan }]);
  const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  try {
    assert.deepEqual(
      indexedEntries(after, local.id).map((row) => ({ ...row })),
      localRows,
    );
    assert.deepEqual(
      indexedEntries(after, fixture.record.id).map((row) => ({ ...row })),
      fixture.entries.map(({ id, revision, manifest, dir }) => ({ id, revision, manifest, dir })).sort((a, b) => a.id.localeCompare(b.id)),
    );
  } finally {
    after.close();
  }
  assert.equal(existsSync(fixture.dir), true);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("lock restore preserves approval recorded directly in an older pending journal", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  const { marker, scan } = await directPending(home, fixture);
  const reviewedScan = "a".repeat(64);
  const record = { ...fixture.record, scan: { ...scan, code: 2, verdict: "critical", overridden: true }, reviewedScan };
  await writeFile(marker, JSON.stringify({ source: fixture.lock.sources[0], record }));
  const key = createHash("sha256")
    .update(JSON.stringify([record.id, record.snapshot, record.scan.tree]))
    .digest("hex");
  const receipt = path.join(home, "reports", "restore-approvals", `${key}.txt`);
  await mkdir(path.dirname(receipt), { recursive: true });
  await writeFile(receipt, "invalid\n");

  await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {});

  assert.deepEqual(catalogRecords(home), [record]);
  assert.equal(existsSync(marker), false);
});

test("lock restore direct preserves an installed approval when recovering a pending record", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  const { marker, scan } = await directPending(home, fixture);
  const record = { ...fixture.record, scan, reviewedScan: "a".repeat(64) };
  await seedIndex([], [record]);

  await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {});

  assert.deepEqual(catalogRecords(home), [record]);
  assert.equal(existsSync(marker), false);
});

test("lock restore direct rejects malformed approval receipts and resumes with a valid one", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  const { marker, scan } = await directPending(home, fixture);
  const record = { ...fixture.record, scan: { ...scan, code: 2, verdict: "critical", overridden: true } };
  await writeFile(marker, JSON.stringify({ source: fixture.lock.sources[0], record }));
  const key = createHash("sha256")
    .update(JSON.stringify([record.id, record.snapshot, record.scan.tree]))
    .digest("hex");
  const receipt = path.join(home, "reports", "restore-approvals", `${key}.txt`);
  await mkdir(path.dirname(receipt), { recursive: true });
  await writeFile(receipt, "invalid\n");
  await assert.rejects(
    restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}),
    /pending restore approval is malformed/u,
  );
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  const fingerprint = "a".repeat(64);
  await writeFile(receipt, `${fingerprint}\n`);
  await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {});
  assert.deepEqual(catalogRecords(home), [{ ...record, reviewedScan: fingerprint }]);
  assert.equal(existsSync(marker), false);
});

test("lock restore direct retains an approval receipt when refetching a pending snapshot", async (t) => {
  const home = await tmp("mg-home-");
  const destination = await tmp("mg-home-");
  const repo = await makeRepo();
  const bin = await fakeRipwire();
  useHome(t, home);
  t.after(async () => Promise.all([home, destination, repo.dir, bin].map((dir) => rm(dir, { recursive: true, force: true }))));
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const testPath = `${bin}:${process.env["PATH"] ?? ""}`;
  const { id } = await withPath(testPath, () => installSource(repo.url, null, ctx));
  const lock = await exportLock([]);
  const installed = catalogRecords(home).find((record) => record.id === id)!;
  assert.ok(installed.scan?.tree);
  const scan = { ...installed.scan, code: 2, verdict: "critical" as const, overridden: true };
  const record = { ...installed, scan };
  const fingerprint = "a".repeat(64);
  process.env["MARGRAVE_HOME"] = destination;
  const marker = path.join(destination, "restore-pending", `${id}.json`);
  const key = createHash("sha256")
    .update(JSON.stringify([id, record.snapshot, scan.tree]))
    .digest("hex");
  const receipt = path.join(destination, "reports", "restore-approvals", `${key}.txt`);
  await mkdir(path.dirname(marker), { recursive: true });
  await mkdir(path.dirname(receipt), { recursive: true });
  await writeFile(marker, JSON.stringify({ source: lock.sources[0], record }));
  await writeFile(receipt, `${fingerprint}\n`);

  await withPath(testPath, () => restoreLock(lock, ctx, () => {}));

  assert.deepEqual(catalogRecords(destination), [{ ...record, reviewedScan: fingerprint }]);
  assert.equal(existsSync(marker), false);
});

test("lock restore direct recovers a pending record without scan metadata", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  const bin = await fakeRipwire();
  t.after(async () => Promise.all([home, bin].map((dir) => rm(dir, { recursive: true, force: true }))));
  const fixture = await directRestoreFixture(home, false);
  const { marker } = await directPending(home, fixture);
  await writeFile(marker, JSON.stringify({ source: fixture.lock.sources[0], record: fixture.record }));
  await withPath(bin, () => restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}));
  assert.deepEqual(catalogRecords(home), [fixture.record]);
  assert.equal(existsSync(marker), false);
});

test("lock restore direct does not offer a new approval for an unapproved pending scan", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  const bin = await fakeRipwire();
  t.after(async () => Promise.all([home, bin].map((dir) => rm(dir, { recursive: true, force: true }))));
  const fixture = await directRestoreFixture(home, false);
  await writeFile(
    path.join(fixture.dir, "first", "SKILL.md"),
    "---\nname: first\ndescription: A skill\n---\n\nFAKE-CRIT EXFILTRATE:net-exfil\n",
  );
  const scan = await scanSource(fixture.dir, false, fixture.dir);
  const entries = toEntries(fixture.record.id, scan.skills, (dir) => path.relative(fixture.dir, dir));
  const lock = parseLock({
    version: 2,
    sources: [{ ...fixture.lock.sources[0], skills: entries.map(({ id, revision }) => ({ id, revision })) }],
  });
  const { marker } = await directPending(home, fixture);
  await writeFile(marker, JSON.stringify({ source: lock.sources[0], record: fixture.record }));

  await assert.rejects(
    withPath(`${bin}:${process.env["PATH"] ?? ""}`, () => restoreLock(lock, { log: () => {}, allowUnsafe: false }, () => {})),
    (error: Error) => {
      assert.match(error.message, /ripwire found CRITICAL findings/u);
      assert.doesNotMatch(error.message, /reviewed scan fingerprint:/u);
      return true;
    },
  );
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(path.join(home, "index.db")), false);
});

test("lock restore direct limits scan approval to new sources and critical pending scans", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  const bin = await fakeRipwire();
  t.after(async () => Promise.all([home, bin].map((dir) => rm(dir, { recursive: true, force: true }))));
  const fixture = await directRestoreFixture(home, false);
  const { marker, scan } = await directPending(home, fixture);
  const fingerprint = "a".repeat(64);
  for (const pendingScan of [
    undefined,
    scan,
    { ...scan, code: 2, verdict: "critical", overridden: false },
    { ...scan, code: 1, verdict: "warn", overridden: true },
  ]) {
    const record = { ...fixture.record, ...(pendingScan === undefined ? {} : { scan: pendingScan }) };
    await writeFile(marker, JSON.stringify({ source: fixture.lock.sources[0], record }));
    await assert.rejects(
      restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}, fingerprint),
      /--accept-scan is only for a new source or its matching pending restore/u,
    );
    assert.equal(existsSync(marker), true);
  }
  const critical = { ...scan, code: 2, verdict: "critical", overridden: true };
  await writeFile(marker, JSON.stringify({ source: fixture.lock.sources[0], record: { ...fixture.record, scan: critical } }));
  await assert.rejects(
    withPath(bin, () => restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}, fingerprint)),
    /reviewed scan fingerprint does not match/u,
  );
  await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {});
  await assert.rejects(
    restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}, fingerprint),
    /--accept-scan is only for a new source or its matching pending restore/u,
  );
});

test("lock restore direct permits an approval attempt for a new source", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  await assert.rejects(
    restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}, "a".repeat(64)),
    /locked commit is unavailable/u,
  );
});

test("lock restore direct compares the recorded tree before its own scan", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await directRestoreFixture(home, false);
  const { marker, contents } = await directPending(home, fixture);
  const real = fsp.readdir;
  let count = 0;
  mock.method(fsp, "readdir", (async (p: string, ...args: unknown[]) => {
    const entries = await (real as (...a: unknown[]) => Promise<{ name: string }[]>)(p, ...args);
    // The first listing is the hash compared with the recorded tree, so a difference is refused before the scan runs.
    if (p === fixture.dir && true === (args[0] as { withFileTypes?: boolean } | undefined)?.withFileTypes && 1 === ++count)
      return entries.filter((entry) => "second" !== entry.name);
    return entries;
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}),
    {
      message: `installed source differs from the lock: ${fixture.record.id}`,
    },
  );
  assert.equal(count, 1);
  assert.equal(await readFile(marker, "utf8"), contents);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("lock restore direct compares the recorded tree before its scan when it restages a drifted source", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const home = process.env["MARGRAVE_HOME"];
  const record = catalogRecords(home)[0]!;
  // The installed copy drifted and no marker exists, so the restore stages the locked commit again.
  const skill = path.join(home, "snapshots", id, record.snapshot!, "skills", "react-perf", "SKILL.md");
  await writeFile(skill, Buffer.concat([await readFile(skill), Buffer.from("changed\n")]));
  const real = fsp.readdir;
  let listings = 0;
  mock.method(fsp, "readdir", (async (p: string, ...args: unknown[]) => {
    const entries = await (real as (...a: unknown[]) => Promise<{ name: string }[]>)(p, ...args);
    // The staged clone is the one directory named after the source that sits under a restore- stage.
    const staged = p.endsWith(`${path.sep}${id}`) && p.includes(`${path.sep}staging${path.sep}restore-`);
    if (staged && true === (args[0] as { withFileTypes?: boolean } | undefined)?.withFileTypes && 1 === ++listings)
      return entries.filter((entry) => "skills" !== entry.name);
    return entries;
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    {
      message: `installed source differs from the lock: ${id}`,
    },
  );
  assert.equal(listings, 1);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

const installedWithLock = async (t: TestContext): Promise<{ home: string; id: string; lock: LockFile; snapshot: string }> => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  const previousPath = process.env["PATH"];
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(async () => {
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
    await rm(home, { recursive: true, force: true });
  });
  const repo = await makeRepo();
  const { id } = await installSource(repo.url, null, { log: () => {}, allowUnsafe: false });
  return { home, id, lock: await exportLock([]), snapshot: catalogRecords(home)[0]!.snapshot! };
};

test("lock restore direct replaces an installed snapshot with a skill file it cannot read", async (t) => {
  if (0 === process.getuid?.()) return t.skip("a file mode of 000 does not stop root");
  const installed = await installedWithLock(t);
  const { home, id, lock, snapshot } = installed;
  const file = path.join(home, "snapshots", id, snapshot, "skills", "react-perf", "SKILL.md");
  const rows = indexRows(home);
  await chmod(file, 0o000);
  const report: string[] = [];
  await restoreLock(lock, { log: () => {}, allowUnsafe: false }, (line) => report.push(line));
  assert.deepEqual(report, [`restored ${id}`]);
  assert.notEqual(catalogRecords(home)[0]!.snapshot, snapshot);
  assert.deepEqual(indexRows(home), rows);
});

test("lock restore direct leaves a snapshot alone when only a file outside the skills cannot be read", async (t) => {
  if (0 === process.getuid?.()) return t.skip("a file mode of 000 does not stop root");
  const installed = await installedWithLock(t);
  const { home, id, lock, snapshot } = installed;
  const readme = path.join(home, "snapshots", id, snapshot, "README.md");
  await writeFile(readme, "# skills\n");
  await chmod(readme, 0o000);
  const report: string[] = [];
  await restoreLock(lock, { log: () => {}, allowUnsafe: false }, (line) => report.push(line));
  assert.deepEqual(report, [`already restored ${id}`]);
  assert.equal(catalogRecords(home)[0]!.snapshot, snapshot);
});

test("lock restore direct fails while a pending snapshot cannot be read, until it can", async (t) => {
  if (0 === process.getuid?.()) return t.skip("a file mode of 000 does not stop root");
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  const { marker, contents } = await directPending(home, fixture);
  const file = path.join(fixture.dir, "first", "SKILL.md");
  await chmod(file, 0o000);
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const report: string[] = [];
  await assert.rejects(
    restoreLock(fixture.lock, ctx, (line) => report.push(line)),
    {
      message: `${fixture.record.id}: first/SKILL.md cannot be read (EACCES). Make it readable.`,
    },
  );
  assert.equal(report.length, 0);
  assert.equal(await readFile(marker, "utf8"), contents);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  // The way out the manual states: make the file readable and run the command again.
  await chmod(file, 0o644);
  await restoreLock(fixture.lock, ctx, (line) => report.push(line));
  assert.deepEqual(report, [`restored ${fixture.record.id}`]);
  assert.equal(existsSync(marker), false);
});

for (const mode of ["ref", "snapshot", "matching"] as const)
  test(`lock restore direct handles a competing pending source with ${mode}`, async (t) => {
    const home = await tmp("mg-home-");
    useHome(t, home);
    t.after(async () => {
      mock.restoreAll();
      await rm(home, { recursive: true, force: true });
    });
    const fixture = await directRestoreFixture(home, false);
    const { local, entries: localEntries } = await unrelatedLocalFixture(home, fixture);
    await seedIndex(localEntries, [local]);
    const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
    const localRows = indexedEntries(db, local.id).map((row) => ({ ...row }));
    db.close();
    const pending = await directPending(home, fixture);
    const next = { ...fixture.record, scan: pending.scan };
    const competing = {
      ...next,
      ...("ref" === mode ? { ref: "refs/heads/other" } : {}),
      ...("snapshot" === mode ? { snapshot: `${fixture.record.commit}-${"e".repeat(16)}` } : {}),
    };
    const competingEntry = { ...fixture.entries[0]!, dir: "competing-directory" };
    const hook = changeAtLock(t, 3, () => {
      writeCatalogRecords(home, [local, competing]);
      writeIndexRows(home, (writer) => insertSkills(writer, [competingEntry]));
    });
    const output: string[] = [];
    const restore = () => restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
    if ("matching" === mode) {
      await restore();
      assert.deepEqual(output, [`restored ${fixture.record.id}`]);
      assert.deepEqual(catalogRecords(home), [local, next]);
      assert.equal(existsSync(pending.marker), false);
    } else {
      await assert.rejects(restore(), { message: `installed source differs from the lock: ${fixture.record.id}` });
      assert.deepEqual(output, []);
      assert.deepEqual(catalogRecords(home), [local, competing]);
      assert.equal(await readFile(pending.marker, "utf8"), pending.contents);
    }
    assert.equal(hook.fired(), true);
    const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
    try {
      assert.deepEqual(
        indexedEntries(after, local.id).map((row) => ({ ...row })),
        localRows,
      );
      const expected = "matching" === mode ? fixture.entries : [competingEntry];
      assert.deepEqual(
        indexedEntries(after, fixture.record.id).map((row) => ({ ...row })),
        expected.map(({ id, revision, manifest, dir }) => ({ id, revision, manifest, dir })).sort((a, b) => a.id.localeCompare(b.id)),
      );
    } finally {
      after.close();
    }
    assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  });

test("lock restore direct verifies an installed source after an unrelated source", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => rm(home, { recursive: true, force: true }));
  const fixture = await directRestoreFixture(home, false);
  const { local, entries: localEntries } = await unrelatedLocalFixture(home, fixture);
  assert.ok(local.id < fixture.record.id);
  await seedIndex([...localEntries, ...fixture.entries], [local, fixture.record]);
  const before = await readFile(path.join(home, "index.db"));
  const beforeRows = indexRows(home);
  const output: string[] = [];
  const prepare = mock.method(DatabaseSync.prototype, "prepare");
  const close = mock.method(DatabaseSync.prototype, "close");
  try {
    await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
    const preflight = prepare.mock.calls.find(({ arguments: [sql] }) => "SELECT id, record FROM sources ORDER BY position" === sql)?.this;
    assert.ok(preflight);
    assert.equal(close.mock.calls.filter((call) => call.this === preflight).length, 1);
  } finally {
    mock.restoreAll();
  }
  assert.deepEqual(output, [`already restored ${fixture.record.id}`]);
  assert.deepEqual(catalogRecords(home), [local, fixture.record]);
  assert.deepEqual(indexRows(home), beforeRows);
  assert.deepEqual(await readFile(path.join(home, "index.db")), before);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("lock restore direct records original identity before interrupted restage publication", async (t) => {
  const home = await tmp("mg-home-");
  const repo = await makeRepo();
  const bin = await fakeRipwire();
  const previousPath = process.env["PATH"];
  useHome(t, home);
  process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
  t.after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
    await rm(home, { recursive: true, force: true });
    await rm(repo.dir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  });
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const originalRecord = catalogRecords(home).find((record) => record.id === id)!;
  const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  const rows = indexedEntries(db, id).map((row) => ({ ...row }));
  db.close();
  const identity = createHash("sha256")
    .update(JSON.stringify([originalRecord, rows]))
    .digest("hex");
  const catalog = await readFile(path.join(home, "index.db"));
  await rm(path.join(home, "snapshots", id, originalRecord.snapshot!), { recursive: true });
  const realRename = fsp.rename;
  const realOpen = fsp.open;
  let published: string | undefined;
  const error = new Error("snapshot sync interrupted");
  mock.method(fsp, "rename", (async (from: string, to: string) => {
    await realRename(from, to);
    if (from.startsWith(path.join(home, "staging", "restore-")) && path.dirname(to) === path.join(home, "snapshots", id)) published = to;
  }) as typeof fsp.rename);
  mock.method(fsp, "open", ((file: string, ...args: unknown[]) =>
    file === published ? Promise.reject(error) : (realOpen as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.open);
  syncBuiltinESMExports();
  const output: string[] = [];
  try {
    await assert.rejects(
      restoreLock(lock, ctx, (line) => output.push(line)),
      (err) => err === error,
    );
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(published);
  assert.equal(existsSync(published), true);
  assert.deepEqual(output, []);
  assert.deepEqual(await readFile(path.join(home, "index.db")), catalog);
  assert.deepEqual(catalogRecords(home), [originalRecord]);
  const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  try {
    assert.deepEqual(
      indexedEntries(after, id).map((row) => ({ ...row })),
      rows,
    );
  } finally {
    after.close();
  }
  const marker = JSON.parse(await readFile(path.join(home, "restore-pending", `${id}.json`), "utf8")) as {
    source: unknown;
    record: { snapshot: string };
    original: string;
  };
  assert.deepEqual(marker.source, lock.sources[0]);
  assert.equal(marker.original, identity);
  assert.equal(marker.record.snapshot, path.basename(published));
  await assert.rejects(
    restoreLock(lock, ctx, () => {}, "a".repeat(64)),
    /only for a new source or its matching pending restore/u,
  );
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

for (const mode of ["success", "row", "destination", "stat"] as const)
  test(`lock restore direct restages an original-backed missing destination with ${mode}`, async (t) => {
    const home = await tmp("mg-home-");
    const repo = await makeRepo();
    const bin = await fakeRipwire();
    const previousPath = process.env["PATH"];
    useHome(t, home);
    process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
    t.after(async () => {
      mock.restoreAll();
      syncBuiltinESMExports();
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      await rm(home, { recursive: true, force: true });
      await rm(repo.dir, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    });
    const ctx = { log: (): void => {}, allowUnsafe: false };
    const { id } = await installSource(repo.url, null, ctx);
    const lock = await exportLock([]);
    if ("row" === mode) {
      const db = new DatabaseSync(path.join(home, "index.db"));
      try {
        db.prepare("UPDATE skills SET manifest = ? WHERE id = ?").run("changed", lock.sources[0]!.skills[0]!.id);
      } finally {
        db.close();
      }
    }
    const originalRecord = catalogRecords(home)[0]!;
    const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
    const rows = indexedEntries(db, id).map((row) => ({ ...row }));
    db.close();
    const original = createHash("sha256")
      .update(JSON.stringify([originalRecord, rows]))
      .digest("hex");
    const suffix = originalRecord.snapshot!.endsWith("e".repeat(16)) ? "d".repeat(16) : "e".repeat(16);
    const next = { ...originalRecord, snapshot: `${originalRecord.commit}-${suffix}` };
    const destination = path.join(home, "snapshots", id, next.snapshot);
    const marker = path.join(home, "restore-pending", `${id}.json`);
    await mkdir(path.dirname(marker), { recursive: true });
    const contents = JSON.stringify({ source: lock.sources[0], record: next, original });
    await writeFile(marker, contents);
    const before = await readFile(path.join(home, "index.db"));
    const output: string[] = [];
    const error = Object.assign(new Error("final destination denied"), { code: "EACCES" });
    let reads = 0;
    if ("stat" === mode) {
      const real = fsp.lstat;
      mock.method(fsp, "lstat", ((file: string, ...args: unknown[]) =>
        file === destination && 2 === ++reads
          ? Promise.reject(error)
          : (real as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.lstat);
      syncBuiltinESMExports();
    }
    const hook =
      "destination" === mode
        ? changeAtLock(t, 3, () => {
            mkdirSync(destination, { recursive: true });
            writeFileSync(path.join(destination, "competitor"), "retained");
          })
        : undefined;
    const restore = () => restoreLock(lock, ctx, (line) => output.push(line));
    if ("success" === mode) {
      await restore();
      assert.deepEqual(output, [`restored ${id}`]);
      assert.deepEqual(catalogRecords(home), [next]);
      const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
      try {
        assert.deepEqual(
          indexedEntries(after, id).map((row) => ({ ...row })),
          rows,
        );
      } finally {
        after.close();
      }
      assert.equal(existsSync(marker), false);
    } else {
      await assert.rejects(
        restore(),
        "stat" === mode
          ? (err: unknown) => err === error
          : {
              message: `${"row" === mode ? "installed source differs from the lock" : "pending restore record is malformed"}: ${id}`,
            },
      );
      assert.deepEqual(await readFile(path.join(home, "index.db")), before);
      assert.equal(await readFile(marker, "utf8"), contents);
      assert.deepEqual(output, []);
      if ("destination" === mode) {
        assert.equal(hook!.fired(), true);
        assert.equal(await readFile(path.join(destination, "competitor"), "utf8"), "retained");
      }
      if ("stat" === mode) assert.equal(reads, 2);
    }
    assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  });

for (const mode of ["original-record", "original-row", "verified-row", "marker", "reuse"] as const)
  test(`lock restore direct handles publication ${mode}`, async (t) => {
    const home = await tmp("mg-home-");
    useHome(t, home);
    t.after(async () => {
      mock.restoreAll();
      syncBuiltinESMExports();
      await rm(home, { recursive: true, force: true });
    });
    const fixture = await directRestoreFixture(home, false);
    const originalBacked = "original-record" === mode || "original-row" === mode || "reuse" === mode;
    const old = { ...fixture.record, snapshot: originalBacked ? `${fixture.record.commit}-${"e".repeat(16)}` : fixture.record.snapshot };
    await seedIndex(fixture.entries, [old]);
    const originalRecord = catalogRecords(home)[0]!;
    const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
    const rows = indexedEntries(db, fixture.record.id).map((row) => ({ ...row }));
    db.close();
    const original = createHash("sha256")
      .update(JSON.stringify([originalRecord, rows]))
      .digest("hex");
    const pending = await directPending(home, fixture);
    const next = { ...fixture.record, scan: pending.scan };
    const contents = JSON.stringify({ source: fixture.lock.sources[0], record: next, original });
    if (originalBacked) await writeFile(pending.marker, contents);
    else await rm(pending.marker);
    if ("reuse" === mode) {
      const real = fsp.rename;
      mock.method(fsp, "rename", ((from: string, to: string) =>
        to === pending.marker ? Promise.reject(new Error("marker replacement attempted")) : real(from, to)) as typeof fsp.rename);
      syncBuiltinESMExports();
    }
    const competing = catalogRecords(home);
    competing[0]!.installedAt = "competing writer";
    const hook =
      "reuse" === mode
        ? undefined
        : changeAtLock(t, 3, () => {
            if ("original-record" === mode) writeCatalogRecords(home, competing);
            else if ("marker" === mode) writeFileSync(pending.marker, pending.contents);
            else
              writeIndexRows(home, (writer) => {
                writer.prepare("UPDATE skills SET dir = ? WHERE id = ?").run("competing-directory", fixture.entries[0]!.id);
              });
          });
    const output: string[] = [];
    const restore = () => restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
    if ("reuse" === mode) {
      await restore();
      assert.deepEqual(output, [`restored ${fixture.record.id}`]);
      assert.deepEqual(catalogRecords(home), [next]);
      assert.equal(existsSync(pending.marker), false);
    } else {
      await assert.rejects(restore(), {
        message: `${"marker" === mode ? "restore is pending for a different lock source" : "installed source differs from the lock"}: ${fixture.record.id}`,
      });
      assert.equal(hook!.fired(), true);
      assert.deepEqual(output, []);
      assert.deepEqual(catalogRecords(home), "original-record" === mode ? competing : [originalRecord]);
      if ("marker" === mode) assert.equal(await readFile(pending.marker, "utf8"), pending.contents);
      if (originalBacked) assert.equal(await readFile(pending.marker, "utf8"), contents);
      if ("original-row" === mode || "verified-row" === mode) {
        const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
        try {
          assert.equal(
            indexedEntries(after, fixture.record.id).find((row) => row.id === fixture.entries[0]!.id)?.dir,
            "competing-directory",
          );
        } finally {
          after.close();
        }
      }
    }
    assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  });

test("lock restore direct propagates a failure from the first scan", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await directRestoreFixture(home, false);
  const { marker, contents } = await directPending(home, fixture);
  const real = fsp.readdir;
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const error = new Error("snapshot listing");
  let count = 0;
  mock.method(fsp, "readdir", ((p: string, ...args: unknown[]) => {
    if (p === fixture.dir && true === (args[0] as { withFileTypes?: boolean } | undefined)?.withFileTypes && 2 === ++count)
      return Promise.reject(error);
    return (real as (...a: unknown[]) => unknown)(p, ...args);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      restoreLock(fixture.lock, ctx, () => {}),
      { message: `${fixture.record.id}: snapshot listing`, cause: error },
    );
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(count, 2);
  assert.equal(await readFile(marker, "utf8"), contents);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("lock restore direct propagates a failure from the final tree hash", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await directRestoreFixture(home, false);
  const { marker, contents } = await directPending(home, fixture);
  const error = new Error("final tree hash listing");
  const real = fsp.readdir;
  let count = 0;
  mock.method(fsp, "readdir", ((p: string, ...args: unknown[]) => {
    if (p === fixture.dir && true === (args[0] as { withFileTypes?: boolean } | undefined)?.withFileTypes && 3 === ++count)
      return Promise.reject(error);
    return (real as (...a: unknown[]) => unknown)(p, ...args);
  }) as typeof fsp.readdir);
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}),
      (err) => err === error,
    );
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(count, 3);
  assert.equal(await readFile(marker, "utf8"), contents);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("lock restore direct rejects empty, wrong revision, and selected snapshot drift", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => rm(home, { recursive: true, force: true }));
  for (const mode of ["empty", "revision", "selected"] as const) {
    const fixture = await directRestoreFixture(home, "selected" === mode);
    if ("empty" === mode) {
      await rm(path.join(fixture.dir, "first"), { recursive: true });
      await rm(path.join(fixture.dir, "second"), { recursive: true });
      fixture.lock = parseLock({ version: 2, sources: [{ ...fixture.lock.sources[0]!, skills: [] }] });
    } else if ("revision" === mode) {
      const source = fixture.lock.sources[0]!;
      fixture.lock = parseLock({
        version: 2,
        sources: [
          {
            ...source,
            skills: source.skills.map((skill, index) => (0 === index ? { ...skill, revision: `sha256:${"c".repeat(64)}` } : skill)),
          },
        ],
      });
    }
    const { marker, contents } = await directPending(home, fixture);
    if ("selected" === mode) await rm(path.join(fixture.dir, "first", "SKILL.md"));
    await assert.rejects(
      restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, () => {}),
      {
        message: `${"selected" === mode ? "installed source differs" : "staged skills differ"} from the lock: ${fixture.record.id}`,
      },
    );
    assert.equal(await readFile(marker, "utf8"), contents);
    assert.equal(existsSync(path.join(home, "index.db")), false);
    assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
    await rm(path.join(home, "snapshots"), { recursive: true, force: true });
    await rm(marker);
  }
});

for (const prior of ["null-tree", "failed"] as const)
  test(`lock restore direct refreshes ${prior} prior scan`, async (t) => {
    const previousHome = process.env["MARGRAVE_HOME"];
    const previousPath = process.env["PATH"];
    const previousExit = process.env["FAKE_RIPWIRE_EXIT"];
    const bin = await fakeRipwire();
    process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
    const home = await tmp("mg-home-");
    process.env["MARGRAVE_HOME"] = home;
    t.after(async () => {
      if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
      else process.env["MARGRAVE_HOME"] = previousHome;
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      if (previousExit === undefined) delete process.env["FAKE_RIPWIRE_EXIT"];
      else process.env["FAKE_RIPWIRE_EXIT"] = previousExit;
      await rm(bin, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });
    const fixture = await directRestoreFixture(home, false);
    const { marker, scan } = await directPending(home, fixture);
    const priorScan = { ...scan, tree: "null-tree" === prior ? null : scan.tree, verdict: "failed" === prior ? "failed" : "clean" };
    const record = { ...fixture.record, scan: priorScan };
    const contents = JSON.stringify({ source: fixture.lock.sources[0], record });
    await writeFile(marker, contents);
    const output: string[] = [];
    process.env["FAKE_RIPWIRE_EXIT"] = "3";
    await assert.rejects(
      restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line)),
      /refused: ripwire could not read the files \(exit 3\)/u,
    );
    assert.equal(await readFile(marker, "utf8"), contents);
    assert.equal(existsSync(path.join(home, "index.db")), false);
    assert.equal(output.length, 0);
    delete process.env["FAKE_RIPWIRE_EXIT"];
    await restoreLock(fixture.lock, { log: () => {}, allowUnsafe: false }, (line) => output.push(line));
    assert.deepEqual(output, [`restored ${fixture.record.id}`]);
    assert.deepEqual(catalogRecords(home), [record]);
    assert.deepEqual(
      indexRows(home).map((row) => row.id),
      fixture.entries.map((entry) => entry.id),
    );
    assert.equal(existsSync(marker), false);
    assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  });

test("lock restore direct restages installed rows after git metadata disappears", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  const previousPath = process.env["PATH"];
  const scanner = await fakeRipwire();
  const bin = path.join(home, "git-wrapper");
  await mkdir(bin);
  process.env["PATH"] = `${scanner}:${previousPath ?? ""}`;
  const repo = await makeRepo();
  t.after(async () => {
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
    await rm(home, { recursive: true, force: true });
    await rm(scanner, { recursive: true, force: true });
    await rm(repo.dir, { recursive: true, force: true });
  });
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const original = catalogRecords(home)[0]!;
  const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  const rows = indexedEntries(db, id).map((row) => ({ ...row }));
  db.close();
  await rm(path.join(home, "snapshots", id, original.snapshot!), { recursive: true });
  await writeFile(
    path.join(bin, "git"),
    '#!/bin/sh\nPATH=${PATH#*:}; export PATH\nif [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "HEAD" ]; then\n  case "$2" in "$MARGRAVE_HOME"/staging/restore-*/*) result=$(git "$@") || exit $?; /bin/rm -rf "$2/.git"; : > "$MARGRAVE_HOME/git-cleanup-observed"; printf "%s\\n" "$result"; exit 0 ;; esac\nfi\nexec git "$@"\n',
  );
  await chmod(path.join(bin, "git"), 0o755);
  process.env["PATH"] = `${bin}:${scanner}:${previousPath ?? ""}`;
  const output: string[] = [];
  await restoreLock(lock, ctx, (line) => output.push(line));
  assert.equal(existsSync(path.join(home, "git-cleanup-observed")), true);
  assert.deepEqual(output, [`restored ${id}`]);
  const restored = catalogRecords(home)[0]!;
  assert.notEqual(restored.snapshot, original.snapshot);
  assert.equal(existsSync(path.join(home, "snapshots", id, restored.snapshot!)), true);
  const after = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  try {
    assert.deepEqual(
      indexedEntries(after, id).map((row) => ({ ...row })),
      rows,
    );
  } finally {
    after.close();
  }
  assert.equal(existsSync(path.join(home, "restore-pending", `${id}.json`)), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("lock restore direct accepts an installed selection and rejects changed identity or revision", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  t.after(async () => rm(home, { recursive: true, force: true }));
  const { record, dir, entries, lock } = await directRestoreFixture(home, true);
  await seedIndex(entries, [record]);
  assert.deepEqual(lock.sources[0]!.selection, ["first", "second"]);
  assert.deepEqual(
    lock.sources[0]!.skills,
    entries.map(({ id, revision }) => ({ id, revision })),
  );
  assert.deepEqual(
    indexRows(home).map((row) => row.id),
    [`${record.id}/first`, `${record.id}/second`],
  );
  const catalog = path.join(home, "index.db");
  const before = await readFile(catalog);
  const snapshot = await readFile(path.join(dir, "first", "SKILL.md"));
  const tree = await scanInventory(dir);
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const output: string[] = [];
  await restoreLock(lock, ctx, (line) => output.push(line));
  assert.deepEqual(output, [`already restored ${record.id}`]);
  assert.deepEqual(await readFile(catalog), before);
  assert.deepEqual(catalogRecords(home), [record]);
  assert.deepEqual(await readFile(path.join(dir, "first", "SKILL.md")), snapshot);
  assert.equal(await scanInventory(dir), tree);
  assert.equal(existsSync(path.join(home, "restore-pending", `${record.id}.json`)), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);

  const other = parseLock({ version: 2, sources: [{ ...lock.sources[0]!, ref: "refs/heads/other" }] });
  await assert.rejects(
    restoreLock(other, ctx, (line) => output.push(line)),
    {
      message: `installed source differs from the lock: ${record.id}`,
    },
  );
  assert.deepEqual(await readFile(catalog), before);
  assert.deepEqual(output, [`already restored ${record.id}`]);
  assert.equal(existsSync(path.join(home, "restore-pending", `${record.id}.json`)), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);

  const db = new DatabaseSync(catalog);
  try {
    db.prepare("UPDATE skills SET hash = ? WHERE id = ?").run(`sha256:${"c".repeat(64)}`, entries[0]!.id);
  } finally {
    db.close();
  }
  const changed = await readFile(catalog);
  await assert.rejects(
    restoreLock(lock, ctx, (line) => output.push(line)),
    {
      message: `installed source differs from the lock: ${record.id}`,
    },
  );
  assert.deepEqual(await readFile(catalog), changed);
  assert.deepEqual(catalogRecords(home), [record]);
  assert.deepEqual(output, [`already restored ${record.id}`]);
  assert.equal(existsSync(path.join(home, "restore-pending", `${record.id}.json`)), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
  assert.deepEqual(await readFile(path.join(dir, "first", "SKILL.md")), snapshot);
  assert.equal(await scanInventory(dir), tree);
});

test("lock restore direct recovers a pending whole-source snapshot after drift is repaired", async (t) => {
  const home = await tmp("mg-home-");
  useHome(t, home);
  const previousPath = process.env["PATH"];
  const bin = path.join(home, "empty-bin");
  await mkdir(bin);
  process.env["PATH"] = bin;
  t.after(async () => {
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
    await rm(home, { recursive: true, force: true });
  });
  const { record, dir, entries, lock } = await directRestoreFixture(home, false);
  const hidden = path.join(dir, "node_modules", "hidden");
  await mkdir(hidden, { recursive: true });
  await writeFile(path.join(hidden, "SKILL.md"), "---\nname: hidden\ndescription: Hidden skill\n---\n\nContent\n");
  await symlink(hidden, path.join(dir, "linked-hidden"));
  const scan = {
    code: 0,
    files: [],
    keys: [],
    overridden: false,
    tree: await scanInventory(dir),
    verdict: "clean" as const,
    version: null,
  };
  const scannedRecord = { ...record, scan };
  const marker = path.join(home, "restore-pending", `${record.id}.json`);
  await mkdir(path.dirname(marker), { recursive: true });
  const contents = JSON.stringify({ source: lock.sources[0], record: scannedRecord });
  await writeFile(marker, contents);
  const skill = path.join(dir, "first", "SKILL.md");
  const original = await readFile(skill);
  await writeFile(skill, Buffer.concat([original, Buffer.from("changed\n")]));
  const warnings: string[] = [];
  const ctx = {
    log: (line: string): void => {
      warnings.push(line);
    },
    allowUnsafe: false,
  };
  const output: string[] = [];
  await assert.rejects(
    restoreLock(lock, ctx, (line) => output.push(line)),
    {
      message: `installed source differs from the lock: ${record.id}`,
    },
  );
  assert.equal(output.length, 0);
  assert.equal(await readFile(marker, "utf8"), contents);
  assert.equal(existsSync(path.join(home, "index.db")), false);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);

  await writeFile(skill, original);
  await restoreLock(lock, ctx, (line) => output.push(line));
  assert.deepEqual(output, [`restored ${record.id}`]);
  // The refused attempt is turned away by the hash before its scan, so it logs no warning.
  assert.deepEqual(warnings, [`warning: skipped symlink ${path.join(dir, "linked-hidden")} (git sources follow no symlinks)`]);
  assert.deepEqual(
    indexRows(home).map((row) => row.name),
    ["first", "second"],
  );
  assert.deepEqual(catalogRecords(home), [scannedRecord]);
  const db = new DatabaseSync(path.join(home, "index.db"), { readOnly: true });
  try {
    assert.deepEqual(
      indexedEntries(db, record.id).map((row) => ({ ...row })),
      entries
        .map(({ id, revision, manifest, dir: entryDir }) => ({ id, revision, manifest, dir: entryDir }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  } finally {
    db.close();
  }
  assert.equal(existsSync(marker), false);
  assert.deepEqual(await readFile(skill), original);
  assert.equal(await scanInventory(dir), scan.tree);
  assert.deepEqual(await fsp.readdir(path.join(home, "staging")), []);
});

test("version 2 restores selected skills and version 1 restores the whole source", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  await installSource(repo.url, null, ctx, ["react-perf"]);
  const selected = await exportLock([]);
  assert.equal(selected.version, 2);
  assert.deepEqual(selected.sources[0]?.selection, ["react-perf"]);
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  await restoreLock(selected, ctx, () => {});
  assert.deepEqual((await exportLock([])).sources[0]?.selection, ["react-perf"]);
  assert.equal(indexRows(process.env["MARGRAVE_HOME"]).length, 1);
  await rename(repo.dir, `${repo.dir}-offline`);
  try {
    await restoreLock(selected, ctx, () => {});
  } finally {
    await rename(`${repo.dir}-offline`, repo.dir);
  }

  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  await installSource(repo.url, null, ctx);
  const whole = await exportLock([]);
  const legacy = parseLock({ version: 1, sources: whole.sources.map(({ selection: _selection, ...source }) => source) });
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  await restoreLock(legacy, ctx, () => {});
  assert.equal(indexRows(process.env["MARGRAVE_HOME"]).length, 3);
  assert.equal((await exportLock([])).sources[0]?.selection, null);
});

test("lock restore direct retains a malformed pending marker without publishing", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const record = catalogRecords(process.env["MARGRAVE_HOME"])[0];
  const destination = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = destination;
  const pending = path.join(destination, "restore-pending", `${id}.json`);
  await mkdir(path.dirname(pending), { recursive: true });
  for (const contents of [
    "{",
    "{}\n",
    JSON.stringify({ source: lock.sources[0], record, original: "bad" }),
    JSON.stringify({ source: lock.sources[0], record: null }),
  ]) {
    await writeFile(pending, contents);
    await assert.rejects(
      restoreLock(lock, ctx, () => {}),
      /pending restore record is malformed/u,
    );
    assert.equal(await readFile(pending, "utf8"), contents);
  }
  const actual = fsp.readFile;
  mock.method(fsp, "readFile", ((file: string, ...args: unknown[]) =>
    file === pending
      ? Promise.reject(Object.assign(new Error("pending read denied"), { code: "EACCES" }))
      : (actual as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.readFile);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /pending read denied/u,
  );
  mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(await readFile(pending, "utf8"), JSON.stringify({ source: lock.sources[0], record: null }));
  await assert.rejects(readFile(path.join(destination, "sources.json")), { code: "ENOENT" });
});

test("restore syncs an interrupted snapshot before retry publication", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const record = catalogRecords(process.env["MARGRAVE_HOME"])[0];
  assert.ok(record?.snapshot);
  const relativeFile = path.join("skills", "react-perf", "SKILL.md");
  const bytes = await readFile(path.join(process.env["MARGRAVE_HOME"], "snapshots", id, record.snapshot, relativeFile));
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  const marker = path.join(home, "restore-pending", `${id}.json`);
  const realOpen = fsp.open;
  let interrupted = false;
  let retrySynced = false;
  let syncedFile = "";
  mock.method(fsp, "open", (async (file: string, ...args: unknown[]) => {
    const handle = await (realOpen as (...a: unknown[]) => ReturnType<typeof fsp.open>)(file, ...args);
    if ("string" === typeof file && file.startsWith(path.join(home, "snapshots") + path.sep) && file.endsWith(relativeFile)) {
      const sync = handle.sync.bind(handle);
      mock.method(handle, "sync", async () => {
        if (!interrupted) {
          interrupted = true;
          syncedFile = file;
          throw new Error("snapshot sync interrupted");
        }
        assert.equal(file, syncedFile);
        assert.deepEqual((await exportLock([])).sources, []);
        await sync();
        retrySynced = true;
      });
    }
    return handle;
  }) as typeof fsp.open);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /snapshot sync interrupted/u,
  );
  assert.ok(interrupted);
  assert.ok(existsSync(marker));
  assert.deepEqual(await readFile(syncedFile), bytes);
  assert.deepEqual((await exportLock([])).sources, []);
  await restoreLock(lock, ctx, () => {});
  assert.ok(retrySynced, "retry must sync the pending snapshot before publication");
  assert.deepEqual(await readFile(syncedFile), bytes);
  assert.deepEqual((await exportLock([])).sources, lock.sources);
  assert.equal(existsSync(marker), false);
});

test("restore resumes a pending snapshot and rejects missing or non-directory destinations", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const records = catalogRecords(process.env["MARGRAVE_HOME"]);
  const record = records[0];
  assert.ok(record);
  const originalSnapshot = path.join(process.env["MARGRAVE_HOME"], "snapshots", id, record.snapshot!);
  const markerContents = JSON.stringify({ source: lock.sources[0], record });
  const invalid = path.join(originalSnapshot, "skills", "invalid");
  await mkdir(invalid);
  await writeFile(path.join(invalid, "SKILL.md"), "no frontmatter\n");
  const wrongLock = structuredClone(lock);
  assert.ok(wrongLock.sources[0]);
  wrongLock.sources[0].ref = "refs/heads/other";
  await assert.rejects(
    restoreLock(wrongLock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  const alias = path.join(process.env["MARGRAVE_HOME"], "sources", id);
  const realLstat = fsp.lstat;
  mock.method(fsp, "lstat", ((file: string, ...args: unknown[]) =>
    file === alias
      ? Promise.reject(Object.assign(new Error("alias stat denied"), { code: "EACCES" }))
      : (realLstat as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.lstat);
  syncBuiltinESMExports();
  const warnings: string[] = [];
  mock.method(console, "error", (message: unknown) => {
    warnings.push(String(message));
  });
  await restoreLock(lock, ctx, () => {});
  assert.ok(warnings.some((message) => message.includes("alias stat denied")));
  mock.restoreAll();
  syncBuiltinESMExports();
  await rm(invalid, { recursive: true });
  const existingMarker = path.join(process.env["MARGRAVE_HOME"], "restore-pending", `${id}.json`);
  await mkdir(path.dirname(existingMarker), { recursive: true });
  const mismatchedRecord = { ...record, snapshot: `${record.snapshot!.slice(0, -16)}0000000000000000` };
  await writeFile(existingMarker, JSON.stringify({ source: lock.sources[0], record: mismatchedRecord }));
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  await writeFile(existingMarker, markerContents);
  const report: string[] = [];
  await restoreLock(lock, ctx, (line) => report.push(line));
  assert.deepEqual(report, [`already restored ${id}`]);
  await assert.rejects(readFile(existingMarker), { code: "ENOENT" });
  const legacy = parseLock({ version: 1, sources: lock.sources.map(({ selection: _selection, ...source }) => source) });
  await writeFile(existingMarker, JSON.stringify({ source: legacy.sources[0], record }));
  await restoreLock(legacy, ctx, () => {});
  await assert.rejects(readFile(existingMarker), { code: "ENOENT" });
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  const marker = path.join(home, "restore-pending", `${id}.json`);
  const destination = path.join(home, "snapshots", id, record.snapshot!);
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, markerContents);
  await restoreLock(lock, ctx, () => {});
  const restored = catalogRecords(home);
  assert.equal(restored[0]?.snapshot, record.snapshot);
  await rm(destination, { recursive: true });
  await writeFile(marker, markerContents);
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(await readFile(marker, "utf8"), markerContents);

  const other = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = other;
  const otherMarker = path.join(other, "restore-pending", `${id}.json`);
  const otherDestination = path.join(other, "snapshots", id, record.snapshot!);
  await mkdir(path.dirname(otherMarker), { recursive: true });
  await mkdir(path.dirname(otherDestination), { recursive: true });
  await writeFile(otherMarker, markerContents);
  await writeFile(otherDestination, "not a directory");
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /pending restore record is malformed/u,
  );
  assert.equal(await readFile(otherMarker, "utf8"), markerContents);
  assert.equal(await readFile(otherDestination, "utf8"), "not a directory");
  const actual = fsp.lstat;
  mock.method(fsp, "lstat", ((file: string, ...args: unknown[]) =>
    file === otherDestination
      ? Promise.reject(Object.assign(new Error("snapshot stat denied"), { code: "EACCES" }))
      : (actual as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.lstat);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /snapshot stat denied/u,
  );
  mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(await readFile(otherMarker, "utf8"), markerContents);
  assert.equal(await readFile(otherDestination, "utf8"), "not a directory");
  await rm(otherDestination);
  await mkdir(otherDestination);
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(await readFile(otherMarker, "utf8"), markerContents);
  await rm(otherDestination, { recursive: true });
  await cp(originalSnapshot, otherDestination, { recursive: true });
  await restoreLock(lock, ctx, () => {});
  assert.equal(catalogRecords(other)[0]?.snapshot, record.snapshot);

  const racing = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = racing;
  const racingMarker = path.join(racing, "restore-pending", `${id}.json`);
  const racingDestination = path.join(racing, "snapshots", id, record.snapshot!);
  await mkdir(path.dirname(racingMarker), { recursive: true });
  await writeFile(racingMarker, markerContents);
  const hook = changeAtLock(t, 3, () => {
    mkdirSync(racingDestination, { recursive: true });
    writeFileSync(path.join(racingDestination, "other-writer"), "retained");
  });
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /pending restore record is malformed/u,
  );
  assert.equal(hook.fired(), true);
  assert.equal(await readFile(racingMarker, "utf8"), markerContents);
  assert.equal(await readFile(path.join(racingDestination, "other-writer"), "utf8"), "retained");
  mock.restoreAll();
  await rm(racingDestination, { recursive: true });
  const originalLstat = fsp.lstat;
  let destinationReads = 0;
  mock.method(fsp, "lstat", ((file: string, ...args: unknown[]) =>
    file === racingDestination && 2 === ++destinationReads
      ? Promise.reject(Object.assign(new Error("publication stat denied"), { code: "EACCES" }))
      : (originalLstat as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.lstat);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /publication stat denied/u,
  );
  mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(await readFile(racingMarker, "utf8"), markerContents);

  const competingHome = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = competingHome;
  await installSource(repo.url, null, ctx);
  const competingRecords = catalogRecords(competingHome);
  competingRecords[0]!.installedAt = "competing writer";
  const competingHook = changeAtLock(t, 3, () => writeCatalogRecords(competingHome, competingRecords));
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(competingHook.fired(), true);
  assert.deepEqual(catalogRecords(competingHome), competingRecords);
});

test("restore keeps a competing source record changed before publication", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const records = catalogRecords(home);
  assert.ok(records[0]);
  records[0].installedAt = "competing writer";
  const competing = JSON.stringify(records);
  const hook = changeAtLock(t, 3, () => writeCatalogRecords(home, records));
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(hook.fired(), true);
  assert.equal(JSON.stringify(catalogRecords(home)), competing);
});

test("recovery refuses a competing source update before publication", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  await writeFile(path.join(home, "sources", id, "skills", "react-perf", "SKILL.md"), "drift\n");
  const competing = catalogRecords(home);
  competing[0]!.installedAt = "competing writer";
  const hook = changeAtLock(t, 3, () => writeCatalogRecords(home, competing));
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(hook.fired(), true);
  assert.deepEqual(catalogRecords(home), competing);
});

test("lock restore refuses staged edits before, during, and after the scan", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  for (const [listing, message] of [
    [1, /staged skills differ from the lock/u],
    [2, /staged skills changed during scan/u],
    [3, /staged skills changed during scan/u],
    [5, /installed source differs from the lock/u],
  ] as const) {
    process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
    let scans = 0;
    let fired = false;
    const real = fsp.readdir;
    mock.method(fsp, "readdir", (async (dir: string, ...args: unknown[]) => {
      if (dir.includes(`${path.sep}staging${path.sep}`) && dir.endsWith(`${path.sep}${id}`)) {
        scans++;
        // The staged root is hashed, listed by the scan, listed by margrave's own checks, then hashed after both and once more at the end.
        if (!fired && scans === listing) {
          fired = true;
          await writeFile(path.join(dir, "skills", "react-perf", "SKILL.md"), "changed\n");
        }
      }
      return (real as (...a: unknown[]) => Promise<unknown>)(dir, ...args);
    }) as typeof fsp.readdir);
    syncBuiltinESMExports();
    await assert.rejects(
      restoreLock(lock, ctx, () => {}),
      message,
    );
    assert.equal(fired, true);
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("restore refuses a source installed after preflight", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  const from = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = from;
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const competing = catalogRecords(from);
  const destination = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = destination;
  await seedIndex([]);
  const hook = changeAtLock(t, 3, () => writeCatalogRecords(destination, competing));
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(hook.fired(), true);
  assert.deepEqual(catalogRecords(destination), competing);
  mock.restoreAll();

  const sameDestination = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = sameDestination;
  await seedIndex([]);
  const nonce = Buffer.from("1234567890abcdef", "hex");
  const sameCompeting = competing.map((record) => ({ ...record, snapshot: `${lock.sources[0]!.commit}-${nonce.toString("hex")}` }));
  const sameHook = changeAtLock(t, 3, () => writeCatalogRecords(sameDestination, sameCompeting));
  const realRandomBytes = crypto.randomBytes;
  let nonceUsed = false;
  mock.method(crypto, "randomBytes", ((...args: unknown[]) => {
    if (1 === args.length && 8 === args[0]) {
      nonceUsed = true;
      return nonce;
    }
    return (realRandomBytes as (...values: unknown[]) => unknown)(...args);
  }) as typeof crypto.randomBytes);
  syncBuiltinESMExports();
  const output: string[] = [];
  try {
    await assert.rejects(
      restoreLock(lock, ctx, (line) => output.push(line)),
      {
        message: `installed source differs from the lock: ${lock.sources[0]!.id}`,
      },
    );
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(sameHook.fired(), true);
  assert.equal(nonceUsed, true);
  assert.deepEqual(catalogRecords(sameDestination), sameCompeting);
  assert.deepEqual(output, []);
  assert.equal(existsSync(path.join(sameDestination, "restore-pending", `${lock.sources[0]!.id}.json`)), false);
  assert.equal(existsSync(path.join(sameDestination, "snapshots", lock.sources[0]!.id, sameCompeting[0]!.snapshot)), false);
});

test("restore retains competing index changes before publication", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const id = lock.sources[0]?.skills[0]?.id;
  assert.ok(id);
  const hash = `sha256:${"c".repeat(64)}`;
  const hook = changeAtLock(t, 1, () =>
    writeIndexRows(home, (db) => {
      db.prepare("UPDATE skills SET hash = ? WHERE id = ?").run(hash, id);
    }),
  );
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.equal(hook.fired(), true);
  const after = await exportLock([]);
  assert.equal(after.sources[0]?.skills.find((skill) => skill.id === id)?.revision, hash);
  mock.restoreAll();
  const revision = lock.sources[0]?.skills.find((skill) => skill.id === id)?.revision;
  assert.ok(revision);
  writeIndexRows(home, (db) => {
    db.prepare("UPDATE skills SET hash = ?, dir = ? WHERE id = ?").run(revision, "/different/indexed/directory", id);
  });
  const before = indexRows(home);
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /installed source differs from the lock/u,
  );
  assert.deepEqual(indexRows(home), before);
});

test("restore recreates the pending marker when cleanup commit fails", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  const marker = path.join(home, "restore-pending", `${id}.json`);
  let published = false;
  mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if ("ROLLBACK" === sql || "COMMIT" === sql) {
      if (published && !existsSync(marker)) throw new Error("cleanup commit failed");
      if (existsSync(marker)) published = true;
    }
    return realExec.call(this, sql);
  });
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /restore partially completed: cleanup commit failed/u,
  );
  assert.equal(published, true);
  assert.equal((JSON.parse(await readFile(marker, "utf8")) as { source: { id: string } }).source.id, id);
  assert.equal(catalogRecords(home)[0]?.id, id);
  mock.restoreAll();
  const realRm = fsp.rm;
  mock.method(fsp, "rm", ((file: string, ...args: unknown[]) =>
    file === marker
      ? Promise.reject("cleanup denied")
      : (realRm as (...a: unknown[]) => Promise<unknown>)(file, ...args)) as typeof fsp.rm);
  syncBuiltinESMExports();
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /restore partially completed: cleanup denied/u,
  );
  mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal((JSON.parse(await readFile(marker, "utf8")) as { source: { id: string } }).source.id, id);
});

test("restore keeps a competing marker written before cleanup", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  const { id } = await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  const marker = path.join(home, "restore-pending", `${id}.json`);
  let competing = "";
  await assert.rejects(
    restoreLock(lock, ctx, () => {
      const value = JSON.parse(readFileSync(marker, "utf8")) as { record: { installedAt: string } };
      value.record.installedAt = "competing writer";
      competing = JSON.stringify(value);
      writeFileSync(marker, competing);
    }),
    /restore partially completed: restore is pending for a different lock source/u,
  );
  assert.notEqual(competing, "");
  assert.equal(await readFile(marker, "utf8"), competing);
  assert.equal(catalogRecords(home)[0]?.id, id);
  const other = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = other;
  const otherMarker = path.join(other, "restore-pending", `${id}.json`);
  await assert.rejects(
    restoreLock(lock, ctx, () => {
      const value = JSON.parse(readFileSync(otherMarker, "utf8")) as { source: { ref: string }; record: { ref: string } };
      value.source.ref = "refs/heads/other";
      value.record.ref = value.source.ref;
      competing = JSON.stringify(value);
      writeFileSync(otherMarker, competing);
    }),
    /restore partially completed: restore is pending for a different lock source/u,
  );
  assert.equal(await readFile(otherMarker, "utf8"), competing);
});

test("restore rejects a staged commit that does not match the lock", async (t) => {
  const previousHome = process.env["MARGRAVE_HOME"];
  const previousPath = process.env["PATH"];
  process.env["MARGRAVE_HOME"] = await tmp("mg-home-");
  process.env["PATH"] = `${await fakeRipwire()}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env["MARGRAVE_HOME"];
    else process.env["MARGRAVE_HOME"] = previousHome;
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
  });
  const repo = await makeRepo();
  const ctx = { log: (): void => {}, allowUnsafe: false };
  await installSource(repo.url, null, ctx);
  const lock = await exportLock([]);
  const home = await tmp("mg-home-");
  process.env["MARGRAVE_HOME"] = home;
  const bin = await tmp("mg-git-wrapper-");
  const wrapper = path.join(bin, "git");
  await writeFile(
    wrapper,
    '#!/bin/sh\nif [ "$3" = rev-parse ] && [ "$4" = HEAD ]; then printf "%040d\\n" 0; exit 0; fi\nPATH=${PATH#*:}; export PATH\nexec git "$@"\n',
  );
  await chmod(wrapper, 0o755);
  process.env["PATH"] = `${bin}:${process.env["PATH"]}`;
  await assert.rejects(
    restoreLock(lock, ctx, () => {}),
    /locked commit is unavailable/u,
  );
  await assert.rejects(readFile(path.join(home, "sources.json")), { code: "ENOENT" });
});
