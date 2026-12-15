import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readdir, realpath, rmdir, stat as statPath, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { userInfo } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { home, MargraveError, sha256 } from "./store-files.ts";

export type Paths = { dir: string; socket: string; lock: string; endpoint: string; store: string };

function runtimeUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("local MCP requires a user ID");
  return uid;
}

export async function runtimePaths(): Promise<Paths> {
  const uid = runtimeUid();
  let existing = home();
  const missing: string[] = [];
  for (;;) {
    try {
      existing = await realpath(existing);
      break;
    } catch (error) {
      if ("ENOENT" !== (error as NodeJS.ErrnoException).code) throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const store = path.join(existing, ...missing);
  const endpoint = createHash("sha256").update(store).digest("hex");
  const dir = await runtimeDirectory(endpoint, uid);
  return { dir, socket: path.join(dir, "mcp.sock"), lock: path.join(dir, "process.db"), endpoint, store };
}

function runtimeCandidates(endpoint: string, uid: number): { root: string; privateDir: string; shortDir: string } {
  const root = path.join(userInfo().homedir, ".margrave-mcp");
  const prefix = endpoint.slice(0, 24);
  return { root, privateDir: path.join(root, prefix), shortDir: path.join("/tmp", `margrave-${uid}-${prefix}`) };
}

async function runtimeDirectory(endpoint: string, uid: number): Promise<string> {
  const { root, privateDir, shortDir: legacyDir } = runtimeCandidates(endpoint, uid);
  // Use the macOS Unix socket limit on both supported platforms.
  if (103 < Buffer.byteLength(path.join(privateDir, "mcp.sock"))) return legacyDir;
  try {
    if (!(await checkEntry(privateDir, "directory"))) {
      const legacy = await lstat(legacyDir).catch((error: NodeJS.ErrnoException) => {
        if ("ENOENT" !== error.code) throw error;
        return undefined;
      });
      if (legacy?.uid === uid && legacy.isDirectory() && 0 === (legacy.mode & 0o077)) return legacyDir;
    }
    await createPrivateDirectory(root);
    await createPrivateDirectory(privateDir);
    return privateDir;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ("EACCES" !== code && "EROFS" !== code) throw error;
    return legacyDir;
  }
}

export async function checkEntry(file: string, kind: "directory" | "socket" | "file"): Promise<boolean> {
  let stat;
  try {
    stat = await lstat(file);
  } catch (error) {
    if ("ENOENT" === (error as NodeJS.ErrnoException).code) return false;
    throw error;
  }
  const correctType = "directory" === kind ? stat.isDirectory() : "socket" === kind ? stat.isSocket() : stat.isFile();
  if (!correctType || stat.uid !== process.getuid?.() || 0 !== (stat.mode & 0o077) || ("file" === kind && 1 !== stat.nlink))
    throw new Error(`unsafe local MCP ${kind}: ${file}`);
  return true;
}

async function createPrivateDirectory(dir: string): Promise<void> {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ("EEXIST" !== (error as NodeJS.ErrnoException).code) throw error;
  }
  if (!(await checkEntry(dir, "directory"))) throw new Error(`missing local MCP directory: ${dir}`);
}

export async function prepareRuntime(p: Paths): Promise<void> {
  await createPrivateDirectory(p.dir);
  await checkEntry(p.lock, "file");
  await checkEntry(p.socket, "socket");
}

export async function createLock(p: Paths): Promise<DatabaseSync | null> {
  try {
    const file = await open(p.lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    await file.close();
  } catch (error) {
    if ("EEXIST" !== (error as NodeJS.ErrnoException).code) throw error;
  }
  await checkEntry(p.lock, "file");
  return tryRuntimeLock(p.lock);
}

function tryRuntimeLock(file: string): DatabaseSync | null {
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if (5 === (error as { errcode?: number }).errcode) return null;
    throw error;
  }
}

export async function connect(p: Paths): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(p.socket);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
  });
}

export function socketAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return "ENOENT" === code || "ECONNREFUSED" === code;
}

async function idleRuntime(p: Paths, locks: DatabaseSync[]): Promise<string[] | undefined> {
  if (!(await checkEntry(p.dir, "directory"))) return undefined;
  const entries = await readdir(p.dir);
  const files: string[] = [];
  const hasLock = await checkEntry(p.lock, "file");
  const hasSocket = await checkEntry(p.socket, "socket");
  if (hasLock) files.push(p.lock);
  if (hasSocket) files.push(p.socket);
  const known = new Set(files.map((file) => path.basename(file)));
  const removable = entries.every((entry) => known.has(entry));
  if (removable) {
    const permissions = constants.W_OK | constants.X_OK;
    await access(path.dirname(p.dir), permissions);
    if (0 < files.length) await access(p.dir, permissions);
  }
  if (hasLock) {
    const lock = tryRuntimeLock(p.lock);
    if (null === lock) throw new MargraveError("cannot prune while the local MCP backend holds its lock");
    locks.push(lock);
  }
  if (hasSocket) {
    const socket = await connect(p).catch((error: unknown) => {
      if (!socketAbsent(error)) throw error;
    });
    if (socket !== undefined) {
      socket.destroy();
      throw new MargraveError("cannot prune while the local MCP backend is listening");
    }
  }
  return removable ? files : undefined;
}

/** Both runtime locations must be idle before any store artifacts are removed. */
export async function pruneIdleRuntimes(store: string): Promise<number> {
  const uid = runtimeUid();
  const endpoint = sha256(store);
  const { root, privateDir, shortDir } = runtimeCandidates(endpoint, uid);
  const dirs = [];
  if (await checkEntry(root, "directory")) dirs.push(privateDir);
  if (await checkEntry(shortDir, "directory")) {
    const parent = await statPath(path.dirname(shortDir));
    if (0 !== parent.uid || 0 === (parent.mode & 0o1000)) throw new MargraveError("cannot prune an unsafe short MCP runtime parent");
    dirs.push(shortDir);
  }
  const locks: DatabaseSync[] = [];
  const runtimes: { dir: string; files: string[] }[] = [];
  try {
    for (const dir of dirs) {
      const files = await idleRuntime(
        { dir, socket: path.join(dir, "mcp.sock"), lock: path.join(dir, "process.db"), endpoint, store },
        locks,
      );
      if (files !== undefined) runtimes.push({ dir, files });
    }
  } finally {
    for (const lock of locks) lock.close();
  }
  // Closing the probes removes their SQLite journals before the offline runtime directories are deleted.
  for (const runtime of runtimes) {
    for (const file of runtime.files) await unlink(file);
    await rmdir(runtime.dir);
  }
  return runtimes.length;
}
