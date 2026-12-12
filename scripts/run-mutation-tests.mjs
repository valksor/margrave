import { resolve } from "node:path";
import { appendFileSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  options: {
    "test-name-pattern": { type: "string" },
    "test-timeout": { type: "string" },
    "test-force-exit": { type: "boolean" },
    import: { type: "string", multiple: true },
  },
  allowPositionals: true,
  strict: true,
});

if (0 === positionals.length) throw new Error("At least one test file is required");

run({
  files: positionals.map((file) => resolve(file)),
  concurrency: 1,
  isolation: "process",
  testNamePatterns: values["test-name-pattern"],
  timeout: values["test-timeout"] === undefined ? undefined : Number(values["test-timeout"]),
  forceExit: values["test-force-exit"],
  execArgv: [
    ...process.execArgv,
    "--import",
    "./test/isolate-store.ts",
    "--import",
    "./test/no-vendored-ripwire.ts",
    ...(values.import ?? []).flatMap((value) => ["--import", value]),
  ],
})
  .on("test:fail", (event) => {
    if ("testTimeoutFailure" === event.details?.error?.failureType && process.env.MARGRAVE_MUTATION_TIMEOUT_FILE)
      appendFileSync(
        process.env.MARGRAVE_MUTATION_TIMEOUT_FILE,
        `${JSON.stringify({ type: "timeout", mutant: process.env["__STRYKER_ACTIVE_MUTANT__"] ?? null, test: event.name })}\n`,
      );
    process.exitCode = 1;
  })
  .compose(spec)
  .pipe(process.stdout);
