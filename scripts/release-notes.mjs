import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * `node scripts/release-notes.mjs <file>` writes the changelog fragments a release adds, grouped by type, for the top of
 * its release notes. A release adds the fragments committed after the previous release's tag. The `version-bump` job of
 * the release workflow runs it, where no node_modules exists, so it uses Node built-ins only.
 */

/**
 * The commit that backfilled the fragments of the releases before the changelog rule. Its fragments describe changes that
 * were released already, so the notes start after it until a release tag follows it.
 */
const BACKFILL = "7e7cc0114eb09f90d36f5a9711a4e8b7169fc053";
const FOLDER = "changelog";
const NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
const FRAGMENT = /^---\ntype: (feature|improvement|fix|security|chore)\n---\n\n(\S[^\n]*\n(?:\n\S[^\n]*\n)*)$/u;
const ORDER = [
  ["security", "Security"],
  ["feature", "Features"],
  ["improvement", "Improvements"],
  ["fix", "Fixes"],
  ["chore", "Chores"],
];

const git = (repo, args) => {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (result.error || 0 !== result.status) {
    throw new Error(`git ${args.join(" ")}: ${(result.stderr || result.error?.message || "").trim()}`);
  }
  return result.stdout;
};
const lines = (text) => text.split("\n").filter((line) => "" !== line);

/** Whether `commit` is `of` or comes before it in the history. */
const ancestor = (repo, commit, of) => {
  const base = spawnSync("git", ["merge-base", commit, of], { cwd: repo, encoding: "utf8" });
  return 0 === base.status && commit === base.stdout.trim();
};

/** The fragments a release adds, as the text of its release notes: an empty string when there is none. */
export function releaseNotes(repo, backfill = BACKFILL) {
  if (!ancestor(repo, backfill, "HEAD")) {
    throw new Error(
      `The backfill commit ${backfill} is not in the history of HEAD, so the release notes cannot tell old fragments from new. Update BACKFILL in scripts/release-notes.mjs to the commit that backfilled the changelog fragments.`,
    );
  }
  // The nearest release tag that HEAD can reach. A tag on a child of HEAD, the version bump of a release that was
  // already tagged, is out of reach, so a re-run of the release reads the same range as its first run.
  const previous = git(repo, ["describe", "--tags", "--abbrev=0", "--match=v[0-9]*", "HEAD"]).trim();
  const start = ancestor(repo, backfill, previous) ? previous : backfill;

  const added = lines(git(repo, ["diff", "--name-only", "--diff-filter=A", `${start}..HEAD`, "--", `${FOLDER}/`]))
    .map((path) => basename(path))
    .filter((name) => NAME.test(name))
    .sort();
  // The changelog check, which the release runs first, has validated every fragment.
  const groups = new Map(ORDER.map(([type]) => [type, []]));
  for (const name of added) {
    const [, type, text] = FRAGMENT.exec(readFileSync(join(repo, FOLDER, name), "utf8"));
    // A fragment with several paragraphs is joined with spaces, so a bullet holds all of it.
    groups.get(type).push(`- ${text.trim().replace(/\n+/gu, " ")}`);
  }
  const sections = ORDER.filter(([type]) => 0 < groups.get(type).length).map(
    ([type, title]) => `### ${title}\n\n${groups.get(type).join("\n")}\n`,
  );
  return 0 === sections.length ? "" : `## Changelog\n\n${sections.join("\n")}\n`;
}

if (import.meta.main) {
  try {
    const [file] = process.argv.slice(2);
    if (!file) throw new Error("usage: node scripts/release-notes.mjs <file>");
    const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    writeFileSync(file, releaseNotes(repo));
  } catch (error) {
    console.error(`release notes: ${error.message}`);
    process.exitCode = 1;
  }
}
