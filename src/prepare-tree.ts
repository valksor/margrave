import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { READ_NO_FOLLOW } from "./skill-files.ts";
import { MargraveError } from "./store-files.ts";

export interface TreeEntry {
  mode: number;
  digest: string | null;
}

function checkOwner(file: string, stat: Stats, uid: number, stickyParent = false): void {
  const isStickyRoot = stickyParent && 0 === stat.uid && 0 !== (stat.mode & 0o1000);
  if ((stat.uid !== uid && 0 !== stat.uid) || (0 !== (stat.mode & 0o022) && !isStickyRoot)) {
    throw new MargraveError(`prepare requires a path under your control: ${file}`);
  }
}

export async function controlledDirectory(directory: string, uid: number): Promise<string> {
  if (!(await lstat(directory)).isDirectory()) throw new MargraveError(`prepare requires a regular directory: ${directory}`);
  const canonical = await realpath(directory);
  checkOwner(canonical, await lstat(canonical), uid);
  let current = canonical;
  do {
    current = path.dirname(current);
    checkOwner(current, await lstat(current), uid, true);
  } while (path.dirname(current) !== current);
  return canonical;
}

async function digestFile(file: string, original: Stats, copy?: string): Promise<string> {
  const input = await open(file, READ_NO_FOLLOW);
  try {
    const stat = await input.stat();
    if (
      !stat.isFile() ||
      stat.dev !== original.dev ||
      stat.ino !== original.ino ||
      stat.mode !== original.mode ||
      stat.uid !== original.uid
    ) {
      throw new MargraveError(`prepare found a file that changed: ${file}`);
    }
    const hash = createHash("sha256");
    const output = copy === undefined ? undefined : await open(copy, "wx", 0o600);
    try {
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        const bytes = chunk as Buffer;
        hash.update(bytes);
        await output?.writeFile(bytes);
      }
      await output?.chmod(stat.mode & 0o777);
      return hash.digest("hex");
    } finally {
      await output?.close();
    }
  } finally {
    await input.close();
  }
}

export async function inventoryTree(
  root: string,
  uid: number,
  copy?: { root: string; directories: string[] },
): Promise<Map<string, TreeEntry>> {
  const entries = new Map<string, TreeEntry>();
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative);
    const stat = await lstat(file);
    const directory = stat.isDirectory();
    if (!directory && !stat.isFile()) throw new MargraveError(`prepare requires regular files and directories: ${file}`);
    checkOwner(file, stat, uid);
    if (0 !== (stat.mode & 0o7000)) throw new MargraveError(`prepare cannot copy special permission bits: ${file}`);
    const mode = stat.mode & 0o777;
    const destination = copy === undefined ? undefined : path.join(copy.root, relative);
    if (directory) {
      entries.set(relative, { mode, digest: null });
      if (destination !== undefined) {
        await mkdir(destination, { mode: 0o700 });
        copy!.directories.push(destination);
      }
      for (const name of (await readdir(file)).sort()) await visit(path.join(relative, name));
      if (destination !== undefined) await chmod(destination, mode);
    } else {
      entries.set(relative, { mode, digest: await digestFile(file, stat, destination) });
    }
  }
  await visit("");
  return entries;
}
