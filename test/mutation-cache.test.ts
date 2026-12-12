import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import {
  isUsableReport,
  mutationCacheDecision,
  mutationRunPassed,
  prepareMutationRun,
  readStamp,
  testInputsFingerprint,
} from "../scripts/mutation-cache.mjs";

// Spec pin: every file the fingerprint must cover, including the repo's config file. Keep it in step
// with the production INPUT_FILES list; the per-file test below fails if either list drifts.
const INPUT_FILES = [
  "examples/hosted-mcp.mjs",
  "package.json",
  "pnpm-lock.yaml",
  "scripts/ensure-ripwire.mjs",
  "scripts/run-backend-mutation.mjs",
  "scripts/run-mutation-tests.mjs",
  "stryker.config.json",
];

const CONFIG_FILE_NAMES = [
  "stryker.conf.json",
  "stryker.conf.js",
  "stryker.conf.mjs",
  "stryker.conf.cjs",
  "stryker.config.json",
  "stryker.config.js",
  "stryker.config.mjs",
  "stryker.config.cjs",
  ".stryker.conf.json",
  ".stryker.conf.js",
  ".stryker.conf.mjs",
  ".stryker.conf.cjs",
  ".stryker.config.json",
  ".stryker.config.js",
  ".stryker.config.mjs",
  ".stryker.config.cjs",
];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "margrave-mutation-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of INPUT_FILES) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), `content of ${file}\n`);
  }
  mkdirSync(join(root, "test", "fixtures"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "elsewhere"), { recursive: true });
  writeFileSync(join(root, "test", "a.test.ts"), "one\n");
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "outside.ts"), "outside\n");
  symlinkSync(join("..", "outside.ts"), join(root, "test", "linked.ts"));
  symlinkSync(join("..", "elsewhere"), join(root, "test", "dir-link"));
  symlinkSync(join("..", "does-not-exist.ts"), join(root, "test", "dangling.ts"));
  return root;
}

test("the test-input fingerprint is deterministic for the same inputs", (t) => {
  const root = fixture(t);
  assert.equal(testInputsFingerprint("cmd", {}, root), testInputsFingerprint("cmd", {}, root));
});

test("the mutation gate rejects recorded test failures even when every mutant is killed", () => {
  const killed = [{ status: "Killed" }];
  assert.equal(mutationRunPassed(killed, ""), true);
  assert.equal(mutationRunPassed(killed, "timeout\n"), false);
  assert.equal(mutationRunPassed(killed, "infrastructure\n"), false);
  assert.equal(mutationRunPassed([{ status: "Survived" }], ""), false);
  assert.equal(mutationRunPassed([], ""), false);
  assert.equal(mutationRunPassed([], "", true), true);
  assert.equal(mutationRunPassed([], "timeout\n", true), false);
});

test("the fingerprint changes when a test file changes by one byte", (t) => {
  const root = fixture(t);
  const before = testInputsFingerprint("cmd", {}, root);
  writeFileSync(join(root, "test", "a.test.ts"), "one\nx");
  assert.notEqual(testInputsFingerprint("cmd", {}, root), before);
});

test("the fingerprint follows symlinked test inputs", (t) => {
  const root = fixture(t);
  const before = testInputsFingerprint("cmd", {}, root);
  writeFileSync(join(root, "outside.ts"), "changed\n");
  assert.notEqual(testInputsFingerprint("cmd", {}, root), before);
});

test("the fingerprint covers every input file", (t) => {
  for (const file of INPUT_FILES) {
    const root = fixture(t);
    const before = testInputsFingerprint("cmd", {}, root);
    writeFileSync(join(root, file), "changed\n");
    assert.notEqual(testInputsFingerprint("cmd", {}, root), before, file);
  }
});

test("the fingerprint covers every config filename Stryker discovers", (t) => {
  for (const name of CONFIG_FILE_NAMES) {
    const root = fixture(t);
    const before = testInputsFingerprint("cmd", {}, root);
    writeFileSync(join(root, name), "{}");
    assert.notEqual(testInputsFingerprint("cmd", {}, root), before, name);
  }
});

test("Finder metadata under test is not a test input", (t) => {
  const root = fixture(t);
  const before = testInputsFingerprint("cmd", {}, root);
  writeFileSync(join(root, "test", "fixtures", ".DS_Store"), "junk");
  assert.equal(testInputsFingerprint("cmd", {}, root), before);
});

test("the fingerprint changes when a source dependency changes", (t) => {
  const root = fixture(t);
  const stampFile = join(root, "target.stamp");
  const incrementalFile = join(root, "target.incremental");
  const input = { command: "cmd", overrides: {}, stampFile, incrementalFile, root };
  const before = testInputsFingerprint("cmd", {}, root);
  writeFileSync(stampFile, before);
  writeFileSync(incrementalFile, '{"files":{},"testFiles":{}}');
  assert.equal(mutationCacheDecision(input).force, false);
  writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
  assert.notEqual(testInputsFingerprint("cmd", {}, root), before);
  assert.equal(mutationCacheDecision(input).force, true);
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  assert.equal(mutationCacheDecision(input).force, false);
  mkdirSync(join(root, "src", "nested"));
  writeFileSync(join(root, "src", "nested", "b.ts"), "export const b = 1;\n");
  assert.equal(mutationCacheDecision(input).force, true);
});

test("the fingerprint covers the command and the target overrides", (t) => {
  const root = fixture(t);
  const before = testInputsFingerprint("cmd", {}, root);
  assert.notEqual(testInputsFingerprint("cmd --test-timeout=1", {}, root), before);
  assert.notEqual(testInputsFingerprint("cmd", { timeoutMS: 1 }, root), before);
  assert.notEqual(testInputsFingerprint("cmd", { imageId: "first" }, root), testInputsFingerprint("cmd", { imageId: "second" }, root));
});

test("readStamp returns undefined for a missing file and the trimmed value otherwise", (t) => {
  const root = fixture(t);
  assert.equal(readStamp(join(root, "missing.stamp")), undefined);
  writeFileSync(join(root, "b.stamp"), " abc \n");
  assert.equal(readStamp(join(root, "b.stamp")), "abc");
  assert.throws(() => readStamp(join(root, "test")));
});

test("mutationCacheDecision forces a full run unless the stamp matches and the report is usable", (t) => {
  const root = fixture(t);
  const stampFile = join(root, "target.stamp");
  const incrementalFile = join(root, "target.incremental");
  const input = { command: "cmd", overrides: {}, stampFile, incrementalFile, root };
  const fingerprint = testInputsFingerprint("cmd", {}, root);
  writeFileSync(incrementalFile, '{"files":{},"testFiles":{}}');
  writeFileSync(stampFile, fingerprint);
  assert.deepEqual(mutationCacheDecision(input), { fingerprint, force: false });
  writeFileSync(stampFile, "stale");
  assert.equal(mutationCacheDecision(input).force, true);
  writeFileSync(stampFile, fingerprint);
  writeFileSync(incrementalFile, '{"files":');
  assert.equal(mutationCacheDecision(input).force, true);
  writeFileSync(incrementalFile, '{"files":{},"testFiles":{}}');
  rmSync(stampFile);
  assert.equal(mutationCacheDecision(input).force, true);
});

test("prepareMutationRun removes the stamp and keeps a usable report", (t) => {
  const root = fixture(t);
  const stampFile = join(root, "target.stamp");
  const incrementalFile = join(root, "target.incremental");
  const input = { command: "cmd", overrides: {}, stampFile, incrementalFile, root };
  const fingerprint = testInputsFingerprint("cmd", {}, root);
  writeFileSync(incrementalFile, '{"files":{},"testFiles":{}}');
  writeFileSync(stampFile, fingerprint);
  assert.deepEqual(prepareMutationRun(input), { fingerprint, force: false });
  assert.equal(existsSync(stampFile), false);
  assert.equal(existsSync(incrementalFile), true);
});

test("prepareMutationRun removes the stamp and an unusable report", (t) => {
  const root = fixture(t);
  const stampFile = join(root, "target.stamp");
  const incrementalFile = join(root, "target.incremental");
  const input = { command: "cmd", overrides: {}, stampFile, incrementalFile, root };
  const fingerprint = testInputsFingerprint("cmd", {}, root);
  writeFileSync(incrementalFile, '{"files":');
  writeFileSync(stampFile, fingerprint);
  assert.deepEqual(prepareMutationRun(input), { fingerprint, force: true });
  assert.equal(existsSync(stampFile), false);
  assert.equal(existsSync(incrementalFile), false);
});

test("prepareMutationRun forces a full run on a fresh checkout without creating files", (t) => {
  const root = fixture(t);
  const stampFile = join(root, "target.stamp");
  const incrementalFile = join(root, "target.incremental");
  const result = prepareMutationRun({ command: "cmd", overrides: {}, stampFile, incrementalFile, root });
  assert.equal(result.force, true);
  assert.equal(existsSync(stampFile), false);
  assert.equal(existsSync(incrementalFile), false);
});

test("isUsableReport rejects a missing or truncated report", (t) => {
  const root = fixture(t);
  assert.equal(isUsableReport(join(root, "missing.json")), false);
  writeFileSync(join(root, "truncated.json"), '{"files":');
  assert.equal(isUsableReport(join(root, "truncated.json")), false);
});

test("isUsableReport rejects parseable reports Stryker would throw on", (t) => {
  const root = fixture(t);
  const cases: [string, string][] = [
    ["null.json", "null"],
    ["no-files.json", "{}"],
    ["null-files.json", '{"files":null}'],
    ["no-source.json", '{"files":{"a.ts":{"mutants":[]}}}'],
    ["no-mutants.json", '{"files":{"a.ts":{"source":"x"}}}'],
    ["bad-mutant.json", '{"files":{"a.ts":{"source":"x","mutants":[{}]}}}'],
    ["no-location.json", '{"files":{"a.ts":{"source":"x","mutants":[{"location":null}]}}}'],
    ["no-location-start.json", '{"files":{"a.ts":{"source":"x","mutants":[{"location":{"end":{"line":1,"column":0}}}]}}}'],
    ["no-location-end.json", '{"files":{"a.ts":{"source":"x","mutants":[{"location":{"start":{"line":1,"column":0}}}]}}}'],
    ["null-location-end.json", '{"files":{"a.ts":{"source":"x","mutants":[{"location":{"start":{"line":1,"column":0},"end":null}}]}}}'],
    ["test-location-no-start.json", '{"files":{},"testFiles":{"a.test.ts":{"tests":[{"location":{}}]}}}'],
    ["test-location-null-start.json", '{"files":{},"testFiles":{"a.test.ts":{"tests":[{"location":{"start":null}}]}}}'],
    ["bad-test-files.json", '{"files":{},"testFiles":null}'],
    ["no-test-files.json", '{"files":{}}'],
    ["no-tests.json", '{"files":{},"testFiles":{"a.test.ts":{}}}'],
  ];
  for (const [name, report] of cases) {
    writeFileSync(join(root, name), report);
    assert.equal(isUsableReport(join(root, name)), false, name);
  }
});

test("isUsableReport accepts an empty or populated report", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "empty.json"), '{"files":{},"testFiles":{}}');
  assert.equal(isUsableReport(join(root, "empty.json")), true);
  const start = { line: 1, column: 0 };
  const populated = {
    files: { "a.ts": { source: "x", mutants: [{ location: { start, end: start } }] } },
    testFiles: { "a.test.ts": { tests: [{ location: null }] } },
  };
  writeFileSync(join(root, "populated.json"), JSON.stringify(populated));
  assert.equal(isUsableReport(join(root, "populated.json")), true);
});
