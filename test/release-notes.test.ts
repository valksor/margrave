import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { check as prettier } from "prettier";
import { changelogFile, releaseNotes } from "../scripts/release-notes.mjs";
import { git, tmp } from "./helpers.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/release-notes.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const fragment = (type: string, text: string) => `---\ntype: ${type}\n---\n\n${text}\n`;
const README = "changelog/README.md";
const INTRO = "# Changelog\n\nEvery release of margrave, newest first.\n";
const RELEASED = "## 0.1.0 - 2026-12-16\n\n### Fixes\n\n- Shipped long ago.\n";
const NO_FRAGMENT = "This release ships no changelog fragment. Its merged pull requests are listed on the release page.";
const START = { [README]: "# Changelog fragments\n", "CHANGELOG.md": `${INTRO}\n${RELEASED}` };
const FIVE = {
  "changelog/2026-12-10-second.md": fragment("fix", "The second fix."),
  "changelog/2026-12-01-first.md": fragment("fix", "The first fix."),
  "changelog/2026-12-02-feature.md": fragment("feature", "A feature."),
  "changelog/2026-12-03-chore.md": fragment("chore", "A chore."),
  "changelog/2026-12-04-security.md": fragment("security", "A security fix."),
  "changelog/2026-12-05-improvement.md": fragment("improvement", "An improvement."),
  [README]: "# Changelog fragments\n\nChanged.\n",
};
const GROUPED =
  "## Changelog\n\n### Security\n\n- A security fix.\n\n### Features\n\n- A feature.\n\n### Improvements\n\n- An improvement.\n\n" +
  "### Fixes\n\n- The first fix.\n- The second fix.\n\n### Chores\n\n- A chore.\n\n";

type Files = Record<string, string>;

/** A repository on `master`. `commit` returns the new HEAD, and the first commit is tagged like a release. */
async function repository(t: TestContext) {
  const dir = await tmp("margrave-release-notes-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await git(dir, "init", "-q", "-b", "master");
  const commit = async (subject: string, files: Files) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", subject);
    return (await git(dir, "rev-parse", "HEAD")).trim();
  };
  const tag = (name: string) => git(dir, "tag", name);
  const first = await commit("start", START);
  await tag("v0.1.0");
  return { dir, first, commit, tag };
}

test("the notes list the fragments after the previous tag by type and by file name, and nothing else", async (t) => {
  const r = await repository(t);
  await r.commit("add fragments", FIVE);
  assert.equal(releaseNotes(r.dir, r.first), GROUPED);
  await r.tag("v0.2.0");
  await r.commit("add one more", { "changelog/2026-12-20-later.md": fragment("fix", "A later fix.") });
  assert.equal(releaseNotes(r.dir, r.first), "## Changelog\n\n### Fixes\n\n- A later fix.\n\n");
});

test("the fragments of the backfill commit are left out while the previous tag predates it", async (t) => {
  const r = await repository(t);
  const backfill = await r.commit("backfill", { "changelog/2026-11-20-old.md": fragment("fix", "Released already.") });
  await r.commit("add one", { "changelog/2026-12-20-new.md": fragment("feature", "New.") });
  // The notes end with an empty line, so the install notes that follow are a separate section.
  assert.equal(releaseNotes(r.dir, backfill), "## Changelog\n\n### Features\n\n- New.\n\n");
  // Once a release tag follows the backfill, the notes start at that tag.
  await r.tag("v0.2.0");
  await r.commit("add another", { "changelog/2026-12-21-another.md": fragment("fix", "Another.") });
  assert.equal(releaseNotes(r.dir, backfill), "## Changelog\n\n### Fixes\n\n- Another.\n\n");
});

test("a backfill commit that is not in the history of HEAD throws and names it", async (t) => {
  const r = await repository(t);
  await git(r.dir, "checkout", "-q", "-b", "elsewhere");
  const elsewhere = await r.commit("elsewhere", { "other.txt": "x\n" });
  await git(r.dir, "checkout", "-q", "master");
  assert.throws(() => releaseNotes(r.dir, elsewhere), new RegExp(`The backfill commit ${elsewhere} is not in the history of HEAD`, "u"));
});

test("a release without a fragment gives an empty string", async (t) => {
  const r = await repository(t);
  await r.commit("change code", { "src/a.ts": "export const a = 1;\n" });
  assert.equal(releaseNotes(r.dir, r.first), "");
});

test("a tag on a child of HEAD, the version bump of a tagged release, is not chosen", async (t) => {
  const r = await repository(t);
  const built = await r.commit("add a fragment", { "changelog/2026-12-20-built.md": fragment("fix", "Shipped.") });
  await r.commit("Bump version to 0.2.0 (patch)", { "package.json": '{ "version": "0.2.0" }\n' });
  await r.tag("v0.2.0");
  await git(r.dir, "checkout", "-q", "--detach", built);
  assert.equal(releaseNotes(r.dir, r.first), "## Changelog\n\n### Fixes\n\n- Shipped.\n\n");
});

test("a fragment with several paragraphs is one bullet, and its characters are published as written", async (t) => {
  const r = await repository(t);
  await r.commit("add a fragment", { "changelog/2026-12-20-two.md": fragment("fix", "First paragraph.\n\nSecond with | and @admin.") });
  assert.equal(releaseNotes(r.dir, r.first), "## Changelog\n\n### Fixes\n\n- First paragraph. Second with | and @admin.\n\n");
});

test("the changelog file gets the section of the new release above the released sections, which stay as they were", async (t) => {
  const r = await repository(t);
  await r.commit("add fragments", FIVE);
  const file = changelogFile(r.dir, "0.2.0", "2026-12-17", r.first);
  const section = GROUPED.replace(/^## Changelog\n\n/u, "").trimEnd();
  assert.equal(file, `${INTRO}\n## 0.2.0 - 2026-12-17\n\n${section}\n\n${RELEASED}`);
});

test("a release without a fragment gets a section that points to the release page", async (t) => {
  const r = await repository(t);
  await r.commit("change code", { "src/a.ts": "export const a = 1;\n" });
  assert.equal(changelogFile(r.dir, "0.2.0", "2026-12-17", r.first), `${INTRO}\n## 0.2.0 - 2026-12-17\n\n${NO_FRAGMENT}\n\n${RELEASED}`);
});

test("the changelog file refuses a malformed version or date, a version it already has, and a file without its intro", async (t) => {
  const r = await repository(t);
  const usage = /usage: node scripts\/release-notes\.mjs --changelog/u;
  assert.throws(() => changelogFile(r.dir, "1.2", "2026-12-17", r.first), usage);
  assert.throws(() => changelogFile(r.dir, "0.2.0", "2026-12", r.first), usage);
  assert.throws(() => changelogFile(r.dir, "0.1.0", "2026-12-17", r.first), /already has 0\.1\.0/u);
  writeFileSync(join(r.dir, "CHANGELOG.md"), RELEASED);
  assert.throws(() => changelogFile(r.dir, "0.2.0", "2026-12-17", r.first), /does not start with its intro/u);
});

test("a missing or malformed argument of the --changelog command gives the usage line and writes nothing", async (t) => {
  const target = join((await repository(t)).dir, "next.md");
  for (const args of [
    ["--changelog", target, "1.2", "2026-12-17"],
    ["--changelog", target, "0.2.0"],
    ["--changelog", target],
  ]) {
    const refused = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
    assert.equal(refused.status, 1, args.join(" "));
    assert.match(refused.stderr, /usage: node scripts\/release-notes\.mjs --changelog/u);
  }
  assert.equal(existsSync(target), false);
});

test("in this repository the --changelog command writes the next release above the committed sections", async (t) => {
  // Without the release tags a checkout cannot say which fragments the next release adds.
  const tagged = (await git(ROOT, "tag", "--list", "v[0-9]*")).trim();
  if (!tagged) return t.skip("this checkout has no release tags");
  const dir = await tmp("margrave-changelog-file-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "CHANGELOG.md");
  const written = spawnSync(process.execPath, [SCRIPT, "--changelog", target, "9.9.9", "2026-12-17"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(written.status, 0, written.stderr);
  const file = readFileSync(target, "utf8");
  assert.equal(file, changelogFile(ROOT, "9.9.9", "2026-12-17"));
  // Everything after the new section is the committed file, byte for byte.
  const committed = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  assert.ok(file.endsWith(committed.slice(committed.indexOf("\n## ") + 1)));
});

test("in this repository the command writes the release notes of the next release", async (t) => {
  const tagged = (await git(ROOT, "tag", "--list", "v[0-9]*")).trim();
  if (!tagged) return t.skip("this checkout has no release tags");
  const dir = await tmp("margrave-release-notes-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "notes.md");
  const written = spawnSync(process.execPath, [SCRIPT, target], { cwd: ROOT, encoding: "utf8" });
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(target, "utf8"), releaseNotes(ROOT));
});

test("without a file the command gives the usage line, and outside a repository it says so", async (t) => {
  const dir = await tmp("margrave-release-notes-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: "utf8" });
  assert.equal(bare.status, 1);
  assert.equal(bare.stderr, "release notes: usage: node scripts/release-notes.mjs <file>\n");
  const outside = spawnSync(process.execPath, [SCRIPT, join(dir, "notes.md")], { cwd: dir, encoding: "utf8" });
  assert.equal(outside.status, 1);
  assert.ok(outside.stderr.startsWith("release notes: git rev-parse --show-toplevel: fatal:"), outside.stderr);
});

test("the changelog file, and the release notes up to their closing empty line, are formatted the way the repository formats Markdown", async (t) => {
  const r = await repository(t);
  await r.commit("add fragments", {
    ...FIVE,
    "changelog/2026-12-11-two.md": fragment("fix", "First paragraph.\n\nSecond paragraph."),
  });
  const options = { filepath: join(ROOT, "CHANGELOG.md") };
  const notes = releaseNotes(r.dir, r.first);
  const file = changelogFile(r.dir, "0.2.0", "2026-12-17", r.first);
  assert.ok(await prettier(`${notes.trimEnd()}\n`, options), notes);
  assert.ok(await prettier(file, options), file);
});
