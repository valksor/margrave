import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { filesAt } from "./files-at.mjs";

/**
 * The rules of the changelog's text: the name and the shape a fragment has, and what a fragment and `CHANGELOG.md` must
 * not hold. `pnpm lint` applies them to the working tree through `scripts/check-changelog.mjs`, and the pre-push hook
 * applies them to each tip it pushes through `scripts/check-push.mjs`. Below a tip the hook applies the secret rules
 * only. The README of the `changelog/` folder says the same in words.
 */

export const FOLDER = "changelog";
export const FILE = "CHANGELOG.md";
/** A fragment's file name: the day it was written, then a slug of the change. */
export const NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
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
  // A name in any case, where a word begins: at the start of a word, after a prefix such as DB_, or right after a
  // hyphen, as in X-Api-Key, because a hyphen is no word character. Quoted or not, then `=` or `:` and a value of twelve
  // characters without a space. A word that merely ends in "key" is no name.
  ["an assigned secret", /(?:^|[^\w])(?:[A-Z0-9]+_)*(?:KEY|TOKEN|SECRET|PASSWORD)["']?\s*[=:]\s*["']?\S{12,}/iu],
  ["a home-directory path", /\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Z]:\\Users\\[A-Za-z0-9._-]+/u],
];

/** A git call on the repository. One that fails throws with git's own reason. */
export const git = (repo, args) => {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (result.error || 0 !== result.status) {
    throw new Error(`git ${args.join(" ")}: ${(result.stderr || result.error?.message || "").trim()}`);
  }
  return result.stdout;
};
/** The lines of `text` that hold something. */
export const lines = (text) => text.split("\n").filter((line) => "" !== line);

/** What is wrong with the name or the shape of the fragment `name` that holds `text`, or nothing. */
const fragmentFindings = (name, text) => {
  if (!NAME.test(name)) return [`changelog/${name}: name it YYYY-MM-DD-<slug>.md`];
  if (!TEXT.test(text)) return [`changelog/${name}: write the type block, one empty line, then the text`];
  return [];
};

/** The kinds of secret on one line. */
const secretsIn = (line) => SECRETS.filter(([, pattern]) => pattern.test(line)).map(([kind]) => kind);

/** The secrets in the changelog file at `path`, line by line: by their kind and never by their value. */
const secretLines = (path, text) =>
  text
    .split("\n")
    .flatMap((line, index) => secretsIn(line).map((kind) => `${path}:${index + 1}: ${kind} is not published in the changelog`));

/** What the changelog file at `path` must not hold, line by line: a secret, and nothing that notifies, links, or renders as HTML. */
const contentFindings = (path, text) => {
  const findings = [];
  text.split("\n").forEach((line, index) => {
    for (const kind of secretsIn(line)) findings.push(`${path}:${index + 1}: ${kind} is not published in the changelog`);
    // The matched text is shown so that the author of a longer entry need not search for it. On a line that holds a
    // secret nothing of the line is shown.
    const unsafe = line.match(UNSAFE);
    if (unsafe) {
      const found = 0 === secretsIn(line).length ? `; found "${unsafe[0]}"` : "";
      findings.push(
        `${path}:${index + 1}: the changelog publishes the text as written, so it has no mention, issue reference, link, or HTML${found}`,
      );
    }
  });
  return findings;
};

/**
 * Every fragment the repository tracks, and `CHANGELOG.md`, each with its text. `git ls-files` lists what CI sees: a
 * stray local file such as .DS_Store is not one. With `commit`, the files are that commit's.
 */
const changelogFiles = (repo, commit) => {
  const paths = lines(
    git(repo, commit ? ["ls-tree", "-r", "--name-only", commit, "--", `${FOLDER}/`, FILE] : ["ls-files", "--", `${FOLDER}/`, FILE]),
  ).filter((path) => `${FOLDER}/README.md` !== path);
  // What the commit holds is read with one git call.
  const held = commit ? filesAt(repo, commit, paths) : undefined;
  return paths.map((path, index) => ({ path, text: held ? held[index].toString("utf8") : readFileSync(join(repo, path), "utf8") }));
};

/**
 * What is wrong with every fragment the repository tracks and with `CHANGELOG.md`: the name and the shape of a fragment,
 * and what a file holds. The release workflow writes `CHANGELOG.md` from fragments that passed here, so only what that
 * file holds is checked, not its shape. With `commit`, the files are that commit's.
 */
export const formatFindings = (repo, commit) =>
  changelogFiles(repo, commit).flatMap(({ path, text }) => {
    const content = contentFindings(path, text);
    return FILE === path ? content : [...fragmentFindings(basename(path), text), ...content];
  });

/**
 * The secrets in the changelog files at `paths`, as `commit` holds them. The pre-push hook reads each commit below a tip
 * this way: a wrong name, a wrong shape or a link that a later commit repaired is no reason to stop a push, and a secret
 * is, because it stays in the history that is pushed. Only `paths` are read, and most commits touch none.
 */
export const secretFindings = (repo, commit, paths) => {
  if (0 === paths.length) return [];
  return filesAt(repo, commit, [...paths]).flatMap((file, index) => secretLines(paths[index], file.toString("utf8")));
};
