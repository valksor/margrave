import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm, stat, writeFile } from "node:fs/promises";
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
