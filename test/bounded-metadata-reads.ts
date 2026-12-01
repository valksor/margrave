import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const originalOpen = fs.open;
fs.open = async (...args: Parameters<typeof fs.open>) => {
  const handle = await originalOpen(...args);
  const [file, flags] = args;
  if (
    "string" === typeof file &&
    "r" === flags &&
    "directories.tar" === path.basename(file) &&
    path.basename(path.dirname(file)).startsWith(".margrave-upgrade-tmp-")
  ) {
    const originalRead = handle.read.bind(handle);
    let previous: number | bigint | undefined;
    handle.read = (...readArgs: unknown[]) => {
      const [, , length, position] = readArgs;
      if (("number" === typeof position || "bigint" === typeof position) && "number" === typeof length && 0 < length) {
        assert.ok(previous === undefined || position > previous, "metadata archive read positions must strictly increase");
        previous = position;
      }
      return Reflect.apply(originalRead, handle, readArgs) as ReturnType<typeof originalRead>;
    };
  }
  return handle;
};
syncBuiltinESMExports();
