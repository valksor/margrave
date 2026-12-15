import { readdir, readFile, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { catalogSources, openCatalogReadOptional, writerLock } from "./catalog.ts";
import { pruneIdleRuntimes } from "./mcp-backend.ts";
import { isInside } from "./scan.ts";
import { assertStagesIdle } from "./source-files.ts";
import { sanitizeId } from "./source-git.ts";
import { home, lstatOrMissing, MargraveError, publishedMarker, SNAPSHOT_KEY } from "./store-files.ts";

async function directoryEntries(dir: string) {
  const stat = await lstatOrMissing(dir);
  if (null === stat) return [];
  if (!stat.isDirectory()) throw new MargraveError(`cannot prune an unsafe store directory: ${dir}`);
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

async function referencedSnapshots(store: string, hasCandidates: boolean) {
  const db = await openCatalogReadOptional();
  if (null === db) {
    if (hasCandidates) throw new MargraveError("cannot prune snapshots without a current catalog. Restore the complete store backup");
    return { git: new Set<string>(), local: [] as string[] };
  }
  try {
    const git = new Set<string>();
    const local: string[] = [];
    for (const source of catalogSources(db)) {
      if ("git" === source.kind) git.add(path.join(store, "snapshots", source.id, source.snapshot as string));
      else {
        const dir = source.path as string;
        local.push(
          await realpath(dir).catch((error: NodeJS.ErrnoException) => {
            if ("ENOENT" !== error.code) throw error;
            return dir;
          }),
        );
      }
    }
    return { git, local };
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
    return await pruneIdleRuntimes(store, async () => {
      let deleted = 0;
      for (const [dir, candidates] of groups) {
        for (const candidate of candidates) {
          if (git.has(candidate) || local.some((root) => isInside(candidate, root) || isInside(root, candidate))) continue;
          await rm(candidate, { recursive: true });
          deleted++;
        }
        if (0 === (await readdir(dir)).length) await rmdir(dir);
      }
      return deleted;
    });
  } finally {
    writer.close();
  }
}
