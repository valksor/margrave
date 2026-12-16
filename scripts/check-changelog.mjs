import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { filesAt } from "./files-at.mjs";

/**
 * `node scripts/check-changelog.mjs`, the last step of `pnpm lint`. Each change adds a fragment to the `changelog/`
 * folder (see its README). The check names a fragment with a wrong name or format, a secret or a link in a fragment or
 * in `CHANGELOG.md`, and commits that change the repository and add no fragment: the commits of a push to `master`
 * (the workflow sets CHANGELOG_SINCE to where the push started), or the commits of the branch that are not on
 * `origin/master` yet. The pre-push hook sets CHANGELOG_AT to the commit being pushed, and the files and the commits
 * are then read up to that commit, not up to the working tree.
 */

const FOLDER = "changelog";
const FILE = "CHANGELOG.md";
const NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
const TEXT = /^---\ntype: (?:feature|improvement|fix|security|chore)\n---\n\n\S[^\n]*\n(?:\n\S[^\n]*\n)*$/u;
/**
 * The release notes publish a fragment's text as written, so it holds nothing that notifies, links, or renders as HTML:
 * a mention, an issue reference (`#12`, `GH-12` or `gh-12`), a link in any Markdown form or as a bare address, or a tag.
 * It is matched line by line.
 */
const UNSAFE = /@[\w-]+|(?:#|\b[gG][hH]-)[0-9]+|\]\(|\]\[|^\[[^\]]+\]:|:\/\/|www\.|<[^>\s]*>?/gu;
/**
 * Kinds of secret and private detail that the changelog never publishes. A finding names the kind and the line, never
 * the value. Each pattern starts at a word boundary, so a word such as "task-management" is not a key.
 */
const SECRETS = [
  [
    "a token or key",
    /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{10,}|rk_live_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,})/u,
  ],
  ["a web token", /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/u],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/u],
  ["a password in a URL", /[^\s/:@]+:[^\s/@]+@/u],
  // A name in any case, with or without a prefix such as DB_, and `=` or `:` before the value.
  ["an assigned secret", /\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*\S{12,}/iu],
  ["a home-directory path", /\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Z]:\\Users\\[A-Za-z0-9._-]+/u],
];
/** Dependabot's commits carry no fragment. The full identity is matched, so a commit that merely shares the name is not exempt. */
const DEPENDABOT = "dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>";

const git = (repo, args) => {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (result.error || 0 !== result.status) {
    throw new Error(`git ${args.join(" ")}: ${(result.stderr || result.error?.message || "").trim()}`);
  }
  return result.stdout;
};
const lines = (text) => text.split("\n").filter((line) => "" !== line);

/** What is wrong with the name or the shape of the fragment `name` that holds `text`, or nothing. */
const fragmentFindings = (name, text) => {
  if (!NAME.test(name)) return [`changelog/${name}: name it YYYY-MM-DD-<slug>.md`];
  if (!TEXT.test(text)) return [`changelog/${name}: write the type block, one empty line, then the text`];
  return [];
};

/** What the changelog file at `path` must not hold, line by line: a secret by its kind and never by its value. */
const contentFindings = (path, text) => {
  const findings = [];
  text.split("\n").forEach((line, index) => {
    const kinds = SECRETS.filter(([, pattern]) => pattern.test(line)).map(([kind]) => kind);
    for (const kind of kinds) findings.push(`${path}:${index + 1}: ${kind} is not published in the changelog`);
    // The matched text is shown so that the author of a longer entry need not search for it. On a line that holds a
    // secret nothing of the line is shown.
    const unsafe = line.match(UNSAFE);
    if (unsafe) {
      const found = 0 === kinds.length ? `; found "${unsafe[0]}"` : "";
      findings.push(
        `${path}:${index + 1}: the changelog publishes the text as written, so it has no mention, issue reference, link, or HTML${found}`,
      );
    }
  });
  return findings;
};

/**
 * The commit the pre-push hook is pushing, when `CHANGELOG_AT` names one. The files are then read as that commit holds
 * them, not as the working tree has them, and the commits run up to it. Only a full commit name goes on to git.
 */
const at = (repo) => {
  const given = process.env.CHANGELOG_AT;
  if (!given) return undefined;
  const commit = git(repo, ["rev-parse", "--verify", "--end-of-options", `${given}^{commit}`]).trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)) throw new Error(`CHANGELOG_AT (${given}) is not a commit`);
  return commit;
};

/**
 * Every fragment the repository tracks, and `CHANGELOG.md`. `git ls-files` lists what CI sees: a stray local file such
 * as .DS_Store is not one. The release workflow writes `CHANGELOG.md` from fragments that passed here, so only what the
 * file holds is checked, not its shape.
 */
const formatFindings = (repo, commit) => {
  const paths = lines(
    git(repo, commit ? ["ls-tree", "-r", "--name-only", commit, "--", `${FOLDER}/`, FILE] : ["ls-files", "--", `${FOLDER}/`, FILE]),
  ).filter((path) => `${FOLDER}/README.md` !== path);
  // What the commit holds is read with one git call.
  const held = commit ? filesAt(repo, commit, paths) : undefined;
  return paths.flatMap((path, index) => {
    const text = held ? held[index].toString("utf8") : readFileSync(join(repo, path), "utf8");
    const content = contentFindings(path, text);
    return FILE === path ? content : [...fragmentFindings(basename(path), text), ...content];
  });
};

/** Where the checked commits start: the workflow's CHANGELOG_SINCE, or the tip of master on the remote. */
const base = (repo) => {
  const since = process.env.CHANGELOG_SINCE;
  if (!since) {
    const known = spawnSync("git", ["rev-parse", "--verify", "--quiet", "origin/master^{commit}"], { cwd: repo });
    if (0 !== known.status) {
      throw new Error(
        "origin/master is not available here, so there is nothing to compare the commits with. Fetch master, or set CHANGELOG_SINCE to the commit the push started from.",
      );
    }
    return { name: "origin/master", revision: "origin/master" };
  }
  // Only a full commit name goes on to the other git calls, so a value that starts with `-` is never read as an option.
  // There is no fallback on purpose: on master the fallback range is empty and would pass a push without a fragment.
  const unusable = () =>
    `CHANGELOG_SINCE (${since}) is not a commit before HEAD. The workflow sets it to where a push to master started; it is not something a fragment can fix.`;
  let revision;
  try {
    revision = git(repo, ["rev-parse", "--verify", "--end-of-options", `${since}^{commit}`]).trim();
  } catch {
    throw new Error(unusable());
  }
  // A commit that shares no ancestor with HEAD, or none that is an ancestor of it, is not where a push to master started.
  const before = spawnSync("git", ["merge-base", revision, "HEAD"], { cwd: repo, encoding: "utf8" });
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(revision) || 0 !== before.status || revision !== before.stdout.trim()) {
    throw new Error(unusable());
  }
  return { name: revision.slice(0, 10), revision };
};

/**
 * The commits since the base that change the repository and add no fragment, as findings. Dependabot's commits are
 * left out. The range ends at `head`: the commit the pre-push hook is pushing, or else `HEAD`.
 */
const rangeFindings = (repo, { name, revision, head = "HEAD" }) => {
  const commits = lines(git(repo, ["log", "--no-merges", "--format=%H%x09%an <%ae>%x09%s", `${revision}..${head}`])).map((line) => {
    const [sha, author, subject] = line.split("\t");
    return { sha, author, subject };
  });
  const ours = commits.filter((commit) => DEPENDABOT !== commit.author);
  if (0 === ours.length) return [];

  const folder = (filter) =>
    lines(git(repo, ["diff", "--name-only", "--no-renames", filter, `${revision}...${head}`, "--", `${FOLDER}/`])).map((path) =>
      basename(path),
    );
  const everywhere = () => lines(git(repo, ["diff", "--name-only", "--no-renames", `${revision}...${head}`]));

  // With --no-renames a rename shows as a removal and an addition, which is how a wrong file name is repaired.
  if (0 < folder("--diff-filter=A").filter((path) => NAME.test(path)).length) return [];
  // This rule relies on the format check above: only because every file under changelog/ is a well-formed fragment can
  // a change there count. A push that removes a fragment must add one, and so must a change outside changelog/ that
  // edits an old fragment.
  const removed = 0 < folder("--diff-filter=D").length;
  if (!removed && everywhere().every((path) => path.startsWith(`${FOLDER}/`)) && 0 < folder("--diff-filter=AM").length) {
    return [];
  }

  const edited = 0 < folder("--diff-filter=M").filter((path) => NAME.test(path)).length;
  const list = ours.map((commit) => `${commit.sha.slice(0, 10)} "${commit.subject}"`).join(", ");
  const why = removed
    ? " They remove a fragment without adding one."
    : edited
      ? " They edit a fragment but add none, and the release notes list only fragments a release adds."
      : "";
  return [
    `since ${name}, ${ours.length} commit(s) add no changelog fragment: ${list}.${why} Add changelog/YYYY-MM-DD-<slug>.md; the format is in changelog/README.md.`,
  ];
};

let findings = [];
try {
  const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const commit = at(repo);
  findings = [...formatFindings(repo, commit), ...rangeFindings(repo, { ...base(repo), head: commit })];
} catch (error) {
  findings = [error.message];
}
for (const finding of findings) console.error(finding);
if (0 < findings.length) {
  console.error(`The changelog check reported ${findings.length} finding(s).`);
  process.exitCode = 1;
}
