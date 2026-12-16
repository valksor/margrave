import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scanReport } from "./scan-markdown.mjs";

/**
 * `node scripts/check-push.mjs` is the pre-push hook. Git names the refs being pushed on standard input, one line per
 * ref: `<local ref> <local commit> <remote ref> <remote commit>`. For every pushed ref it runs the changelog check and
 * the ripwire scan on what its tip holds, not on the working tree, and the scan also covers the files each commit
 * below the tip touched. So a file that was committed and repaired afterwards is still caught, and so is another branch
 * pushed from this checkout. Run by hand without that input, it checks `HEAD`. A ref that is being deleted is not
 * checked.
 */

const CHECK = fileURLToPath(new URL("./check-changelog.mjs", import.meta.url));
const NOTHING = /^0+$/u;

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
  execFileSync("git", remote && !NOTHING.test(remote) ? ["rev-list", commit, `^${remote}`] : ["rev-list", commit, "--not", "--remotes"], {
    cwd: repo,
    encoding: "utf8",
    // A failed call is reported below in one line, without git's own.
    stdio: ["ignore", "pipe", "ignore"],
  })
    .split("\n")
    .filter((sha) => "" !== sha && sha !== commit)
    .reverse();

/**
 * Check the refs in `input`, the hook's standard input, or `HEAD` when it names none. Returns the lines to print and
 * whether every check passed.
 */
export async function checkPush(repo, input) {
  const lines = [];
  let ok = true;
  const refs = pushed(input);
  for (const [commit, remote] of 0 < refs.length ? refs : [["HEAD", undefined]]) {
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
    // A commit below the tip is scanned for the files it touched. Only a finding is reported.
    for (const sha of below(repo, commit, remote)) {
      const found = await scanReport(repo, { at: sha, touched: true, label: sha.slice(0, 10) });
      if (!found.ok) {
        lines.push(...found.lines);
        ok = false;
      }
    }
  }
  return { lines, ok };
}

if (import.meta.main) {
  let report;
  try {
    const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // A terminal on standard input is a run by hand, where nothing names the refs.
    const input = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
    report = await checkPush(repo, input);
  } catch (error) {
    report = { lines: [`push check: ${error.message}`], ok: false };
  }
  for (const line of report.lines) console[report.ok ? "log" : "error"](line);
  process.exitCode = report.ok ? 0 : 1;
}
