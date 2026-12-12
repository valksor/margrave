import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("backend mutation runner cleans up its own container and records Docker failures", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "margrave-backend-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const docker = path.join(dir, "docker");
  const log = path.join(dir, "calls");
  const failures = path.join(dir, "failures");
  writeFileSync(
    docker,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_LOG"\ncase "$1" in\n  ps) if [ "$DOCKER_EXISTING" = 1 ]; then echo fixture-id; fi ;;\n  rm) exit "${DOCKER_REMOVE_STATUS:-0}" ;;\n  run) exit "${DOCKER_RUN_STATUS:-0}" ;;\nesac\n',
    { mode: 0o755 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH ?? ""}`,
    DOCKER_LOG: log,
    DOCKER_EXISTING: "1",
    MARGRAVE_MUTATION_CONTAINER: "margrave-mutation-fixture",
    MARGRAVE_MUTATION_ROOT: dir,
    MARGRAVE_MUTATION_NVM: path.join(dir, "nvm.sh"),
    MARGRAVE_MUTATION_BACKEND_IMAGE: "fixture-image",
    MARGRAVE_MUTATION_TIMEOUT_FILE: failures,
  };
  delete env.NODE_TEST_CONTEXT;
  const run = (extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, ["scripts/run-backend-mutation.mjs"], { env: { ...env, ...extra }, encoding: "utf8" });
  writeFileSync(failures, "");
  assert.equal(run().status, 0);
  assert.equal(readFileSync(failures, "utf8"), "");
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /rm --force margrave-mutation-fixture/u);
  assert.match(calls, /--network=none/u);
  assert.match(calls, /readonly/u);
  assert.equal(run({ DOCKER_RUN_STATUS: "125" }).status, 125);
  assert.deepEqual(JSON.parse(readFileSync(failures, "utf8")), { type: "infrastructure", mutant: null });
  assert.equal(run({ DOCKER_REMOVE_STATUS: "1" }).status, 1);
  assert.equal(readFileSync(failures, "utf8").trim().split("\n").length, 2);
});
