import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

/**
 * `node scripts/scan-markdown.mjs [file …]` runs the vendored ripwire over Markdown files and fails on any finding, a
 * warning or a critical one: injected instructions, exfiltration commands, and frontmatter overrides. With no file it
 * takes every Markdown file git tracks, except `test/fixtures/`, which holds the inputs of the scanner's own tests.
 * The pre-push hook and CI run it. It fails closed: without the pinned vendored binary nothing is scanned and it fails.
 * It uses Node built-ins only, and git by argument array.
 */

/** Where `scripts/ensure-ripwire.mjs` writes the version it pins. */
const PIN = /const VERSION = "(\d+\.\d+\.\d+)"/u;
/** One ripwire row, as `security --scan-skill` prints it. */
const ROW = /<f p="[^"]*:(\d+)" rule="([^"]*)" sev="([^"]*)"/gu;
/** One file takes ripwire about 22 ms, so sixteen run at a time. */
const BATCH = 16;
const MISSING =
  "Run pnpm build to fetch the pinned ripwire. On a platform without a prebuilt ripwire, LEFTHOOK_EXCLUDE=ripwire git push skips this scan for one push, and CI scans the push anyway.";

const run = promisify(execFile);

/** The Markdown files git tracks in `repo`. */
const trackedMarkdown = (repo) =>
  execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: repo, encoding: "utf8" })
    .split("\0")
    .filter((file) => "" !== file);

/** What ripwire finds in the file at `path`, one line per finding, named by `shown`. A ripwire that stops without a report counts as a finding. */
const scanFile = async (binary, path, shown) => {
  try {
    await run(binary, ["security", `--scan-skill=${path}`], { maxBuffer: 16 * 1024 * 1024 });
    return [];
  } catch (error) {
    // Exit 1 is a warning and exit 2 a critical finding. Anything else is ripwire itself failing.
    const rows = [...(error.stdout ?? "").matchAll(ROW)];
    if (0 === rows.length) return [`${shown}: ripwire did not scan the file (exit ${error.code}): ${(error.stderr ?? "").trim()}`];
    return rows.map(([, line, rule, severity]) => `${shown}:${line}: ${rule} (${severity})`);
  }
};

/**
 * Scan Markdown files of `repo` with the vendored ripwire. Without `files` it scans every Markdown file git tracks,
 * except `test/fixtures/`. `findings` has one line per finding. `reason` is set when nothing could be scanned, which
 * fails the caller the same way.
 */
export async function scanMarkdown(repo, { binary = join(repo, "vendor", "ripwire", "ripwire"), files } = {}) {
  if (!existsSync(binary)) {
    return { findings: [], reason: `the vendored ripwire ${relative(repo, binary)} is missing. ${MISSING}` };
  }
  const pin = PIN.exec(readFileSync(join(repo, "scripts", "ensure-ripwire.mjs"), "utf8"))?.[1];
  const stamp = existsSync(join(dirname(binary), "VERSION")) ? readFileSync(join(dirname(binary), "VERSION"), "utf8").trim() : "";
  if (!pin || stamp !== pin) {
    return {
      findings: [],
      reason: `the vendored ripwire is stamped ${stamp || "not at all"}, not the pinned ${pin ?? "version"}. ${MISSING}`,
    };
  }
  // The inputs of the scanner's own tests hold unsafe text on purpose.
  const list = files ?? trackedMarkdown(repo).filter((file) => !file.startsWith("test/fixtures/"));
  const findings = [];
  for (let at = 0; at < list.length; at += BATCH) {
    const batch = list.slice(at, at + BATCH);
    const found = await Promise.all(batch.map((file) => scanFile(binary, resolve(repo, file), file)));
    found.forEach((lines) => findings.push(...lines));
  }
  return { findings, files: list.length };
}

if (import.meta.main) {
  const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const given = process.argv.slice(2);
  const { findings, reason, files } = await scanMarkdown(repo, { files: 0 < given.length ? given : undefined });
  if (reason) {
    console.error(`markdown scan: ${reason}`);
    process.exitCode = 1;
  } else if (0 < findings.length) {
    for (const finding of findings) console.error(finding);
    console.error(`ripwire found ${findings.length} finding(s) in ${files} Markdown file(s).`);
    process.exitCode = 1;
  } else {
    console.log(`ripwire found nothing in ${files} Markdown file(s).`);
  }
}
