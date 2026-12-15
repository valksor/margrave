import { readdir, readFile, realpath, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { catalogSources, openCatalogReadOptional, writerLock } from "./catalog.ts";
import { pruneIdleRuntimes } from "./mcp-runtime.ts";
import { isInside } from "./scan.ts";
import { assertStagesIdle } from "./source-files.ts";
import { sanitizeId } from "./source-git.ts";
import { home, lstatOrMissing, MargraveError, publishedMarker, SNAPSHOT_KEY } from "./store-files.ts";

async function directoryEntries(dir: string) {
  const info = await lstatOrMissing(dir);
  if (null === info) return [];
  if (!info.isDirectory()) throw new MargraveError(`cannot prune an unsafe store directory: ${dir}`);
  return readdir(dir, { withFileTypes: true });
}

async function assertPublished(store: string): Promise<void> {
  const marker = await lstatOrMissing(publishedMarker());
  if (null !== marker && (!marker.isFile() || "published\n" !== (await readFile(publishedMarker(), "utf8"))))
    throw new MargraveError("cannot prune an incomplete catalog publication");
  if (0 < (await directoryEntries(path.join(store, "restore-pending"))).length)
    throw new MargraveError("cannot prune an incomplete lock restore");
}

async function snapshotCandidates(store: string): Promise<Map<string, string[]>> {
  const snapshots = path.join(store, "snapshots");
  const bySource = new Map<string, string[]>();
  for (const entry of await directoryEntries(snapshots)) {
    if (!entry.isDirectory() || sanitizeId(entry.name) !== entry.name) continue;
    const dir = path.join(snapshots, entry.name);
    const candidates = (await directoryEntries(dir))
      .filter((child) => child.isDirectory() && SNAPSHOT_KEY.test(child.name))
      .map((child) => path.join(dir, child.name));
    if (0 < candidates.length) bySource.set(dir, candidates);
  }
  return bySource;
}

async function snapshotIdentity(dir: string): Promise<string> {
  const { dev, ino } = await stat(dir, { bigint: true });
  return `${dev}:${ino}`;
}

async function localRealpath(dir: string): Promise<string> {
  return realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if ("ENOENT" !== error.code) throw error;
    return dir;
  });
}

async function referencedSnapshots(store: string, hasCandidates: boolean) {
  const db = await openCatalogReadOptional();
  if (null === db) {
    if (hasCandidates) throw new MargraveError("cannot prune snapshots without a current catalog. Restore the complete store backup");
    return { git: new Set<string>(), local: [] as string[] };
  }
  try {
    if (db.prepare("SELECT 1 FROM skills WHERE NOT EXISTS (SELECT 1 FROM sources WHERE sources.id = skills.source) LIMIT 1").get())
      throw new MargraveError("cannot prune a catalog with an unregistered skill source. Restore the complete store backup");
    const git = new Set<string>();
    const local = new Set<string>();
    const indexedDirs = db.prepare("SELECT DISTINCT dir FROM skills WHERE source = ?");
    for (const source of catalogSources(db)) {
      if ("git" === source.kind) {
        const identity = await snapshotIdentity(path.join(store, "snapshots", source.id, source.snapshot as string)).catch(
          (error: NodeJS.ErrnoException) => {
            if ("ENOENT" !== error.code) throw error;
            return undefined;
          },
        );
        if (identity !== undefined) git.add(identity);
      } else {
        local.add(await localRealpath(source.path as string));
        for (const { dir } of indexedDirs.iterate(source.id) as Iterable<{ dir: string }>) local.add(await localRealpath(dir));
      }
    }
    return { git, local: [...local] };
  } finally {
    db.close();
  }
}

export async function pruneStore(): Promise<{ snapshots: number; runtimes: number }> {
  const writer = await writerLock();
  try {
    const store = await realpath(home());
    await assertPublished(store);
    await assertStagesIdle();
    const groups = await snapshotCandidates(store);
    const { git, local } = await referencedSnapshots(store, 0 < groups.size);
    for (const [dir, candidates] of groups) {
      const retired = [];
      for (const candidate of candidates) {
        if (git.has(await snapshotIdentity(candidate)) || local.some((root) => isInside(candidate, root) || isInside(root, candidate)))
          continue;
        retired.push(candidate);
      }
      groups.set(dir, retired);
    }
    // Let runtime removal errors surface while every snapshot still exists.
    const runtimes = await pruneIdleRuntimes(store);
    let snapshots = 0;
    for (const [dir, candidates] of groups) {
      for (const candidate of candidates) {
        await rm(candidate, { recursive: true });
        snapshots++;
      }
      if (0 === (await readdir(dir)).length) await rmdir(dir);
    }
    return { snapshots, runtimes };
  } finally {
    writer.close();
  }
}
