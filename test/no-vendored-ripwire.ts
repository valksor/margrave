// Preload for every test process (`node --import`). Tests never run the real vendored ripwire: a developer's
// vendor/ripwire must not change what they check, and CI never builds vendor/. This module takes the place of
// src/safety-runner.ts wherever it is imported. Its default ripwire is the `ripwire` that comes first on PATH,
// which is how a test names its stand-in, and a path that does not exist when PATH holds none. An explicit
// `vendored` is used as given.
// The `test` script loads it in-process, and `runCli` (test/helpers.ts) loads it in every spawned CLI.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { runRipwire as realRun, VENDORED_RIPWIRE } from "../src/safety-runner.ts";

export * from "../src/safety-runner.ts";

const NONE = path.join(tmpdir(), "mg-no-vendored-ripwire", "ripwire");

/** The `ripwire` that comes first on PATH, or a path that does not exist. */
function onPath(): string {
  for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
    const bin = path.join(dir, "ripwire");
    if ("" !== dir && existsSync(bin)) return bin;
  }
  return NONE;
}

/** `vendored` as given, or for the default the stand-in that comes first on PATH. */
export const runRipwire = (dir: string, vendored: string = VENDORED_RIPWIRE): ReturnType<typeof realRun> =>
  realRun(dir, vendored === VENDORED_RIPWIRE ? onPath() : vendored);

const REAL = new URL("../src/safety-runner.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url === REAL ? { ...resolved, url: import.meta.url } : resolved;
  },
});
