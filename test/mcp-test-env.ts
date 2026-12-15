import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";
import { sleep, STARTUP_LIMIT_MS, stdioTestEnv } from "./helpers.ts";

let accountHome: string | undefined;

/** Give stdio backend tests an account home short enough to hold Unix sockets. */
export function mcpTestAccountHome(): string {
  accountHome ??= mkdtempSync("/tmp/mg-account-");
  return accountHome;
}

after(async () => {
  const dir = accountHome;
  if (dir === undefined) return;
  const root = path.join(dir, ".margrave-mcp");
  const endpoints = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if ("ENOENT" !== error.code) throw error;
    return [];
  });
  const deadline = Date.now() + STARTUP_LIMIT_MS;
  for (const endpoint of endpoints) {
    const file = path.join(root, endpoint, "process.db");
    if (!(await stat(file).catch(() => undefined))?.isFile()) continue;
    const lock = new DatabaseSync(file, { timeout: 0 });
    try {
      for (;;) {
        try {
          lock.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if (5 !== (error as { errcode?: number }).errcode) throw error;
          assert.ok(Date.now() < deadline, "MCP test backend still holds its process lock");
          await sleep(25);
        }
      }
    } finally {
      lock.close();
    }
  }
  await rm(dir, { recursive: true, force: true });
});

export function mcpTestEnv(env: Record<string, string>): Record<string, string> {
  const preload = new URL("./isolate-mcp-runtime.mjs", import.meta.url).href;
  return stdioTestEnv({
    ...env,
    NODE_OPTIONS: [env["NODE_OPTIONS"], `--import=${preload}`].filter(Boolean).join(" "),
    TEST_MARGRAVE_ACCOUNT_HOME: mcpTestAccountHome(),
  });
}
