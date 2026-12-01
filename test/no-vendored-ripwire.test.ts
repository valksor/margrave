import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { PINNED_RIPWIRE, runRipwire } from "../src/safety-runner.ts";
import { runRipwire as standInFor } from "./no-vendored-ripwire.ts";

import { calls, fakeRipwire, runCli, scanDir, skillMd, standIn, stamp, tmp, withPath } from "./helpers.ts";

// These prove that the preload (test/no-vendored-ripwire.ts) is active, in a developer checkout with vendor/ as
// much as in CI, which never builds vendor/. Without it a developer's real vendored ripwire would run the scans.

test("in this process, src/safety-runner.ts is the preload, whose default ripwire is the stand-in on PATH", async () => {
  assert.equal(runRipwire, standInFor);
  const onPath = await stamp(await standIn("from-double"));
  const r = await withPath(path.dirname(onPath), () => runRipwire("/nonexistent"));
  assert.deepEqual(r, { code: 3, stdout: "", stderr: "from-double\n", missing: false, version: PINNED_RIPWIRE });
  assert.deepEqual(await calls(onPath), ["security --scan-skills=/nonexistent"]);
});

test("runCli children scan with the stand-in on PATH, not with the real vendored ripwire", async () => {
  const dir = await scanDir({ "a/SKILL.md": skillMd("a", "a skill", "FAKE-CRIT FAKE:rule\n") });
  const r = await runCli(["install", dir], { home: await tmp("mg-home-"), fakeBin: await fakeRipwire() });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /refused:/u);
  // Only the fake reports the marker line as this rule.
  assert.match(r.stderr, /by rule: +FAKE:rule 1/u);
});
