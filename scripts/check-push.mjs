import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scanReport } from "./scan-markdown.mjs";

/**
 * `node scripts/check-push.mjs` is the pre-push hook. Git names the refs being pushed on standard input, one line per
 * ref: `<local ref> <local commit> <remote ref> <remote commit>`. For every pushed commit it runs the changelog check
 * and the ripwire scan on what that commit holds, not on the working tree. So a file that was committed and repaired
 * locally is still caught, and so is another branch pushed from this checkout. Run by hand without that input, it
 * checks `HEAD`. A ref that is being deleted is not checked.
 */

const CHECK = fileURLToPath(new URL("./check-changelog.mjs", import.meta.url));
const NOTHING = /^0+$/u;

/** The commits being pushed, each once, in git's order. */
export const pushed = (input) => [
  ...new Set(
    input
      .split("\n")
      .map((line) => line.split(/\s+/)[1])
      .filter((sha) => sha && !NOTHING.test(sha)),
  ),
];

/**
 * Check the commits in `input`, the hook's standard input, or `HEAD` when it names none. Returns the lines to print and
 * whether every check passed.
 */
export async function checkPush(repo, input) {
  const lines = [];
  let ok = true;
  const commits = pushed(input);
  for (const commit of 0 < commits.length ? commits : ["HEAD"]) {
    const checked = spawnSync(process.execPath, [CHECK], {
      cwd: repo,
      env: { ...process.env, CHANGELOG_AT: commit },
      encoding: "utf8",
    });
    for (const found of `${checked.stdout ?? ""}${checked.stderr ?? ""}`.split("\n").filter((text) => "" !== text)) {
      lines.push(found);
    }
    if (0 !== checked.status) ok = false;
    const scanned = await scanReport(repo, { at: commit });
    lines.push(...scanned.lines);
    if (!scanned.ok) ok = false;
  }
  return { lines, ok };
}

if (import.meta.main) {
  let report;
  try {
    const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    // A terminal on standard input is a run by hand, where nothing names the refs.
    let input = "";
    if (!process.stdin.isTTY) {
      try {
        input = readFileSync(0, "utf8");
      } catch {
        input = "";
      }
    }
    report = await checkPush(repo, input);
  } catch (error) {
    report = { lines: [`push check: ${error.message}`], ok: false };
  }
  for (const line of report.lines) console[report.ok ? "log" : "error"](line);
  process.exitCode = report.ok ? 0 : 1;
}
