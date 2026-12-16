import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { releaseNotes } from "../scripts/release-notes.mjs";
import { git, tmp } from "./helpers.ts";

const fragment = (type: string, text: string) => `---\ntype: ${type}\n---\n\n${text}\n`;
const README = "changelog/README.md";
const START = { [README]: "# Changelog fragments\n" };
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
