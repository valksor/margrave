import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatFindings } from "./changelog-rules.mjs";
import { touchedAt } from "./files-at.mjs";
import { agentFiles, scanMarkdown, scanReport } from "./scan-markdown.mjs";

/**
 * `node scripts/check-push.mjs` is the pre-push hook. Git names the refs being pushed on standard input, one line per
 * ref: `<local ref> <local commit> <remote ref> <remote commit>`. For every pushed ref it runs the changelog check and
 * the ripwire scan on what its tip holds, not on the working tree. Each commit below the tip is checked for what it
 * touched: its files agents read are scanned, and its changelog files are read by the rules that keep a leak out of the
 * changelog. So a file that was committed and repaired afterwards is still caught, and so is another branch pushed from
 * this checkout. Run by hand without that input, it checks `HEAD`. A ref that is being deleted is not checked.
 */

const CHECK = fileURLToPath(new URL("./check-changelog.mjs", import.meta.url));
const NOTHING = /^0+$/u;
const isChangelogFile = (path) => path.startsWith("changelog/") || "CHANGELOG.md" === path;
/** A git call. Its error output is captured, so the caller reports a failure in one line with git's reason. */
const git = (repo, args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["inherit", "pipe", "pipe"] });

/** The refs being pushed as `<local commit> <remote commit>`, each local commit once, in git's order. */
export const pushed = (input) => [
  ...new Map(
    input
      .split("\n")
      .map((line) => line.split(/\s+/))
      .filter(([, sha]) => sha && !NOTHING.test(sha))
      .map(([, sha, , remote]) => [sha, remote]),
  ),
];

/** The commits a push of `commit` sends that are not on the remote yet, the tip left out, oldest first. */
const below = (repo, commit, remote) =>
  git(repo, remote && !NOTHING.test(remote) ? ["rev-list", commit, `^${remote}`] : ["rev-list", commit, "--not", "--remotes"])
    .split("\n")
    .filter((sha) => "" !== sha && sha !== commit)
    .reverse();

/** What one commit below a tip holds that must not be pushed: a finding in a file agents read, or a leak in a changelog file. */
const belowFindings = async (repo, sha) => {
  const label = sha.slice(0, 10);
  const touched = touchedAt(repo, sha);
  const lines = [];
  const scanned = agentFiles(touched);
  if (0 < scanned.length) {
    const { findings, reason } = await scanMarkdown(repo, { at: sha, files: scanned, label });
    lines.push(...(reason ? [`markdown scan: ${reason}`] : findings));
  }
  const changelog = touched.filter(isChangelogFile);
  for (const found of 0 < changelog.length ? formatFindings(repo, sha) : []) {
    if (changelog.some((path) => found.startsWith(`${path}:`))) lines.push(`${found}, at ${label}`);
  }
  return lines;
};

/**
 * Check the refs in `input`, the hook's standard input, or `HEAD` when it names none. Returns the lines to print and
 * whether every check passed.
 */
export async function checkPush(repo, input) {
  const lines = [];
  let ok = true;
  const refs = pushed(input);
  // Git names a commit by its hash, so HEAD is resolved to one: the checks below compare names.
  const tips = 0 < refs.length ? refs : [[git(repo, ["rev-parse", "--verify", "HEAD"]).trim(), undefined]];
  for (const [commit, remote] of tips) {
    // One changelog check covers every commit up to the tip.
    const checked = spawnSync(process.execPath, [CHECK], {
      cwd: repo,
      env: { ...process.env, CHANGELOG_AT: commit },
      encoding: "utf8",
    });
    for (const found of `${checked.stdout ?? ""}${checked.stderr ?? ""}`.split("\n").filter((text) => "" !== text)) {
      lines.push(found);
    }
    if (0 !== checked.status) ok = false;
    const tip = await scanReport(repo, { at: commit });
    lines.push(...tip.lines);
    if (!tip.ok) ok = false;
    for (const sha of below(repo, commit, remote)) {
      const found = await belowFindings(repo, sha);
      if (0 < found.length) {
        lines.push(...found);
        ok = false;
      }
    }
  }
  return { lines, ok };
}

if (import.meta.main) {
  let report;
  try {
    const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    let input = "";
    if (!process.stdin.isTTY) {
      try {
        input = readFileSync(0, "utf8");
      } catch {
        // A standard input that is closed names no ref either.
      }
    }
    report = await checkPush(repo, input);
  } catch (error) {
    const why = error.stderr?.toString("utf8").trim() || error.message;
    report = { lines: [`push check: ${why}`], ok: false };
  }
  for (const line of report.lines) console[report.ok ? "log" : "error"](line);
  process.exitCode = report.ok ? 0 : 1;
}
