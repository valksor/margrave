import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { access, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { exportLock, restoreLock } from "../src/lock.ts";
import { installSource, updateSources } from "../src/sources.ts";
import {
  catalogRecords,
  changeAtLock,
  disposableHome,
  fakeRipwire,
  git,
  head,
  indexRows,
  makeRepo,
  NO_VENDORED_PRELOAD,
  quiet,
  ROOT,
  writeCatalogRecords,
  writeSkill,
} from "./helpers.ts";

async function fixture(t: TestContext) {
  const home = await disposableHome(t);
  const repo = await makeRepo();
  const bin = await fakeRipwire();
  t.after(async () => {
    await Promise.all([repo.dir, bin].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const env = {
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repo.url}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/example/skills.git",
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await writeSkill(path.join(repo.dir, "left"), "alpha", "Alpha");
  await writeSkill(path.join(repo.dir, "right"), "beta", "Beta");
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "add sources");
  const initial = await head(repo.dir);
  return { home, repo, initial };
}

function compete(home: string, ...args: string[]): void {
  execFileSync(process.execPath, ["--import", NO_VENDORED_PRELOAD, path.join(ROOT, "src/cli.ts"), ...args], {
    cwd: ROOT,
    env: { ...process.env, MARGRAVE_HOME: home },
    encoding: "utf8",
    stdio: "pipe",
    timeout: 30000,
  });
}

test("overlapping first installs cannot set independent revisions", async (t) => {
  const { home, repo, initial } = await fixture(t);
  await git(repo.dir, "tag", "old");
  await git(repo.dir, "commit", "-q", "--allow-empty", "-m", "advance branch");
  const race = changeAtLock(t, 1, () => compete(home, "install", "example/skills/right", "--ref", "old"));
  await assert.rejects(installSource("example/skills/left", null, quiet), /repository changed during install/u);
  assert.equal(race.fired(), true);
  assert.deepEqual(
    catalogRecords(home).map(({ id, ref, commit }) => [id, ref, commit]),
    [["example__skills__right", "refs/tags/old", initial]],
  );
  assert.deepEqual(
    indexRows(home).map(({ id }) => id),
    ["example__skills__right/beta"],
  );
  const left = await installSource("example/skills/left", "old", quiet);
  assert.equal(left.id, "example__skills__left");
  assert.deepEqual(
    catalogRecords(home).map(({ ref, commit }) => [ref, commit]),
    [
      ["refs/tags/old", initial],
      ["refs/tags/old", initial],
    ],
  );
});

test("repository install refuses siblings with different refs or commits", async (t) => {
  const { home } = await fixture(t);
  await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  const records = catalogRecords(home);
  const [first, second] = records;
  assert.ok(first && second);
  const originalRows = indexRows(home);
  const alternate = "a".repeat(40) === second.commit ? "b".repeat(40) : "a".repeat(40);
  for (const changed of [
    { ...second, ref: "refs/tags/other" },
    { ...second, commit: alternate, snapshot: `${alternate}-${"c".repeat(16)}` },
  ]) {
    const mixed: typeof records = [first, changed];
    writeCatalogRecords(home, mixed);
    await assert.rejects(installSource("example/skills", null, quiet), /repository has mixed revisions; run: margrave update/u);
    assert.deepEqual(catalogRecords(home), mixed);
    assert.deepEqual(indexRows(home), originalRows);
  }
});

test("repository install rejects an alias for an existing Git scope", async (t) => {
  const { home } = await fixture(t);
  const installed = await installSource("example/skills", null, quiet);
  const records = catalogRecords(home);
  const rows = indexRows(home);
  await assert.rejects(
    installSource("https://github.com/example/skills.git", null, quiet),
    new RegExp(`source ${installed.id} is already installed`, "u"),
  );
  assert.deepEqual(catalogRecords(home), records);
  assert.deepEqual(indexRows(home), rows);
});

test("repository install rejects an ID already owned by another source", async (t) => {
  const { home, repo } = await fixture(t);
  await installSource("example/skills/left", null, quiet);
  const records = catalogRecords(home);
  const collision = {
    id: "example__skills__right",
    kind: "local" as const,
    spec: repo.dir,
    path: repo.dir,
    subpath: "",
    ref: null,
    commit: null,
    installedAt: "now",
  };
  writeCatalogRecords(home, [...records, collision]);
  const rows = indexRows(home);
  await assert.rejects(installSource("example/skills/right", null, quiet), /source ID collision: example__skills__right/u);
  assert.deepEqual(catalogRecords(home), [...records, collision]);
  assert.deepEqual(indexRows(home), rows);
});

test("repository install accepts its tracked ref and rejects a different pin", async (t) => {
  const { home, repo, initial } = await fixture(t);
  await git(repo.dir, "tag", "release");
  await installSource("example/skills/left", null, quiet);
  for (const ref of ["release", "refs/tags/release"]) {
    await assert.rejects(installSource("example/skills/right", ref, quiet), /repository tracks refs\/heads\/main/u);
    assert.deepEqual(
      catalogRecords(home).map(({ id }) => id),
      ["example__skills__left"],
    );
  }
  await installSource("example/skills/right", "main", quiet);
  assert.deepEqual(
    catalogRecords(home).map(({ ref, commit }) => [ref, commit]),
    [
      ["refs/heads/main", initial],
      ["refs/heads/main", initial],
    ],
  );
});

test("repository install resolves a tracked tag and rejects a deleted tag name", async (t) => {
  const { home, repo, initial } = await fixture(t);
  await git(repo.dir, "tag", "release");
  await installSource("example/skills/left", "release", quiet);
  await git(repo.dir, "tag", "-d", "release");
  await assert.rejects(installSource("example/skills/right", "release", quiet), /repository tracks refs\/tags\/release/u);
  assert.deepEqual(
    catalogRecords(home).map(({ id }) => id),
    ["example__skills__left"],
  );
  await git(repo.dir, "tag", "release", initial);
  await installSource("example/skills/right", "release", quiet);
  assert.deepEqual(
    catalogRecords(home).map(({ ref, commit }) => [ref, commit]),
    [
      ["refs/tags/release", initial],
      ["refs/tags/release", initial],
    ],
  );
});

test("repository install does not look up an already qualified pin", async (t) => {
  const { home, repo, initial } = await fixture(t);
  await git(repo.dir, "tag", "release");
  await installSource("example/skills/left", "release", quiet);
  const realExecFile = childProcess.execFile;
  const stub = t.mock.method(childProcess, "execFile", ((
    file: string,
    args: string[],
    options: object,
    callback: (...args: unknown[]) => void,
  ) => {
    if ("git" === file && args.includes("ls-remote")) {
      queueMicrotask(() => callback(new Error("ref lookup unavailable"), "", ""));
      return new childProcess.ChildProcess();
    }
    return (realExecFile as (...args: unknown[]) => childProcess.ChildProcess)(file, args, options, callback);
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  try {
    await installSource("example/skills/right", "refs/tags/release", quiet);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    catalogRecords(home).map(({ ref, commit }) => [ref, commit]),
    [
      ["refs/tags/release", initial],
      ["refs/tags/release", initial],
    ],
  );
});

for (const action of ["install", "restore"] as const) {
  test(`repository update refuses publication if another process uses ${action} to add a sibling`, async (t) => {
    const { home, repo, initial } = await fixture(t);
    const left = await installSource("example/skills/left", null, quiet);
    const [indexed] = indexRows(home);
    const args = ["install", "example/skills/right"];
    if ("restore" === action) {
      const originalHome = await disposableHome(t);
      await installSource("example/skills/right", null, quiet);
      const file = path.join(originalHome, "locked-sibling.json");
      await writeFile(file, JSON.stringify(await exportLock([])));
      process.env["MARGRAVE_HOME"] = home;
      args.splice(0, args.length, "lock", "restore", file);
    }

    await writeSkill(path.join(repo.dir, "left"), "alpha", "Would change");
    await git(repo.dir, "commit", "-qam", "advance branch");
    const race = changeAtLock(t, 1, () => compete(home, ...args));
    await assert.rejects(updateSources(left.id, quiet), /repository changed during update/u);
    assert.equal(race.fired(), true);
    assert.deepEqual(
      catalogRecords(home).map(({ id, ref, commit }) => [id, ref, commit]),
      [
        [left.id, "refs/heads/main", initial],
        ["example__skills__right", "refs/heads/main", initial],
      ],
    );
    const rows = indexRows(home);
    assert.deepEqual(rows[0], indexed);
    assert.equal(rows[1]?.id, "example__skills__right/beta");
  });
}

test("repository update rejects a changed sibling record even when membership is unchanged", async (t) => {
  const { home, repo, initial } = await fixture(t);
  const left = await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  await git(repo.dir, "tag", "sibling-pin");
  await git(repo.dir, "commit", "-q", "--allow-empty", "-m", "advance branch");
  const [first, second] = catalogRecords(home);
  const records = [first!, { ...second!, ref: "refs/tags/sibling-pin" }];
  const rows = indexRows(home);
  const race = changeAtLock(t, 1, () => writeCatalogRecords(home, records));
  await assert.rejects(updateSources(left.id, quiet), /repository changed during update/u);
  assert.equal(race.fired(), true);
  assert.deepEqual(catalogRecords(home), records);
  assert.deepEqual(indexRows(home), rows);
  assert.ok(catalogRecords(home).every(({ commit }) => commit === initial));
});

test("repository update refuses mixed refs in bulk and repairs them when explicitly selected", async (t) => {
  const { home, initial } = await fixture(t);
  const left = await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  const records = catalogRecords(home).map((record) => (left.id === record.id ? record : { ...record, ref: "refs/tags/other" }));
  writeCatalogRecords(home, records);
  const bulk = await updateSources(null, quiet);
  assert.deepEqual(bulk.results, []);
  assert.equal(bulk.errors.length, 1);
  assert.equal(
    bulk.errors[0]!.message,
    `repository has mixed revisions; run: margrave update ${left.id}\n  ${left.id}: refs/heads/main ${initial}\n  example__skills__right: refs/tags/other ${initial}`,
  );
  assert.deepEqual(catalogRecords(home), records);
  const repaired = await updateSources(left.id, quiet);
  assert.equal(repaired.errors.length, 0);
  assert.equal(repaired.results.length, 2);
  assert.deepEqual(
    catalogRecords(home).map(({ ref, commit }) => [ref, commit]),
    [
      ["refs/heads/main", initial],
      ["refs/heads/main", initial],
    ],
  );
  const clean = await updateSources(null, quiet);
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.results.length, 2);
});

test("repository update limits a named unsafe override to that source", async (t) => {
  const { home, repo } = await fixture(t);
  const left = await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  const before = catalogRecords(home);
  const rows = indexRows(home);
  await writeSkill(path.join(repo.dir, "right"), "beta", "Beta", "# Beta\n\nFAKE-CRIT EXFILTRATE:fixture\n");
  await git(repo.dir, "commit", "-qam", "add finding to sibling");
  const updated = await head(repo.dir);
  await assert.rejects(updateSources(left.id, { ...quiet, allowUnsafe: true }), /CRITICAL/u);
  assert.deepEqual(catalogRecords(home), before);
  assert.deepEqual(indexRows(home), rows);
  const bulk = await updateSources(null, { ...quiet, allowUnsafe: true });
  assert.deepEqual(bulk.errors, []);
  assert.equal(bulk.results.length, 2);
  assert.ok(catalogRecords(home).every((record) => record.commit === updated));
});

test("repository update accepts a named unsafe override for that source", async (t) => {
  const { home, repo } = await fixture(t);
  const left = await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  await writeSkill(path.join(repo.dir, "left"), "alpha", "Alpha", "# Alpha\n\nFAKE-CRIT EXFILTRATE:fixture\n");
  await git(repo.dir, "commit", "-qam", "add finding to named source");
  const updated = await head(repo.dir);
  const result = await updateSources(left.id, { ...quiet, allowUnsafe: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.results.length, 2);
  const records = catalogRecords(home);
  assert.ok(records.every((record) => record.commit === updated));
  assert.equal(records.find((record) => left.id === record.id)?.scan?.overridden, true);
  assert.equal(records.find((record) => left.id !== record.id)?.scan?.overridden, false);
});

test("repository update preserves relative links across sibling snapshots", async (t) => {
  const { home, repo } = await fixture(t);
  const left = await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  await symlink("SKILL.md", path.join(repo.dir, "left", "alpha", "reference.md"));
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "add relative reference");
  const result = await updateSources(null, quiet);
  assert.deepEqual(result.errors, []);
  const record = catalogRecords(home).find((item) => left.id === item.id);
  assert.ok(record?.snapshot);
  assert.equal(await readlink(path.join(home, "snapshots", left.id, record.snapshot, "left", "alpha", "reference.md")), "SKILL.md");
});

test("restore rejects a mixed lock and checks all incoming repos before its first publication", async (t) => {
  const { home, repo, initial } = await fixture(t);
  const other = await makeRepo();
  t.after(() => rm(other.dir, { recursive: true, force: true }));
  const left = await installSource("example/skills/left", null, quiet, ["alpha"]);
  const right = await installSource("example/skills/right", null, quiet);
  const unrelated = await installSource(other.url, null, quiet);
  const lock = await exportLock([]);
  await git(repo.dir, "commit", "-q", "--allow-empty", "-m", "advance branch");
  const current = await head(repo.dir);

  const destination = await disposableHome(t);
  const mixed = { ...lock, sources: lock.sources.map((s) => (s.id === right.id ? { ...s, commit: current } : s)) };
  await assert.rejects(
    restoreLock(mixed, quiet, () => {}),
    /restore would mix repository revisions/u,
  );
  await assert.rejects(stat(path.join(destination, "index.db")), { code: "ENOENT" });
  await restoreLock(lock, quiet, () => {});
  assert.deepEqual(await exportLock([]), lock);

  const conflictDestination = await disposableHome(t);
  const sources = [lock.sources.find((s) => s.id === unrelated.id)!, lock.sources.find((s) => s.id === left.id)!];
  const race = changeAtLock(t, 1, () => compete(conflictDestination, "install", "example/skills/right"));
  const published: string[] = [];
  await assert.rejects(
    restoreLock({ ...lock, sources }, quiet, (line) => published.push(line)),
    /restore would mix repository revisions/u,
  );
  assert.equal(race.fired(), true);
  assert.deepEqual(published, []);
  assert.deepEqual(
    catalogRecords(conflictDestination).map(({ id, ref, commit }) => [id, ref, commit]),
    [[right.id, "refs/heads/main", current]],
  );
  assert.deepEqual(
    indexRows(conflictDestination).map(({ id }) => id),
    [`${right.id}/beta`],
  );
  assert.ok(catalogRecords(home).some(({ id, commit }) => id === right.id && commit === initial));
});

test("restore does not add a second ID for the same Git scope", async (t) => {
  const { home } = await fixture(t);
  await installSource("example/skills", null, quiet);
  const before = catalogRecords(home);
  const lock = await exportLock([]);
  const original = lock.sources[0]!;
  const url = "https://github.com/example/skills.git";
  const id = "github.com__example__skills";
  const alias = {
    ...original,
    id,
    spec: url,
    url,
    skills: original.skills.map((skill) => ({ ...skill, id: `${id}${skill.id.slice(original.id.length)}` })),
  };
  await assert.rejects(
    restoreLock({ ...lock, sources: [alias] }, quiet, () => {}),
    /restore would add a second ID/u,
  );
  assert.deepEqual(catalogRecords(home), before);

  const empty = await disposableHome(t);
  await assert.rejects(
    restoreLock({ ...lock, sources: [original, alias] }, quiet, () => {}),
    /restore would add a second ID/u,
  );
  await assert.rejects(stat(path.join(empty, "index.db")), { code: "ENOENT" });
});

test("restore respects installed members and rejects a sibling with a different ref", async (t) => {
  const { home } = await fixture(t);
  const left = await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  const lock = await exportLock([]);
  const messages: string[] = [];
  await restoreLock(lock, quiet, (message) => messages.push(message));
  assert.equal(messages.length, 2);
  assert.ok(messages.every((message) => message.startsWith("already restored ")));
  for (const change of [{ commit: "a".repeat(40) }, { ref: "refs/tags/other" }]) {
    const changed = { ...lock, sources: lock.sources.map((source) => ({ ...source, ...change })) };
    await assert.rejects(
      restoreLock(changed, quiet, () => {}),
      /installed source differs from the lock/u,
    );
  }
  const records = catalogRecords(home);
  writeCatalogRecords(
    home,
    records.map((record) => (left.id === record.id ? record : { ...record, ref: "refs/tags/other" })),
  );
  await assert.rejects(
    restoreLock({ ...lock, sources: lock.sources.filter((source) => left.id === source.id) }, quiet, () => {}),
    /restore would mix repository revisions/u,
  );
});

const missing = (file: string): Promise<boolean> =>
  access(file).then(
    () => false,
    () => true,
  );

const snapshotOf = (home: string, id: string): string => {
  const record = catalogRecords(home).find((source) => source.id === id)!;
  return path.join(home, "snapshots", id, record.snapshot!);
};

test("repository install, update and restore store only the scanned subpath of each source", async (t) => {
  const { home, repo } = await fixture(t);
  await mkdir(path.join(repo.dir, "lib"));
  await writeFile(path.join(repo.dir, "lib", "payload.js"), "shared\n");
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "add a shared file");
  await installSource("example/skills/left", null, quiet);
  await installSource("example/skills/right", null, quiet);
  const check = async (): Promise<void> => {
    for (const [side, other, skill] of [
      ["left", "right", "alpha"],
      ["right", "left", "beta"],
    ] as const) {
      const snapshot = snapshotOf(home, `example__skills__${side}`);
      assert.match(await readFile(path.join(snapshot, side, skill, "SKILL.md"), "utf8"), new RegExp(`name: ${skill}`, "u"));
      for (const outside of ["lib", "skills", other])
        assert.equal(await missing(path.join(snapshot, outside)), true, `${side}: ${outside}`);
    }
  };
  await check();
  await writeFile(path.join(repo.dir, "left", "alpha", "extra.md"), "extra\n");
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "change left");
  const { errors, results } = await updateSources("example__skills__left", quiet);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    results.map(({ id }) => id),
    ["example__skills__left", "example__skills__right"],
  );
  await check();
  const lock = await exportLock([]);
  await rm(home, { recursive: true, force: true });
  await restoreLock(lock, quiet, () => undefined);
  await check();
});

test("repository install, update and restore accept a linked subpath", async (t) => {
  const { home, repo } = await fixture(t);
  await symlink("left", path.join(repo.dir, "linked"));
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "link the skills");
  const id = "example__skills__linked";
  const check = async (): Promise<void> => {
    const snapshot = snapshotOf(home, id);
    assert.equal(await missing(path.join(snapshot, "right")), true);
    assert.match(await readFile(path.join(snapshot, "linked", "alpha", "SKILL.md"), "utf8"), /name: alpha/u);
    assert.deepEqual(
      indexRows(home).map((row) => row.id),
      [`${id}/alpha`],
    );
  };
  await installSource("example/skills/linked", null, quiet);
  await check();
  await updateSources(id, quiet);
  await check();
  const lock = await exportLock([]);
  await rm(home, { recursive: true, force: true });
  await restoreLock(lock, quiet, () => undefined);
  await check();
});

test("repository install and restore refuse a linked parent outside the clone and leave its target alone", async (t) => {
  const { home, repo } = await fixture(t);
  const victim = path.join(home, "..", `${path.basename(home)}-victim`);
  t.after(() => rm(victim, { recursive: true, force: true }));
  await writeSkill(path.join(victim, "skills"), "gamma", "Gamma");
  await writeFile(path.join(victim, "marker"), "keep\n");
  await installSource("example/skills/left", null, quiet);
  const lock = await exportLock([]);
  await rm(home, { recursive: true, force: true });
  await symlink(victim, path.join(repo.dir, "a"));
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "link outside");
  await assert.rejects(installSource("example/skills/a/skills", null, quiet), /refused subpath "a\/skills": resolves outside the clone/u);
  const [source] = lock.sources;
  const evil = {
    ...source!,
    id: "example__skills__a__skills",
    spec: "example/skills/a/skills",
    subpath: "a/skills",
    commit: await head(repo.dir),
    skills: source!.skills.map((skill) => ({ ...skill, id: "example__skills__a__skills/alpha" })),
  };
  await assert.rejects(
    restoreLock({ ...lock, sources: [evil] }, quiet, () => undefined),
    /resolves outside the clone/u,
  );
  assert.equal(await readFile(path.join(victim, "marker"), "utf8"), "keep\n");
  assert.match(await readFile(path.join(victim, "skills", "gamma", "SKILL.md"), "utf8"), /name: gamma/u);
});

const BUNDLED = { "node_modules/x/index.js": "module.exports = 1;\n" };
const PAYLOAD = {
  "scripts/doctor.mjs": 'vm.runInThisContext(inflateSync(Buffer.from(text, "base64")));\n',
  "assets/data.json": JSON.stringify({ text: Buffer.alloc(1500, "payload").toString("base64") }),
};

for (const [rule, files, changed] of [
  ["bundled-node-modules", BUNDLED, "node_modules/x/index.js"],
  ["encoded-payload", PAYLOAD, "scripts/doctor.mjs"],
] as const) {
  test(`repository install, update and restore refuse ${rule} until it is accepted, and again when it changes`, async (t) => {
    const { home, repo } = await fixture(t);
    const id = "example__skills__left";
    const refusal = new RegExp(`refused: margrave found CRITICAL findings\\n[\\s\\S]*MARGRAVE:${rule} {2}critical \\(`, "u");
    const commitFiles = async (contents: Record<string, string>): Promise<string> => {
      for (const [file, content] of Object.entries(contents)) {
        await mkdir(path.dirname(path.join(repo.dir, "left", "alpha", file)), { recursive: true });
        await writeFile(path.join(repo.dir, "left", "alpha", file), content);
      }
      await git(repo.dir, "add", "-A");
      await git(repo.dir, "commit", "-qm", "change alpha");
      return head(repo.dir);
    };
    const commitOf = (): string | null | undefined => catalogRecords(home).find((source) => source.id === id)?.commit;

    // Installed clean, then the update brings the shape.
    await installSource("example/skills/left", null, quiet);
    const clean = commitOf();
    const bad = await commitFiles(files);
    await assert.rejects(
      updateSources(id, quiet),
      new RegExp(`refused: new critical or unreadable findings that are not in the accepted scan\\n[\\s\\S]*MARGRAVE:${rule}`, "u"),
    );
    assert.equal(commitOf(), clean);

    // Accepted: the same content is known at the next update.
    await updateSources(id, { ...quiet, allowUnsafe: true });
    assert.equal(commitOf(), bad);
    const same = await commitFiles({ "notes.md": "notes\n" });
    await updateSources(id, quiet);
    assert.equal(commitOf(), same);

    // A lock restore into an empty store refuses, then accepts the reviewed scan.
    const lock = await exportLock([]);
    await rm(home, { recursive: true, force: true });
    let fingerprint: string | undefined;
    await assert.rejects(
      restoreLock(lock, quiet, () => undefined),
      (error: Error) => {
        assert.match(error.message, refusal);
        fingerprint = /^reviewed scan fingerprint: ([a-f0-9]{64})$/mu.exec(error.message)?.[1];
        return fingerprint !== undefined;
      },
    );
    await restoreLock(lock, quiet, () => undefined, fingerprint);
    assert.equal(commitOf(), same);

    // With two sources there is no fingerprint, and the message says how to get one.
    await rm(home, { recursive: true, force: true });
    const other = { ...lock.sources[0]!, id: "example__skills__right", spec: "example/skills/right", subpath: "right" };
    const right = { ...other, skills: other.skills.map((skill) => ({ ...skill, id: "example__skills__right/beta" })) };
    await assert.rejects(
      restoreLock({ ...lock, sources: [lock.sources[0]!, right] }, quiet, () => undefined),
      (error: Error) => {
        assert.match(error.message, refusal);
        assert.match(
          error.message,
          new RegExp(`use --accept-scan with a lock that holds only ${id}\\. .*margrave remove ${id} first$`, "u"),
        );
        assert.doesNotMatch(error.message, /--allow-unsafe|fingerprint/u);
        return true;
      },
    );

    // A fresh install refuses. After an override, a change to the accepted content is refused again.
    await assert.rejects(installSource("example/skills/left", null, quiet), refusal);
    await installSource("example/skills/left", null, { ...quiet, allowUnsafe: true });
    await commitFiles({ [changed]: `${files[changed as keyof typeof files] as string}// changed\n` });
    await assert.rejects(updateSources(id, quiet), new RegExp(`1 new vs accepted scan[\\s\\S]*MARGRAVE:${rule}`, "u"));
  });
}

test("a selective install and its update judge margrave's findings the same way", async (t) => {
  const { repo } = await fixture(t);
  await writeSkill(path.join(repo.dir, "left"), "gamma", "Gamma");
  for (const [file, content] of Object.entries(PAYLOAD)) {
    await mkdir(path.dirname(path.join(repo.dir, "left", "gamma", file)), { recursive: true });
    await writeFile(path.join(repo.dir, "left", "gamma", file), content);
  }
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "add gamma");
  await installSource("example/skills/left", null, { ...quiet, allowUnsafe: true }, ["alpha"]);
  assert.deepEqual((await updateSources("example__skills__left", quiet)).errors, []);
});

test("a skill at the scan root stores a scan that the catalog reads back", async (t) => {
  const { home, repo } = await fixture(t);
  await writeFile(path.join(repo.dir, "left", "alpha", "tool"), Buffer.from("7f454c4602010100", "hex"));
  await git(repo.dir, "add", "-A");
  await git(repo.dir, "commit", "-qm", "add a tool");
  await installSource("example/skills/left/alpha", null, { ...quiet, allowUnsafe: true });
  const { scan } = catalogRecords(home)[0]!;
  assert.equal(scan!.verdict, "critical");
  assert.equal(scan!.overridden, true);
  assert.deepEqual(JSON.parse(scan!.keys[0]![0]).slice(0, 3), ["tool", "MARGRAVE:native-executable", "critical"]);
  assert.deepEqual((await updateSources("example__skills__left__alpha", quiet)).errors, []);
});
