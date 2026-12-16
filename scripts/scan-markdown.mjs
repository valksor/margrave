import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { filesAt } from "./files-at.mjs";

/**
 * `node scripts/scan-markdown.mjs [--at <commit>] [file …]` runs the vendored ripwire over the files agents read and
 * fails on any finding, a warning or a critical one: injected instructions, exfiltration commands, and frontmatter
 * overrides. CI runs it on the checked-out tree; the pre-push hook runs it on the commits being pushed. With no file it
 * takes every Markdown file git tracks, plus `.mcp.json` and `.cursorrules`, except `test/fixtures/`, which holds the
 * inputs of the scanner's own tests.
 *
 * It fails closed. Without the pinned vendored binary nothing is scanned and it fails. A file that is not UTF-8 text
 * fails too, because ripwire reads such a file as clean without scanning it. It uses Node built-ins only, and git by
 * argument array.
 */

/** Where `scripts/ensure-ripwire.mjs` writes the version it pins. */
const PIN = /const VERSION = "(\d+\.\d+\.\d+)"/u;
/** One ripwire row, as `security --scan-skill` prints it. */
const ROW = /<f p="[^"]*:(\d+)" rule="([^"]*)" sev="([^"]*)"/gu;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
/** One file takes ripwire about 22 ms, so sixteen run at a time. */
const BATCH = 16;
const LIMIT = 64 * 1024 * 1024;
const MISSING =
  "Run pnpm build to fetch the pinned ripwire. On a platform without a prebuilt ripwire, LEFTHOOK_EXCLUDE=push git push skips the checks for one push, and CI checks the push anyway.";
const DECODER = new TextDecoder("utf-8", { fatal: true });

const run = promisify(execFile);
/** A git call on the repository. One that fails is reported by the caller, without git's own error line. */
const git = (repo, args) => execFileSync("git", args, { cwd: repo, maxBuffer: LIMIT, stdio: ["ignore", "pipe", "ignore"] });

/** The files agents read: Markdown in any of its extensions, and the two agent configuration files. */
const isAgentFile = (file) => /\.(?:mdx?|mdc)$/u.test(file) || /(?:^|\/)\.(?:mcp\.json|cursorrules)$/u.test(file);
/** Ripwire reads a file that is not UTF-8 text as clean without scanning it. */
const isPlainText = (bytes) => {
  if (bytes.includes(0)) return false;
  try {
    DECODER.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** What ripwire finds in the file at `path`, one line per finding, named by `shown`. A ripwire that stops without a report counts as a finding. */
const scanFile = async (binary, path, shown) => {
  try {
    await run(binary, ["security", `--scan-skill=${path}`], { maxBuffer: LIMIT });
    return [];
  } catch (error) {
    // Exit 1 is a warning and exit 2 a critical finding. Anything else is ripwire itself failing.
    const rows = [...(error.stdout ?? "").matchAll(ROW)];
    if (0 === rows.length) {
      return [`${shown}: ripwire did not scan the file (exit ${error.code ?? error.signal}): ${(error.stderr ?? "").trim()}`];
    }
    return rows.map(([, line, rule, severity]) => `${shown}:${line}: ${rule} (${severity})`);
  }
};

/** The agent files a commit touched, as its first parent did not hold them. */
const touchedFiles = (repo, commit) =>
  git(repo, ["diff-tree", "--root", "-m", "--first-parent", "-r", "--name-only", "-z", "--no-commit-id", commit])
    .toString("utf8")
    .split("\0")
    .filter((file) => "" !== file && isAgentFile(file) && !file.startsWith("test/fixtures/"));

/**
 * Scan the files agents read in `repo` with the vendored ripwire. Without `files` it scans every such file git tracks,
 * except `test/fixtures/`. With `at`, a commit, it scans what that commit holds instead of the working tree, and with
 * `touched` only the files that commit touched. `label` names the commit in each finding. `findings` has one line per
 * finding. `reason` is set when nothing could be scanned, which fails the caller the same way.
 */
export async function scanMarkdown(repo, { binary = join(repo, "vendor", "ripwire", "ripwire"), files, at, touched, label } = {}) {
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
  // Only a full commit name goes on to the other git calls.
  const commit = at
    ? git(repo, ["rev-parse", "--verify", "--end-of-options", `${at}^{commit}`])
        .toString("utf8")
        .trim()
    : undefined;
  if (commit && !COMMIT.test(commit)) throw new Error(`${at} is not a commit`);

  // The inputs of the scanner's own tests hold unsafe text on purpose.
  const list =
    files ??
    (commit && touched
      ? touchedFiles(repo, commit)
      : git(repo, commit ? ["ls-tree", "-r", "--name-only", "-z", commit] : ["ls-files", "-z"])
          .toString("utf8")
          .split("\0")
    ).filter((file) => "" !== file && isAgentFile(file) && !file.startsWith("test/fixtures/"));
  const findings = [];
  // What a commit holds is read with one git call and written out for ripwire.
  const held = commit ? filesAt(repo, commit, list) : undefined;
  const folder = commit && 0 < list.length ? mkdtempSync(join(tmpdir(), "margrave-scan-")) : undefined;
  try {
    for (let start = 0; start < list.length; start += BATCH) {
      const batch = list.slice(start, start + BATCH);
      const found = await Promise.all(
        batch.map((file, index) => {
          const shown = label ? `${file} in ${label}` : file;
          const path = commit ? join(folder, `${start + index}-${basename(file)}`) : resolve(repo, file);
          const bytes = held ? held[start + index] : readFileSync(path);
          if (!isPlainText(bytes)) return [`${shown}: the file is not UTF-8 text, so ripwire cannot scan it`];
          if (held) writeFileSync(path, bytes);
          return scanFile(binary, path, shown);
        }),
      );
      found.forEach((lines) => findings.push(...lines));
    }
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
  return { findings, files: list.length };
}

/** `scanMarkdown` as lines to print, and whether the scan passed. */
export async function scanReport(repo, options) {
  const { findings, reason, files } = await scanMarkdown(repo, options);
  if (reason) return { lines: [`markdown scan: ${reason}`], ok: false };
  if (0 < findings.length) {
    return { lines: [...findings, `markdown scan: ${findings.length} finding(s) in ${files} file(s).`], ok: false };
  }
  return { lines: [`markdown scan: nothing found in ${files} file(s).`], ok: true };
}

if (import.meta.main) {
  try {
    const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    const args = process.argv.slice(2);
    const flag = args.indexOf("--at");
    const at = 0 <= flag ? args[flag + 1] : undefined;
    if (0 <= flag && !at) throw new Error("usage: node scripts/scan-markdown.mjs [--at <commit>] [file …]");
    const given = 0 <= flag ? args.filter((_, index) => index !== flag && index !== flag + 1) : args;
    const report = await scanReport(repo, { files: 0 < given.length ? given : undefined, at });
    for (const line of report.lines) console[report.ok ? "log" : "error"](line);
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`markdown scan: ${error.message}`);
    process.exitCode = 1;
  }
}
