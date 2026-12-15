import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import type { Stats } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import type { NewEntry, SourceRecord } from "./store-files.ts";
import {
  MargraveError,
  atomicWrite,
  home,
  indexDbFile,
  lstatIfExists,
  publishedMarker,
  readIfExists,
  syncPath,
  validSource,
} from "./store-files.ts";
export const SCHEMA_VERSION = 4;
const FTS_SCHEMA =
  "CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(name, description, headings, body, content='', contentless_delete=1, tokenize='ascii')";
export const MIGRATION_FTS_SQL = `DROP TABLE fts; ${FTS_SCHEMA}`;
export const MIGRATION_COMMIT_SQL = `PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`;
export const READ_TIMEOUT_MS = 5000;
export const WRITE_TIMEOUT_MS = 30000;
export const WRITE_TIMEOUT_SQL = `PRAGMA busy_timeout = ${WRITE_TIMEOUT_MS}`;
const SQLITE_NOTADB = 26;
// A hot rollback journal that a read-only connection cannot roll back.
export const SQLITE_READONLY_ROLLBACK = 776;

// Idempotent, so a second creator that waited for the lock changes nothing. The caller owns the transaction.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS skills(
  rowid INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  id_lc TEXT NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  description TEXT NOT NULL,
  source TEXT NOT NULL,
  dir TEXT NOT NULL,
  hash TEXT NOT NULL,
  manifest TEXT NOT NULL,
  frontmatter TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS skills_name_lc ON skills(name_lc);
CREATE INDEX IF NOT EXISTS skills_id_lc ON skills(id_lc);
CREATE INDEX IF NOT EXISTS skills_source ON skills(source);
CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, record TEXT NOT NULL, position INTEGER NOT NULL);
${FTS_SCHEMA};
PRAGMA user_version = ${SCHEMA_VERSION};
`;

// A schema-less file (user_version 0, no tables): reindex can fill it.
// Foreign or damaged indexes are never deleted; the user moves them aside.
const foreignMessage = (file: string): string => `${file} is not a supported margrave catalog`;
export const unfinishedWriteMessage = (file: string): string =>
  `${file} has an unfinished v0.2.1 write. Restore a complete backup before migrating`;

/** lstat of index.db: null when missing. Anything that is not a regular file (a planted symlink, a directory) is refused. */
export async function statIndexDb(file: string): Promise<Stats | null> {
  const st = await lstatIfExists(file);
  if (null !== st && !st.isFile()) throw new MargraveError(`${file} is not a regular catalog file`);
  return st;
}

/** The guard for a store that has sources: the index must exist. */
function requireCurrentIndex(st: Stats | null): void {
  if (null === st) throw new MargraveError("index.db is missing. Restore the complete store backup");
}

interface OpenOptions {
  readOnly?: boolean;
  readBigInts?: boolean;
  timeout: number;
}

interface Probe {
  version: number;
}

/**
 * Reads the version and schema of an open database and recognizes empty, legacy, and current catalogs.
 * user_version 0 with any schema object is foreign: margrave creates its schema in one transaction, so another program wrote it.
 */
export function readProbe(db: DatabaseSync, file: string): Probe {
  const counts = db
    .prepare(
      "SELECT (SELECT user_version FROM pragma_user_version) AS user_version, count(*) AS total, count(CASE WHEN type = 'index' AND tbl_name = 'skills' AND name IN ('skills_name_lc','skills_id_lc','skills_source') THEN 1 END) AS indexes, (SELECT count(*) FROM pragma_table_info('skills') WHERE name IN ('rowid','id','id_lc','name','name_lc','description','source','dir','hash')) AS base_columns, (SELECT count(*) FROM pragma_table_info('skills') WHERE name IN ('manifest','frontmatter')) AS extra_columns, (SELECT count(*) FROM pragma_table_info('fts') WHERE name IN ('name','description','headings','body')) AS fts_columns, count(CASE WHEN type = 'table' AND name = 'fts' AND lower(sql) LIKE '%using fts5%' THEN 1 END) AS fts FROM sqlite_master",
    )
    .get() as {
    user_version: number | bigint;
    total: number | bigint;
    indexes: number | bigint;
    base_columns: number | bigint;
    extra_columns: number | bigint;
    fts_columns: number | bigint;
    fts: number | bigint;
  };
  const version = Number(counts.user_version);
  if (0 !== version && 2 !== version && 3 !== version && version !== SCHEMA_VERSION) throw new MargraveError(foreignMessage(file));
  if (0 === version && 0 < Number(counts.total)) throw new MargraveError(foreignMessage(file));
  if (
    0 !== version &&
    (3 !== Number(counts.indexes) ||
      9 !== Number(counts.base_columns) ||
      1 !== Number(counts.fts) ||
      4 !== Number(counts.fts_columns) ||
      2 !== Number(counts.extra_columns))
  )
    throw new MargraveError(foreignMessage(file));
  if (
    3 <= version &&
    1 !== Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sources'").get()!["n"])
  )
    throw new MargraveError(foreignMessage(file));
  return { version };
}

/**
 * Names the SQLite error. NOTADB means "not ours", and 776 means a hot journal. Nothing here leads to a delete.
 */
export function openError(file: string, err: unknown, action: "open" | "create"): MargraveError {
  const code = (err as { errcode?: unknown }).errcode;
  if (code === SQLITE_NOTADB) return new MargraveError(foreignMessage(file));
  if (code === SQLITE_READONLY_ROLLBACK) return new MargraveError(unfinishedWriteMessage(file));
  return new MargraveError(`cannot ${action} ${file}: ${(err as Error).message}`);
}

/** Opens a database and probes it. Throws for a file that is not ours and for any other SQLite error. */
export function openProbed(file: string, options: OpenOptions): { db: DatabaseSync; probe: Probe } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, options);
    return { db, probe: readProbe(db, file) };
  } catch (err) {
    db?.close();
    throw err instanceof MargraveError ? err : openError(file, err, "open");
  }
}

/** Opens a database that must be a complete current margrave index. */
function openCurrent(file: string, options: OpenOptions): DatabaseSync {
  const { db, probe } = openProbed(file, options);
  if (probe.version === SCHEMA_VERSION) return db;
  db.close();
  if (2 === probe.version || 3 === probe.version)
    throw new MargraveError("store upgrade required. Open the store with the current Margrave CLI. See Upgrading in the README.");
  throw new MargraveError(foreignMessage(file));
}

function malformedSource(row: number, reason: string, schema3: boolean): MargraveError {
  const context = schema3 ? "cannot upgrade the schema 3 catalog" : "invalid current catalog";
  return new MargraveError(
    `${context}: source row ${row}: ${reason}. Restore a known-good backup or restore a verified lock into a new MARGRAVE_HOME. See Upgrading in the README.`,
  );
}

export function catalogSources(db: DatabaseSync, schema3 = false): SourceRecord[] {
  const rows = db.prepare("SELECT id, record FROM sources ORDER BY position").all() as { id: string; record: string }[];
  return rows.map(({ id, record }, index) => {
    const row = index + 1;
    let value: unknown;
    try {
      value = JSON.parse(record);
    } catch {
      throw malformedSource(row, "invalid JSON", schema3);
    }
    if (!validSource(value)) throw malformedSource(row, "invalid source record", schema3);
    if (value.id !== id) throw malformedSource(row, "source ID does not match the catalog row", schema3);
    if (schema3 && value.selection !== undefined) throw malformedSource(row, "schema 3 source has a skill selection", schema3);
    return value;
  });
}

async function pendingCatalogChanged(file: string): Promise<boolean> {
  const dir = path.dirname(file);
  const markerFile = path.join(dir, "catalog-published");
  const markerStat = await lstatIfExists(markerFile);
  if (null !== markerStat && !markerStat.isFile()) throw new MargraveError("index.db is missing. Restore the complete store backup");
  const marker = await readIfExists(markerFile);
  if (null === marker) return false;
  const match = /^pending (\.catalog-\d+-[0-9a-f]{24}\.tmp)\n$/u.exec(marker);
  const pending = match?.[1];
  const temp = pending === undefined ? null : await lstatIfExists(path.join(dir, pending));
  const ownerFile = pending === undefined ? null : path.join(dir, `${pending}.owner`);
  const ownerStat = null === ownerFile ? null : await lstatIfExists(ownerFile);
  const owner = true === ownerStat?.isFile() ? await readIfExists(ownerFile as string) : null;
  if (null !== (await statIndexDb(file))) return true;
  if (null === temp || !temp.isFile() || "margrave-catalog-v1\n" !== owner) {
    if (null === (await readIfExists(markerFile))) return true;
    throw new MargraveError("index.db is missing. Restore the complete store backup");
  }
  return false;
}

/** Validate an absent index. True means publication changed while the store was being checked. */
export async function missingCatalogChanged(file: string): Promise<boolean> {
  if (await pendingCatalogChanged(file)) return true;
  if (null !== (await lstatIfExists(path.join(path.dirname(file), "sources.json"))))
    throw new MargraveError("store upgrade required. Open the store with the current Margrave CLI. See Upgrading in the README.");
  return false;
}

export async function readSources(): Promise<SourceRecord[]> {
  const file = indexDbFile();
  if (null === (await statIndexDb(file))) {
    if (await missingCatalogChanged(file)) return readSources();
    return [];
  }
  const db = await openIndexRead();
  try {
    return catalogSources(db);
  } finally {
    db.close();
  }
}

export function putCatalogSources(db: DatabaseSync, sources: readonly SourceRecord[]): void {
  db.exec("DELETE FROM sources");
  const insert = db.prepare("INSERT INTO sources(id, record, position) VALUES (?, ?, ?)");
  for (const [position, source] of sources.entries()) insert.run(source.id, JSON.stringify(source), position);
}

async function attemptWriterLock(db: DatabaseSync, deadline: number): Promise<DatabaseSync> {
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (err) {
    if (5 !== (err as { errcode?: number }).errcode) throw err;
    if (Date.now() >= deadline) throw new MargraveError("another Margrave writer holds the store lock. Try the command again");
  }
  await setTimeout(25);
  return attemptWriterLock(db, deadline);
}

export async function writerLock(): Promise<DatabaseSync> {
  await mkdir(home(), { recursive: true });
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path.join(home(), "writer-lock.db"));
  } catch (err) {
    throw new MargraveError(`cannot complete the store operation: ${(err as Error).message}`);
  }
  const deadline = Date.now() + WRITE_TIMEOUT_MS;
  try {
    return await attemptWriterLock(db, deadline);
  } catch (err) {
    db.close();
    throw err;
  }
}

export async function catalogTempPath(): Promise<string> {
  const file = path.join(home(), `.catalog-${process.pid}-${randomBytes(12).toString("hex")}.tmp`);
  const marker = await open(`${file}.owner`, "wx");
  try {
    await marker.writeFile("margrave-catalog-v1\n");
    await marker.sync();
  } finally {
    await marker.close();
  }
  await syncPath(home());
  return file;
}

export async function cleanupCatalogTemps(): Promise<void> {
  for (const name of await readdir(home())) {
    if (!/^\.catalog-\d+-[0-9a-f]{24}\.tmp\.owner$/u.test(name)) continue;
    const marker = path.join(home(), name);
    const markerStat = await lstatIfExists(marker);
    if (null === markerStat || !markerStat.isFile() || "margrave-catalog-v1\n" !== (await readFile(marker, "utf8"))) continue;
    const file = marker.slice(0, -".owner".length);
    const files = [file, `${file}-journal`, `${file}-wal`, `${file}-shm`];
    const stats = await Promise.all(files.map(lstatIfExists));
    if (stats.some((st) => null !== st && !st.isFile())) continue;
    if ((await readIfExists(publishedMarker())) === `pending ${path.basename(file)}\n` && null !== stats[0]) {
      if (null !== (await statIndexDb(indexDbFile()))) continue;
      await rm(publishedMarker());
      await syncPath(home());
    }
    for (const item of files) await rm(item, { force: true });
    await rm(marker);
  }
}

export async function temporaryCatalog(): Promise<{ db: DatabaseSync; file: string }> {
  const active = indexDbFile();
  const existing = await statIndexDb(active);
  if (null !== existing) {
    const checked = openCurrent(active, { readOnly: true, timeout: READ_TIMEOUT_MS });
    checked.close();
  } else await readSources();
  const file = await catalogTempPath();
  let db: DatabaseSync | undefined;
  try {
    if (null !== existing) {
      await copyFile(active, file, 1);
      const checked = openCurrent(file, { readOnly: true, timeout: READ_TIMEOUT_MS });
      checked.close();
    }
    db = new DatabaseSync(file, { readBigInts: true, timeout: READ_TIMEOUT_MS });
    db.exec("PRAGMA journal_mode = DELETE");
    if (null === existing) db.exec(SCHEMA);
    return { db, file };
  } catch (err) {
    db?.close();
    await rm(file, { force: true });
    await rm(`${file}.owner`, { force: true });
    throw err;
  }
}

export async function publishCatalog(file: string): Promise<void> {
  await syncPath(file);
  if (null === (await statIndexDb(indexDbFile()))) {
    await atomicWrite(publishedMarker(), `pending ${path.basename(file)}\n`);
    await syncPath(home());
  }
  await rename(file, indexDbFile());
  await syncPath(home());
  await atomicWrite(publishedMarker(), "published\n");
  await syncPath(home());
}

/**
 * Open index.db for reading: read-only, one connection per call. The caller closes it.
 * Throws a MargraveError for a missing or invalid index.
 */
export async function openIndexRead(): Promise<DatabaseSync> {
  const file = indexDbFile();
  requireCurrentIndex(await statIndexDb(file));
  return openCurrent(file, { readOnly: true, timeout: READ_TIMEOUT_MS });
}

/** Probe the pinned file's bytes without letting SQLite reopen the live path. */
export async function readPinnedCatalogSources(handle: FileHandle, signal: AbortSignal): Promise<SourceRecord[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "margrave-catalog-pin-"));
  try {
    const copy = path.join(dir, "index.db");
    await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(copy, { flags: "wx", mode: 0o600 }), { signal });
    signal.throwIfAborted();
    const db = openCurrent(copy, { readOnly: true, timeout: READ_TIMEOUT_MS });
    try {
      return catalogSources(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function openCatalogReadOptional(): Promise<DatabaseSync | null> {
  const file = indexDbFile();
  if (null !== (await statIndexDb(file))) return openCurrent(file, { readOnly: true, timeout: READ_TIMEOUT_MS });
  await readSources();
  return null === (await statIndexDb(file)) ? null : openCurrent(file, { readOnly: true, timeout: READ_TIMEOUT_MS });
}

export function deleteAllSkills(db: DatabaseSync): void {
  db.exec("DELETE FROM fts; DELETE FROM skills");
}

export function deleteSourceSkills(db: DatabaseSync, source: string): void {
  db.prepare("DELETE FROM fts WHERE rowid IN (SELECT rowid FROM skills WHERE source = ?)").run(source);
  db.prepare("DELETE FROM skills WHERE source = ?").run(source);
}

/** id -> hash of every skill of one source, read inside the write transaction. */
export function skillHashes(db: DatabaseSync, source: string): Map<string, string> {
  const rows = db.prepare("SELECT id, hash FROM skills WHERE source = ?").all(source) as { id: string; hash: string }[];
  return new Map(rows.map((r) => [r.id, r.hash]));
}

export function insertSkills(db: DatabaseSync, entries: readonly NewEntry[]): void {
  const skill = db.prepare(
    "INSERT INTO skills(id, id_lc, name, name_lc, description, source, dir, hash, manifest, frontmatter) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const fts = db.prepare("INSERT INTO fts(rowid, name, description, headings, body) VALUES (?, ?, ?, ?, ?)");
  for (const e of entries) {
    // lastInsertRowid is a bigint on the writer connection (readBigInts); it binds as is.
    const { lastInsertRowid } = skill.run(
      e.id,
      e.id.toLowerCase(),
      e.name,
      e.name.toLowerCase(),
      e.description,
      e.source,
      e.dir,
      e.revision,
      e.manifest,
      e.frontmatter,
    );
    fts.run(lastInsertRowid, e.tokens.name, e.tokens.description, e.tokens.headings, e.tokens.body);
  }
}
