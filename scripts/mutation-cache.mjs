import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const INPUT_FILES = [
  "examples/hosted-mcp.mjs",
  "package.json",
  "pnpm-lock.yaml",
  "scripts/ensure-ripwire.mjs",
  "scripts/run-backend-mutation.mjs",
  "scripts/run-mutation-tests.mjs",
];

// Stryker 10.1.1 discovers config files in this order (SUPPORTED_CONFIG_FILE_NAMES); re-check on upgrade.
const CONFIG_FILES = ["", "."].flatMap((prefix) =>
  [".conf", ".config"].flatMap((suffix) => ["json", "js", "mjs", "cjs"].map((extension) => `${prefix}stryker${suffix}.${extension}`)),
);

export function testInputsFingerprint(command, overrides, root = process.cwd()) {
  const hash = createHash("sha256");
  for (const part of [command, JSON.stringify(overrides), process.version]) {
    hash.update(part);
    hash.update("\0");
  }
  for (const file of inputFiles(root)) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function mutationCacheDecision({ command, overrides, stampFile, incrementalFile, root = process.cwd() }) {
  const fingerprint = testInputsFingerprint(command, overrides, root);
  return { fingerprint, force: readStamp(stampFile) !== fingerprint || !isUsableReport(incrementalFile) };
}

export function prepareMutationRun({ command, overrides, stampFile, incrementalFile, root = process.cwd() }) {
  const { fingerprint, force } = mutationCacheDecision({ command, overrides, stampFile, incrementalFile, root });
  rmSync(stampFile, { force: true });
  if (force) rmSync(incrementalFile, { force: true });
  return { fingerprint, force };
}

export function mutationRunPassed(mutants, failures, allowEmpty = false) {
  return "" === failures && (allowEmpty || 0 < mutants.length) && mutants.every((mutant) => "Killed" === mutant.status);
}

export function readStamp(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if ("ENOENT" === error.code) return undefined;
    throw error;
  }
}

// Mirrors what Stryker 10.1.1's readIncrementalReport and incremental differ dereference,
// so a parseable but malformed report is treated as unusable and never read by Stryker.
// Stryker's writer always emits testFiles (the command runner writes a "" entry), so requiring it
// fails safe: a report that lacks it forces a full run instead of reaching Stryker's differ.
const isObject = (value) => "object" === typeof value && null !== value;
const hasLocation = (item) => isObject(item) && isObject(item.location) && isObject(item.location.start) && isObject(item.location.end);
const hasTestLocation = (test) =>
  test.location === undefined || null === test.location || (isObject(test.location) && isObject(test.location.start));
const hasEntries = (section, check) => isObject(section) && Object.values(section).every((entry) => isObject(entry) && check(entry));

export function isUsableReport(file) {
  let report;
  try {
    report = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ("ENOENT" === error.code || error instanceof SyntaxError) return false;
    throw error;
  }
  return (
    isObject(report) &&
    hasEntries(
      report.files,
      (entry) => "string" === typeof entry.source && Array.isArray(entry.mutants) && entry.mutants.every(hasLocation),
    ) &&
    hasEntries(
      report.testFiles,
      (entry) => Array.isArray(entry.tests) && entry.tests.every((test) => isObject(test) && hasTestLocation(test)),
    )
  );
}

function inputFiles(root) {
  const configs = CONFIG_FILES.filter((file) => existsSync(join(root, file)));
  const inputs = ["src", "test"]
    .flatMap((dir) => readdirSync(join(root, dir), { recursive: true, withFileTypes: true }))
    .filter((entry) => ".DS_Store" !== entry.name)
    .filter(
      (entry) =>
        entry.isFile() ||
        (entry.isSymbolicLink() && true === statSync(join(entry.parentPath, entry.name), { throwIfNoEntry: false })?.isFile()),
    )
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
  return [...INPUT_FILES, ...configs, ...inputs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
