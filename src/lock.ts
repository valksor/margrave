import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { scanFailure, scanSource } from "./scan.ts";
import { scanInventory, scanWithRipwire } from "./safety.ts";
import type { ScanOutcome } from "./safety.ts";
import { git } from "./source-git.ts";
import { commit, gitDir, logWarnings, ownedStage, resolveScanRoot, selectSkills, syncSnapshot, toEntries } from "./source-files.ts";
import type { Ctx } from "./source-files.ts";
import {
  MargraveError,
  atomicWrite,
  ensureDirs,
  home,
  isRecord,
  isSha256,
  lstatOrMissing,
  readIfExists,
  reportsRoot,
  sha256,
  syncPath,
  validSource,
} from "./store-files.ts";
import { catalogSources, deleteSourceSkills, insertSkills, openCatalogReadOptional } from "./catalog.ts";
import type { NewEntry, SourceRecord } from "./store-files.ts";

import { parseLock, sameInventory, matchesLock, indexedEntries, verifyInstalled } from "./lock-format.ts";
import type { LockFile, LockedSource } from "./lock-format.ts";
export { readLock, exportLock } from "./lock-format.ts";

type PendingRestore = { source: LockedSource; record: SourceRecord; original?: string };
type ScanReview = { fingerprint: string | undefined };
const recoveryIdentity = (rec: SourceRecord, rows: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify([rec, rows]))
    .digest("hex");
const pendingPath = (id: string): string => path.join(home(), "restore-pending", `${id}.json`);

function reviewReceiptPath(record: SourceRecord): string {
  const key = sha256(JSON.stringify([record.id, record.snapshot, record.scan?.tree]));
  return path.join(reportsRoot(), "restore-approvals", `${key}.txt`);
}

async function pendingFingerprint(record: SourceRecord): Promise<string | undefined> {
  if (record.reviewedScan !== undefined) return record.reviewedScan;
  const receipt = await readIfExists(reviewReceiptPath(record));
  if (null === receipt) return undefined;
  const fingerprint = receipt.trimEnd();
  if (!isSha256(fingerprint)) throw new MargraveError(`pending restore approval is malformed: ${record.id}`);
  return fingerprint;
}

async function readPending(source: LockedSource): Promise<PendingRestore | undefined> {
  let data: Buffer;
  try {
    data = await readFile(pendingPath(source.id));
  } catch (err) {
    if ("ENOENT" === (err as NodeJS.ErrnoException).code) return undefined;
    throw err;
  }
  let pending: PendingRestore;
  try {
    const raw: unknown = JSON.parse(data.toString());
    pending = validatePending(raw, source);
  } catch {
    throw new MargraveError(`pending restore record is malformed: ${source.id}`);
  }
  if (JSON.stringify(source) !== JSON.stringify(pending.source))
    throw new MargraveError(`restore is pending for a different lock source: ${source.id}`);
  return pending;
}

function validatePending(raw: unknown, source: LockedSource): PendingRestore {
  if (!isRecord(raw) || !["record,source", "original,record,source"].includes(Object.keys(raw).sort().join(","))) throw new Error();
  const original = raw["original"];
  if (original !== undefined && !isSha256(original)) throw new Error();
  const locked = parseLock({
    version: isRecord(raw["source"]) && Object.hasOwn(raw["source"], "selection") ? 2 : 1,
    sources: [raw["source"]],
  }).sources[0]!;
  const record = raw["record"];
  if (
    locked.id !== source.id ||
    !validSource(record) ||
    ![
      "commit,id,installedAt,kind,ref,snapshot,spec,subpath,url",
      "commit,id,installedAt,kind,ref,scan,snapshot,spec,subpath,url",
      "commit,id,installedAt,kind,ref,scan,selection,snapshot,spec,subpath,url",
      "commit,id,installedAt,kind,ref,reviewedScan,scan,snapshot,spec,subpath,url",
      "commit,id,installedAt,kind,ref,reviewedScan,scan,selection,snapshot,spec,subpath,url",
      "commit,id,installedAt,kind,ref,selection,snapshot,spec,subpath,url",
    ].includes(Object.keys(record).sort().join(",")) ||
    !matchesLock(record, locked)
  ) {
    throw new Error();
  }
  return { source: locked, record, original };
}

async function scanLockedDirectory(
  dir: string,
  source: LockedSource,
  ctx: Ctx,
  prior?: ScanOutcome,
  review?: ScanReview,
): Promise<{ entries: NewEntry[]; scan: Awaited<ReturnType<typeof scanWithRipwire>> }> {
  const root = await resolveScanRoot(dir, source.subpath);
  const acceptedScan =
    review?.fingerprint === undefined && prior !== undefined && "failed" !== prior.verdict && null !== prior.tree ? prior : null;
  const failed = (err: unknown): never => {
    throw scanFailure(source.id, err);
  };
  // Taken before the scan on every path, so the hashes bracket the scan and ripwire.
  const tree = await scanInventory(root).catch(failed);
  if (prior?.tree !== undefined && null !== prior.tree && tree !== prior.tree)
    throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  const scan = await scanSource(root, false, await realpath(dir)).catch(failed);
  logWarnings(ctx, scan.warnings);
  if (0 === scan.skills.length) throw new MargraveError(`staged skills differ from the lock: ${source.id}`);
  const accepted =
    acceptedScan ??
    (await scanWithRipwire(root, {
      ...ctx,
      sourceId: source.id,
      skills: scan.skills,
      tree,
      ...(review === undefined ? {} : { review: { commit: source.commit, ...review } }),
    }));
  const entries = toEntries(source.id, selectSkills(source.id, scan, source.selection ?? undefined), (d) => d);
  if ((await scanInventory(root)) !== accepted.tree) throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  if (!sameInventory(entries, source)) throw new MargraveError(`staged skills differ from the lock: ${source.id}`);
  return { entries, scan: accepted };
}

interface RestorePlan {
  dir: string | null;
  record: SourceRecord;
  entries?: NewEntry[];
  marker: PendingRestore | undefined;
  verified: boolean;
  indexed?: string;
  original?: SourceRecord;
}

async function stageLockedCommit(
  source: LockedSource,
  stage: string,
  ctx: Ctx,
  prior?: ScanOutcome,
  review?: ScanReview,
): Promise<{ dir: string; entries: NewEntry[]; scan: Awaited<ReturnType<typeof scanWithRipwire>> }> {
  const clone = path.join(stage, source.id);
  try {
    await git(["init", "--quiet", ...(64 === source.commit.length ? ["--object-format=sha256"] : []), clone]);
    await git(["-C", clone, "remote", "add", "origin", source.url]);
    await git(["-C", clone, "fetch", "--depth", "1", "origin", source.commit]);
    await git(["-C", clone, "checkout", "--detach", "FETCH_HEAD"]);
    if ((await git(["-C", clone, "rev-parse", "HEAD"])).trim() !== source.commit) throw new Error();
  } catch {
    throw new MargraveError(`locked commit is unavailable for ${source.id}; restore a known-good backup`);
  }
  await rm(path.join(clone, ".git"), { recursive: true, force: true });
  return { dir: clone, ...(await scanLockedDirectory(clone, source, ctx, prior, review)) };
}

function verifyStagedRows(source: LockedSource, staged: { dir: string; entries: NewEntry[] }, indexed: string): void {
  const rows = staged.entries.map(({ id, revision, manifest, dir }) => ({ id, revision, manifest, dir: path.relative(staged.dir, dir) }));
  if (JSON.stringify(rows) !== indexed) throw new MargraveError(`installed source differs from the lock: ${source.id}`);
}

async function preflightPending(
  source: LockedSource,
  marker: PendingRestore,
  rec: SourceRecord | undefined,
  db: DatabaseSync | null,
  stage: string,
  ctx: Ctx,
  review?: ScanReview,
): Promise<RestorePlan | undefined> {
  const destination = gitDir(marker.record);
  const exists = await lstatOrMissing(destination);
  if (marker.original !== undefined && rec === undefined) throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  const originalMatches = marker.original !== undefined && recoveryIdentity(rec!, indexedEntries(db!, source.id)) === marker.original;
  if (rec !== undefined && (!matchesLock(rec, source) || (rec.snapshot !== marker.record.snapshot && !originalMatches)))
    throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  const fingerprint = review?.fingerprint ?? rec?.reviewedScan ?? (await pendingFingerprint(marker.record));
  const record = fingerprint === undefined ? marker.record : { ...marker.record, reviewedScan: fingerprint };
  if (null !== exists) {
    if (!exists.isDirectory() || exists.isSymbolicLink()) throw new MargraveError(`pending restore record is malformed: ${source.id}`);
    const { entries } = await scanLockedDirectory(destination, source, ctx, marker.record.scan, review);
    let verified = false;
    if (rec !== undefined && rec.snapshot === marker.record.snapshot) {
      try {
        await verifyInstalled(rec, source, db!);
        verified = true;
      } catch {
        /* A pending publication can have incomplete index rows. */
      }
    }
    if (originalMatches) {
      verifyStagedRows(source, { dir: destination, entries }, JSON.stringify(indexedEntries(db!, source.id)));
    }
    return {
      dir: destination,
      record: verified ? rec! : record,
      entries,
      marker,
      verified,
      indexed: null === db ? undefined : JSON.stringify(indexedEntries(db, source.id)),
      ...(originalMatches ? { original: rec } : {}),
    };
  }
  if (rec !== undefined && !originalMatches) throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  if (originalMatches) {
    const staged = await stageLockedCommit(source, stage, ctx, marker.record.scan, review);
    const indexed = JSON.stringify(indexedEntries(db!, source.id));
    verifyStagedRows(source, staged, indexed);
    return { dir: staged.dir, entries: staged.entries, record, marker, verified: false, indexed, original: rec };
  }
  return undefined;
}

async function preflightInstalled(
  source: LockedSource,
  rec: SourceRecord,
  db: DatabaseSync,
  stage: string,
  ctx: Ctx,
): Promise<RestorePlan> {
  if (!matchesLock(rec, source) || !sameInventory(indexedEntries(db, source.id), source))
    throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  const indexed = JSON.stringify(indexedEntries(db, source.id));
  try {
    await verifyInstalled(rec, source, db);
    return { dir: null, record: rec, marker: undefined, verified: true, indexed };
  } catch {
    const staged = await stageLockedCommit(source, stage, ctx, rec.scan);
    verifyStagedRows(source, staged, indexed);
    return {
      dir: staged.dir,
      entries: staged.entries,
      record: { ...rec, snapshot: `${source.commit}-${randomBytes(8).toString("hex")}`, scan: staged.scan },
      marker: undefined,
      verified: false,
      indexed,
      original: rec,
    };
  }
}

function verifyReviewTarget(id: string, marker: PendingRestore | undefined, rec: SourceRecord | undefined, review?: ScanReview): void {
  if (review?.fingerprint === undefined) return;
  const pendingScan = marker?.record.scan;
  if (marker === undefined ? rec !== undefined : true !== pendingScan?.overridden || "critical" !== pendingScan.verdict)
    throw new MargraveError(`--accept-scan is only for a new source or its matching pending restore: ${id}`);
}

async function preflightSource(
  source: LockedSource,
  marker: PendingRestore | undefined,
  rec: SourceRecord | undefined,
  db: DatabaseSync | null,
  stage: string,
  ctx: Ctx,
  review?: ScanReview,
): Promise<RestorePlan> {
  verifyReviewTarget(source.id, marker, rec, review);
  const fingerprint = review?.fingerprint;
  const activeReview = marker === undefined || fingerprint !== undefined ? review : undefined;
  if (marker !== undefined) {
    const pending = await preflightPending(source, marker, rec, db, stage, ctx, activeReview);
    if (pending !== undefined) return pending;
  } else if (rec !== undefined) return preflightInstalled(source, rec, db!, stage, ctx);
  const staged = await stageLockedCommit(source, stage, ctx, marker?.record.scan, activeReview);
  const base: SourceRecord = marker?.record ?? {
    id: source.id,
    kind: "git",
    spec: source.spec,
    url: source.url,
    subpath: source.subpath,
    ref: source.ref,
    commit: source.commit,
    snapshot: `${source.commit}-${randomBytes(8).toString("hex")}`,
    installedAt: new Date().toISOString(),
    scan: staged.scan,
    ...(null == source.selection ? {} : { selection: source.selection }),
  };
  const approved = fingerprint ?? (marker === undefined ? undefined : await pendingFingerprint(marker.record));
  const record = approved === undefined ? base : { ...base, reviewedScan: approved };
  return { ...staged, record, marker, verified: false };
}

async function checkPublication(source: LockedSource, plan: RestorePlan, fresh: SourceRecord[], writer: DatabaseSync): Promise<void> {
  const currentMarker = await readPending(source);
  if (JSON.stringify(currentMarker) !== JSON.stringify(plan.marker))
    throw new MargraveError(`restore is pending for a different lock source: ${source.id}`);
  const current = fresh.find((s) => s.id === source.id);
  const sameRows = (): boolean => JSON.stringify(indexedEntries(writer, source.id)) === plan.indexed;
  if (plan.verified && (JSON.stringify(current) !== JSON.stringify(plan.record) || !sameRows()))
    throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  if (plan.original !== undefined && (JSON.stringify(current) !== JSON.stringify(plan.original) || !sameRows()))
    throw new MargraveError(`installed source differs from the lock: ${source.id}`);
  if (
    !plan.verified &&
    current !== undefined &&
    plan.original === undefined &&
    (plan.marker === undefined || !matchesLock(current, source) || current.snapshot !== plan.record.snapshot)
  )
    throw new MargraveError(`installed source differs from the lock: ${source.id}`);
}

function markerFor(source: LockedSource, plan: RestorePlan): PendingRestore {
  // Keep the journal readable by the previous CLI. The published record carries the audit marker.
  const { reviewedScan: _reviewedScan, ...record } = plan.record;
  return {
    source,
    record,
    ...(plan.original === undefined ? {} : { original: recoveryIdentity(plan.original, JSON.parse(plan.indexed!) as unknown) }),
  };
}

async function publishSource(source: LockedSource, plan: RestorePlan): Promise<void> {
  const destination = gitDir(plan.record);
  await commit(async (fresh, writer) => {
    await checkPublication(source, plan, fresh, writer);
    if (plan.verified) return undefined;
    if (plan.marker === undefined) {
      if (plan.record.reviewedScan !== undefined) {
        const receipt = reviewReceiptPath(plan.record);
        await atomicWrite(receipt, `${plan.record.reviewedScan}\n`, "keep");
        await syncPath(path.dirname(receipt));
        await syncPath(reportsRoot());
      }
      await atomicWrite(pendingPath(source.id), `${JSON.stringify(markerFor(source, plan), null, 2)}\n`);
    }
    if (plan.dir !== destination) {
      await mkdir(path.dirname(destination), { recursive: true });
      if (null !== (await lstatOrMissing(destination))) {
        throw new MargraveError(`pending restore record is malformed: ${source.id}`);
      }
      await rename(plan.dir as string, destination);
    }
    await syncSnapshot(destination);
    const entries = plan.entries!.map((entry) => ({ ...entry, dir: path.relative(plan.dir as string, entry.dir) }));
    deleteSourceSkills(writer, source.id);
    insertSkills(writer, entries);
    return [...fresh.filter((s) => s.id !== source.id), plan.record];
  });
}

async function clearMarker(source: LockedSource, expected: PendingRestore): Promise<void> {
  let removed = false;
  await commit(
    async () => {
      const marker = await readPending(source);
      if (JSON.stringify(marker) !== JSON.stringify(expected))
        throw new MargraveError(`restore is pending for a different lock source: ${source.id}`);
      await rm(pendingPath(source.id));
      removed = true;
      return undefined;
    },
    async () => {
      if (removed) await atomicWrite(pendingPath(source.id), `${JSON.stringify(expected, null, 2)}\n`);
    },
  );
}

export async function restoreLock(lock: LockFile, ctx: Ctx, report: (line: string) => void, fingerprint?: string): Promise<void> {
  if (fingerprint !== undefined && 1 !== lock.sources.length) throw new MargraveError("--accept-scan requires exactly one locked source");
  const pending = new Map<string, PendingRestore | undefined>();
  for (const source of lock.sources) pending.set(source.id, await readPending(source));
  if (0 === lock.sources.length) return;
  const review = 1 === lock.sources.length ? { fingerprint } : undefined;
  await ensureDirs();
  const stage = await ownedStage("restore-");
  let completed = 0;
  try {
    const plans = new Map<string, RestorePlan>();
    const db = await openCatalogReadOptional();
    try {
      const initial = null === db ? undefined : catalogSources(db);
      for (const source of lock.sources) {
        plans.set(
          source.id,
          await preflightSource(
            source,
            pending.get(source.id),
            initial?.find((s) => s.id === source.id),
            db,
            stage.dir,
            ctx,
            review,
          ),
        );
      }
    } finally {
      db?.close();
    }
    for (const source of lock.sources) {
      const plan = plans.get(source.id) as RestorePlan;
      await publishSource(source, plan);
      report(`${plan.verified ? "already restored" : "restored"} ${source.id}`);
      completed++;
      if (plan.marker !== undefined || !plan.verified) await clearMarker(source, plan.marker ?? markerFor(source, plan));
    }
  } catch (err) {
    if (0 < completed) throw new MargraveError(`restore partially completed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  } finally {
    await stage.close();
  }
}
