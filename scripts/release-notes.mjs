import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { creditPrefix } from "./changelog-rules.mjs";

/**
 * `node scripts/release-notes.mjs <file>` writes the changelog fragments a release adds, grouped by type, for the top of
 * its release notes. `node scripts/release-notes.mjs --changelog <file> <version> <date>` writes `CHANGELOG.md` with the
 * section of that release above the released ones. A release adds the fragments committed after the previous release's
 * tag. Each bullet starts with the commit link for the commit that added its fragment, and a contributor other than the
 * maintainer is credited after it. The `version-bump` job of the release workflow runs both, where no node_modules
 * exists, so it uses Node built-ins only.
 */

/**
 * The commit that backfilled the fragments of the releases before the changelog rule. Its fragments describe changes that
 * were released already, so the notes start after it until a release tag follows it.
 */
const BACKFILL = "7e7cc0114eb09f90d36f5a9711a4e8b7169fc053";
const FOLDER = "changelog";
const FILE = "CHANGELOG.md";
const NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
const FRAGMENT = /^---\ntype: (feature|improvement|fix|security|chore)\n---\n\n(\S[^\n]*\n(?:\n\S[^\n]*\n)*)$/u;
const VERSION = /^\d+\.\d+\.\d+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
/** The section of a release that ships no fragment. A Dependabot-only release is the common case. */
const NO_FRAGMENT = "This release ships no changelog fragment. Its merged pull requests are listed on the release page.";
const ORDER = [
  ["security", "Security"],
  ["feature", "Features"],
  ["improvement", "Improvements"],
  ["fix", "Fixes"],
  ["chore", "Chores"],
];
const USAGE =
  "usage: node scripts/release-notes.mjs --changelog <file> <version> <date>, with a version like 0.8.1 and a date like 2026-12-17";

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

/** The fragments as grouped sections, by type and by file name inside a type; an empty string when there is none. */
export function renderFragments(entries) {
  const groups = new Map(ORDER.map(([type]) => [type, []]));
  for (const { type, text, credit } of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    // A fragment with several paragraphs is joined with spaces, so a bullet holds all of it.
    groups.get(type).push(`${credit}${text.trim().replace(/\n+/gu, " ")}`);
  }
  return ORDER.filter(([type]) => 0 < groups.get(type).length)
    .map(([type, title]) => `### ${title}\n\n${groups.get(type).join("\n")}\n`)
    .join("\n");
}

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

  // The changelog check, which the release runs first, has validated every fragment.
  const added = lines(git(repo, ["diff", "--name-only", "--diff-filter=A", `${start}..HEAD`, "--", `${FOLDER}/`]))
    .filter((path) => NAME.test(basename(path)))
    .map((path) => {
      const name = basename(path);
      const [, type, text] = FRAGMENT.exec(readFileSync(join(repo, path), "utf8"));
      const adding = lines(
        git(repo, ["log", "--no-renames", "--diff-filter=A", "--format=%H%x00%an%x00%ae", `${start}..HEAD`, "--", path]),
      )[0];
      if (!adding) {
        throw new Error(
          `changelog/${name} is added in no commit of ${start}..HEAD. It may have been added only in a merge commit, or this is a shallow checkout: add the fragment in a normal commit, or fetch full history.`,
        );
      }
      const [sha, author, email] = adding.split("\0");
      return { name, type, text, credit: creditPrefix({ sha, name: author, email }) };
    });
  const body = renderFragments(added);
  return body ? `## Changelog\n\n${body}\n` : "";
}

/**
 * `CHANGELOG.md` of the release `version` on `date`: the intro of the committed file, the section of this release, and
 * then every section that the file already has, byte for byte. Only the release workflow writes the file.
 * The version and the date go into the heading of the new section and nowhere else.
 */
export function changelogFile(repo, version, date, backfill = BACKFILL) {
  if (!VERSION.test(version ?? "") || !DATE.test(date ?? "")) throw new Error(USAGE);
  const existing = readFileSync(join(repo, FILE), "utf8");
  // The intro is everything before the first release heading.
  const start = existing.indexOf("\n## ");
  if (!existing.startsWith("# Changelog\n") || 0 > start || existing.includes(`\n## ${version} - `)) {
    throw new Error(
      `${FILE} does not start with its intro followed by release sections, or it already has ${version}. Restore it from the repository.`,
    );
  }
  const body = releaseNotes(repo, backfill);
  // The notes end with the empty line that separates them from the install notes. A section of the changelog file is
  // followed by exactly one empty line.
  const section = body ? body.slice("## Changelog\n\n".length).trimEnd() : NO_FRAGMENT;
  return `${existing.slice(0, start)}\n## ${version} - ${date}\n\n${section}\n\n${existing.slice(start + 1)}`;
}

if (import.meta.main) {
  try {
    const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    const [mode, file, version, date] = process.argv.slice(2);
    if ("--changelog" === mode) writeFileSync(file, changelogFile(repo, version, date));
    // Without the flag the first argument is the file.
    else if (mode) writeFileSync(mode, releaseNotes(repo));
    else throw new Error("usage: node scripts/release-notes.mjs <file>");
  } catch (error) {
    console.error(`release notes: ${error.message}`);
    process.exitCode = 1;
  }
}
