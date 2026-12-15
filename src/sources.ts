// Source specs, git (execFile, no shell), staging, swap, local registration, reindex.
import { cp, readlink, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { esc, scanInventory, scanWithRipwire } from "./safety.ts";
import { scanFailure, scanSource } from "./scan.ts";
import type { Ctx } from "./source-files.ts";
import {
  checkIndex,
  commit,
  diffEntries,
  findSource,
  logWarnings,
  prepareSnapshot,
  resolveScanRoot,
  scanLocal,
  selectSkills,
  sourceDir,
  toEntries,
  withStaging,
} from "./source-files.ts";
import type { ParsedSpec } from "./source-git.ts";
import {
  checkRef,
  gitClone,
  gitCloneCommit,
  gitRepositoryKey,
  installedRef,
  localId,
  parseSpec,
  qualifiedRef,
  rejectSourceCredentials,
  remoteRefs,
  repositorySources,
  validateGitRef,
  validateUpdateRef,
} from "./source-git.ts";
import { migrateStore } from "./source-migration.ts";
import type { NewEntry, SourceRecord } from "./store-files.ts";
import { MargraveError, SNAPSHOT_KEY, UsageError, ensureDirs, home, lstatOrMissing } from "./store-files.ts";
import { deleteSourceSkills, insertSkills, readSources, skillHashes } from "./catalog.ts";
export type { Ctx } from "./source-files.ts";
export { checkId, validateUpdateRefSyntax } from "./source-git.ts";

interface InstallResult {
  id: string;
  skills: string[];
}

export async function installSource(spec: string, refArg: string | null, ctx: Ctx, selection?: string[]): Promise<InstallResult> {
  rejectSourceCredentials(spec);
  const parsed = parseSpec(spec);
  const ref = null === refArg ? null : checkRef(refArg);
  if ("local" === parsed.kind) {
    if (null !== ref) throw new UsageError("--ref is not allowed with a local source");
    await migrateStore();
    return installLocal(spec, parsed.path, ctx, selection);
  }
  if (qualifiedRef(ref)) await validateGitRef(ref);
  await migrateStore();
  return installGitScope(spec, parsed, ref, ctx, selection);
}

function duplicate(id: string): MargraveError {
  return new MargraveError(`source ${id} is already installed; run: margrave update ${id} (or margrave remove ${id})`);
}

async function installLocal(spec: string, dir: string, ctx: Ctx, selection?: string[]): Promise<InstallResult> {
  const real = await realpath(dir)
    .then(async (resolved) => ((await stat(resolved)).isDirectory() ? resolved : null))
    .catch(() => null);
  if (null === real) throw new MargraveError(`${dir} is not a directory that exists`);
  const id = localId(real);
  await ensureDirs();
  const sources = await readSources();
  if (sources.some((s) => s.id === id)) throw duplicate(id);
  await checkIndex(sources);

  const scan = await scanSource(real, true).catch((err: unknown) => {
    throw scanFailure(id, err);
  });
  logWarnings(ctx, scan.warnings);
  const skills = selectSkills(id, scan, selection);
  if (0 === scan.skills.length) throw new MargraveError(`no valid skills (SKILL.md with name and description) found in ${real}`);
  await scanWithRipwire(real, { ...ctx, sourceId: id, skills: scan.skills });

  const entries = toEntries(id, skills, (d) => d);
  const record: SourceRecord = {
    id,
    kind: "local",
    spec,
    path: real,
    subpath: "",
    ref: null,
    commit: null,
    installedAt: new Date().toISOString(),
    selection,
  };
  await commit(addSource(record, entries));
  return { id, skills: entries.map((e) => e.id) };
}

/** The change for an install: another install may have added the same source while this one waited for the lock. */
function addSource(record: SourceRecord, entries: readonly NewEntry[]): (fresh: SourceRecord[], db: DatabaseSync) => SourceRecord[] {
  return (fresh, db) => {
    if (fresh.some((s) => s.id === record.id)) throw duplicate(record.id);
    insertSkills(db, entries);
    return [...fresh, record];
  };
}

function installRepository(sources: readonly SourceRecord[], parsed: Extract<ParsedSpec, { kind: "git" }>): SourceRecord[] {
  const members = repositorySources(sources, parsed.url);
  const existing = members.find((s) => s.subpath === parsed.subpath);
  if (existing !== undefined) throw duplicate(existing.id);
  if (sources.some((s) => s.id === parsed.id)) throw new MargraveError(`source ID collision: ${parsed.id} belongs to another Git scope`);
  return members;
}

function mixedRepository(members: readonly SourceRecord[], first: SourceRecord): MargraveError {
  const details = members.map(({ id, ref, commit: sha }) => `  ${id}: ${esc(ref as string)} ${sha}`).join("\n");
  return new MargraveError(`repository has mixed revisions; run: margrave update ${first.id}\n${details}`);
}

async function checkInstallPin(url: string, requested: string, active: SourceRecord): Promise<void> {
  let pin = requested;
  if (!qualifiedRef(requested)) {
    const branch = `refs/heads/${requested}`;
    const tag = `refs/tags/${requested}`;
    const refs = await remoteRefs(url, branch, tag);
    if (refs.has(branch)) pin = branch;
    else if (refs.has(tag)) pin = tag;
  }
  if (pin !== active.ref)
    throw new MargraveError(`repository tracks ${esc(active.ref as string)}; run margrave update ${active.id} to change it`);
}

async function checkGitAlias(id: string): Promise<void> {
  const final = sourceDir(id);
  const existing = await lstatOrMissing(final);
  if (null === existing) return;
  if (!existing.isSymbolicLink()) throw duplicate(id);
  const target = path.resolve(path.dirname(final), await readlink(final));
  const relative = path.relative(path.join(home(), "snapshots", id), target);
  if (!SNAPSHOT_KEY.test(relative)) throw duplicate(id);
}

async function installGitScope(
  spec: string,
  parsed: Extract<ParsedSpec, { kind: "git" }>,
  ref: string | null,
  ctx: Ctx,
  selection?: string[],
): Promise<InstallResult> {
  const id = parsed.id;
  await ensureDirs();
  const sources = await readSources();
  const members = installRepository(sources, parsed);
  const active = members[0];
  if (active !== undefined && members.some((s) => s.ref !== active.ref || s.commit !== active.commit))
    throw mixedRepository(members, active);
  await checkGitAlias(id);
  await checkIndex(sources);
  if (active !== undefined && null !== ref) await checkInstallPin(parsed.url, ref, active);

  return withStaging(async (stage) => {
    const clone = path.join(stage, "repo");
    const sha = active === undefined ? await gitClone(parsed.url, ref, clone) : (active.commit as string);
    if (active !== undefined) await gitCloneCommit(parsed.url, sha, clone);
    const pinned = active === undefined ? await installedRef(clone, ref) : active.ref;
    // The store serves files from here; clone metadata holds the remote URL and the operator's identity.
    await rm(path.join(clone, ".git"), { recursive: true, force: true });
    const realClone = await realpath(clone);
    const scanRoot = await realpath(await resolveScanRoot(realClone, parsed.subpath));
    const failed = (err: unknown): never => {
      throw scanFailure(id, err);
    };
    // Taken before the scan: with the hash after ripwire it brackets the scan, so the index describes the published files.
    const tree = await scanInventory(scanRoot).catch(failed);
    const scan = await scanSource(scanRoot, false, realClone).catch(failed);
    logWarnings(ctx, scan.warnings);
    const skills = selectSkills(id, scan, selection);
    if (0 === scan.skills.length) {
      throw new MargraveError(`no valid skills (SKILL.md with name and description) found in ${spec}`);
    }
    const acceptedScan = await scanWithRipwire(scanRoot, { ...ctx, sourceId: id, skills: scan.skills, tree });
    const { snapshot, entries } = await prepareSnapshot(id, sha, clone, realClone, skills);
    const record: SourceRecord = {
      id,
      kind: "git",
      spec,
      url: parsed.url,
      subpath: parsed.subpath,
      ref: pinned,
      commit: sha,
      snapshot,
      scan: acceptedScan,
      installedAt: new Date().toISOString(),
      selection,
    };

    await commit((fresh, db) => {
      if (JSON.stringify(installRepository(fresh, parsed)) !== JSON.stringify(members)) {
        throw new MargraveError("repository changed during install; run margrave install again");
      }
      return addSource(record, entries)(fresh, db);
    });
    return { id, skills: entries.map((e) => e.id) };
  });
}

interface UpdateResult {
  id: string;
  kind: "git" | "local";
  oldCommit: string | null;
  newCommit: string | null;
  added: string[];
  changed: string[];
  removed: string[];
}

/** Update one local source or Git repository, or all when `arg` is null. */
export async function updateSources(
  arg: string | null,
  ctx: Ctx,
  ref: string | null = null,
  expansion?: string[],
): Promise<{ results: UpdateResult[]; errors: { id: string; message: string }[] }> {
  if (null !== ref && null === arg) throw new UsageError("update --ref requires one Git source");
  const sources = await readSources();
  // A missing or invalid index fails once here, not once per source.
  if (null === arg) await checkIndex(sources);
  const targets = updateTargets(sources, arg, expansion);
  const results: UpdateResult[] = [];
  const errors: { id: string; message: string }[] = [];
  for (const t of targets) {
    try {
      results.push(...(await updateOne(t.id, ctx, ref, expansion, null === arg)));
    } catch (err) {
      if (null !== arg) throw err;
      errors.push({ id: t.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { results, errors };
}

function updateTargets(sources: SourceRecord[], arg: string | null, expansion?: string[]): SourceRecord[] {
  if (expansion !== undefined && !sources.some((s) => s.id === arg)) throw new UsageError("skill selection requires an explicit source ID");
  const targets = null === arg ? sources : [findSource(sources, arg)];
  if (expansion !== undefined && targets[0]!.selection === undefined)
    throw new MargraveError(`source "${arg}" already installs all skills`);
  const seen = new Set<string>();
  return targets.filter((source) => {
    if ("local" === source.kind) return true;
    const key = gitRepositoryKey(source.url as string);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Read the old hashes inside the transaction so the diff matches the replaced rows. */
function replaceSource(db: DatabaseSync, id: string, entries: readonly NewEntry[]): ReturnType<typeof diffEntries> {
  const before = skillHashes(db, id);
  deleteSourceSkills(db, id);
  insertSkills(db, entries);
  return diffEntries(before, entries);
}

function checkUpdateSource(fresh: readonly SourceRecord[], expected: SourceRecord): void {
  const current = fresh.find((source) => source.id === expected.id);
  if (current === undefined) throw new MargraveError(`no source "${expected.id}"`);
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new MargraveError("source changed during update; run margrave update again");
  }
}

async function updateOne(
  id: string,
  ctx: Ctx,
  ref: string | null,
  expansion: string[] | undefined,
  bulk: boolean,
): Promise<UpdateResult[]> {
  // Re-read state so that several updates in a row see each other's writes.
  const sources = await readSources();
  const rec = sources.find((s) => s.id === id);
  // A `remove` that runs between updateSources() reading the list and this read makes this fire.
  if (rec === undefined) throw new MargraveError(`no source "${id}"`);
  if (expansion !== undefined && rec.selection === undefined) throw new MargraveError(`source "${id}" already installs all skills`);
  const selection = rec.selection === undefined ? undefined : [...new Set([...rec.selection, ...(expansion ?? [])])].sort();
  await checkIndex(sources);
  if ("local" === rec.kind) {
    await validateUpdateRef(ref, rec);
    return [await updateLocal(rec, ctx, selection)];
  }
  const members = repositorySources(sources, rec.url as string);
  for (const member of members) {
    rejectSourceCredentials(member.spec, true);
    rejectSourceCredentials(member.url as string, true);
  }
  await validateUpdateRef(ref, rec);
  if (bulk && members.some((member) => member.ref !== rec.ref)) throw mixedRepository(members, rec);
  return updateRepository(rec, members, ctx, { ref: (ref ?? rec.ref) as string, selection, bulk });
}

async function updateLocal(rec: SourceRecord, ctx: Ctx, selection?: string[]): Promise<UpdateResult> {
  const id = rec.id;
  let diff: ReturnType<typeof diffEntries> | undefined;
  const entries = await scanLocal({ ...rec, selection }, ctx);
  await commit((fresh, db) => {
    checkUpdateSource(fresh, rec);
    diff = replaceSource(db, id, entries);
    return fresh.map((s) => (s.id === id ? { ...s, selection } : s));
  });
  return { id, kind: "local", oldCommit: null, newCommit: null, ...diff! };
}

async function scanGitUpdate(rec: SourceRecord, ctx: Ctx, clone: string) {
  const realClone = await realpath(clone);
  const scanRoot = await realpath(await resolveScanRoot(realClone, rec.subpath));
  // The tree hash brackets the scan and ties it to the published files.
  const tree = await scanInventory(scanRoot);
  const scan = await scanSource(scanRoot, false, realClone);
  logWarnings(ctx, scan.warnings);
  const skills = selectSkills(rec.id, scan, rec.selection, true);
  if (0 === scan.skills.length) throw new MargraveError(`no valid skills found in the new revision of ${rec.id}; kept the old copy`);
  const acceptedScan = await scanWithRipwire(scanRoot, { ...ctx, sourceId: rec.id, skills, baseline: rec.scan ?? null, tree });
  return { realClone, skills, acceptedScan };
}

async function updateRepository(
  rec: SourceRecord,
  members: readonly SourceRecord[],
  ctx: Ctx,
  { ref, selection, bulk }: { ref: string; selection: string[] | undefined; bulk: boolean },
): Promise<UpdateResult[]> {
  const url = rec.url as string;
  await validateGitRef(ref);
  return withStaging(async (stage) => {
    const clone = path.join(stage, "repo");
    const sha = await gitClone(url, ref, clone);
    await rm(path.join(clone, ".git"), { recursive: true, force: true });

    const staged = [];
    for (const [index, member] of members.entries()) {
      const named = member.id === rec.id;
      const dir = index === members.length - 1 ? clone : path.join(stage, `scope-${index}`);
      if (dir !== clone) await cp(clone, dir, { recursive: true, verbatimSymlinks: true });
      const source = named ? { ...member, selection } : member;
      const scan = await scanGitUpdate(source, { ...ctx, allowUnsafe: ctx.allowUnsafe && (bulk || named) }, dir);
      staged.push({ source, dir, ...scan });
    }

    const replacements = new Map<string, SourceRecord>();
    const prepared: { source: SourceRecord; entries: NewEntry[] }[] = [];
    for (const item of staged) {
      const { source, dir, realClone, skills, acceptedScan } = item;
      const { snapshot, entries } = await prepareSnapshot(source.id, sha, dir, realClone, skills);
      replacements.set(source.id, { ...source, commit: sha, snapshot, ref, scan: acceptedScan, reviewedScan: undefined });
      prepared.push({ source, entries });
    }

    const results: UpdateResult[] = [];
    await commit((fresh, db) => {
      checkUpdateSource(fresh, rec);
      if (JSON.stringify(repositorySources(fresh, url)) !== JSON.stringify(members)) {
        throw new MargraveError("repository changed during update; run margrave update again");
      }
      for (const { source, entries } of prepared) {
        const diff = replaceSource(db, source.id, entries);
        results.push({ id: source.id, kind: "git", oldCommit: source.commit, newCommit: sha, ...diff });
      }
      return fresh.map((source) => replacements.get(source.id) ?? source);
    });
    return results;
  });
}

export { checkSources, listSources, reindexAll, removeSource } from "./source-maintenance.ts";

export { migrateStore } from "./source-migration.ts";
