import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { secretFindings } from "./changelog-rules.mjs";
import { touchedAt } from "./files-at.mjs";
import { agentFiles, scanMarkdown, scanReport } from "./scan-markdown.mjs";

/**
 * `node scripts/check-push.mjs` is the pre-push hook. Git names the refs being pushed on standard input, one line per
 * ref: `<local ref> <local commit> <remote ref> <remote commit>`. For every pushed ref it runs the changelog check and
 * the ripwire scan on what its tip holds, not on the working tree. Each commit below the tip is checked for what it
 * touched: its files agents read are scanned, and its changelog files are read for a secret. So a document that tries
 * to direct an agent and a secret are caught even when a later commit repaired them, and so is another branch pushed
 * from this checkout. A wrong name, a wrong shape or a link in a commit below the tip is no reason to stop a push: what
 * the tip holds is what the changelog publishes. Run by hand without that input, it checks `HEAD`. A ref that is being
 * deleted is not checked.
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

/**
 * What one commit below a tip holds that must not be pushed: a finding in a file agents read, or a secret in a changelog
 * file. `secret` says whether a secret is among them. `reported` holds the reasons why nothing could be scanned that
 * were reported already: without the vendored ripwire every commit would say the same.
 */
const belowFindings = async (repo, sha, reported) => {
  const label = sha.slice(0, 10);
  const touched = touchedAt(repo, sha);
  const lines = [];
  const scanned = agentFiles(touched);
  if (0 < scanned.length) {
    const { findings, reason } = await scanMarkdown(repo, { at: sha, files: scanned, label });
    if (!reason || !reported.has(reason)) lines.push(...(reason ? [`markdown scan: ${reason}`] : findings));
    if (reason) reported.add(reason);
  }
  const secrets = secretFindings(repo, sha, touched.filter(isChangelogFile));
  lines.push(...secrets.map((found) => `${found}, at ${label}`));
  return { lines, secret: 0 < secrets.length };
};

/**
 * What to do about a commit below a tip that must not be pushed. A rewrite changes what the push sends. A secret may
 * have to be rotated as well, and the way out of the checks would publish it.
 */
const wayForward = (tip, secret) =>
  secret
    ? `A commit below the tip of ${tip.slice(0, 10)} holds a secret. To leave it out of the push, rewrite that commit before you push, and rotate the secret if that commit ever left this machine. LEFTHOOK_EXCLUDE=push git push would publish it.`
    : `A commit below the tip of ${tip.slice(0, 10)} holds a document that directs agents. To change what that commit holds, rewrite it before the push. LEFTHOOK_EXCLUDE=push git push sends it as it is.`;

/** What one pushed tip fails, as lines to print: the changelog check up to the tip, the scan of the tip, and what the commits below it hold. */
const tipFindings = async (repo, commit, remote) => {
  const lines = [];
  // One changelog check covers every commit up to the tip.
  const checked = spawnSync(process.execPath, [CHECK], {
    cwd: repo,
    env: { ...process.env, CHANGELOG_AT: commit },
    encoding: "utf8",
  });
  lines.push(...`${checked.stdout ?? ""}${checked.stderr ?? ""}`.split("\n").filter((text) => "" !== text));
  const tip = await scanReport(repo, { at: commit });
  lines.push(...tip.lines);
  // A reason the tip's scan reported is not repeated for a commit below it.
  const reported = new Set(tip.reason ? [tip.reason] : []);
  let held = 0;
  let secret = false;
  for (const sha of below(repo, commit, remote)) {
    const found = await belowFindings(repo, sha, reported);
    if (0 < found.lines.length) {
      lines.push(...found.lines);
      held += 1;
      secret ||= found.secret;
    }
  }
  if (0 < held) lines.push(wayForward(commit, secret));
  return { lines, ok: 0 === checked.status && tip.ok && 0 === held };
};

/**
 * Check the refs in `input`, the hook's standard input, or `HEAD` when it names none. Returns the lines to print and
 * whether every check passed.
 */
export async function checkPush(repo, input) {
  const refs = pushed(input);
  // Git names a commit by its hash, so HEAD is resolved to one: the checks below compare names.
  const tips = 0 < refs.length ? refs : [[git(repo, ["rev-parse", "--verify", "HEAD"]).trim(), undefined]];
  const reports = [];
  for (const [commit, remote] of tips) reports.push(await tipFindings(repo, commit, remote));
  return { lines: reports.flatMap((report) => report.lines), ok: reports.every((report) => report.ok) };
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
