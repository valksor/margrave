import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("mutation runner records test timeouts separately from assertion failures", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "margrave-mutation-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(dir, "fixture.mjs");
  const timeouts = path.join(dir, "timeouts");
  const run = (source: string) => {
    writeFileSync(fixture, source);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MARGRAVE_MUTATION_TIMEOUT_FILE: timeouts,
      __STRYKER_ACTIVE_MUTANT__: "fixture-mutant",
    };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, ["scripts/run-mutation-tests.mjs", fixture], {
      env,
      encoding: "utf8",
    });
  };
  const failure = run('import test from "node:test"; test("test timed out after 50ms", () => { throw Error("failure"); });');
  assert.equal(failure.status, 1);
  assert.equal(existsSync(timeouts), false);
  const timeout = run(
    'import test from "node:test"; test("stall", { timeout: 50 }, () => new Promise(resolve => setTimeout(resolve, 500)));',
  );
  assert.equal(timeout.status, 1);
  assert.deepEqual(JSON.parse(readFileSync(timeouts, "utf8")), { type: "timeout", mutant: "fixture-mutant", test: "stall" });
});

test("mutation runner lets concurrent tests clean up children after a failure", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "margrave-mutation-cleanup-"));
  const fixture = path.join(dir, "fixture.mjs");
  const pidFile = path.join(dir, "child.pid");
  const marker = path.join(dir, "cleaned");
  t.after(() => {
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch (error) {
        if ("ESRCH" !== (error as NodeJS.ErrnoException).code) throw error;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    fixture,
    `
    import test from "node:test";
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    test("parent", { concurrency: true }, async t => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      t.after(() => { child.kill(); writeFileSync(${JSON.stringify(marker)}, "done"); });
      await Promise.all([
        t.test("failure", () => { throw Error("intentional failure"); }),
        t.test("ongoing", () => new Promise(resolve => setTimeout(resolve, 300))),
      ]);
    });
  `,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run-mutation-tests.mjs", fixture], { env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(existsSync(marker), true);
});
