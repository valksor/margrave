import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { parseSpec } from "./source-git.ts";
import { scanInstalledSource } from "./source-files.ts";
import { MargraveError, isRecord, isSha256, validSelection, validSource } from "./store-files.ts";
import { catalogSources, openCatalogReadOptional } from "./catalog.ts";
import type { SourceRecord } from "./store-files.ts";

interface LockedSkill {
  id: string;
  revision: string;
}
export interface LockedSource {
  spec: string;
  id: string;
  url: string;
  subpath: string;
  ref: string;
  commit: string;
  skills: LockedSkill[];
  selection?: string[] | null;
}
export interface LockFile {
  version: 1 | 2;
  sources: LockedSource[];
}
export type PendingRestore = { source: LockedSource; record: SourceRecord; original?: string };

const malformed = (): never => {
  throw new MargraveError("lock file is malformed");
};
const keys = (value: Record<string, unknown>, expected: string[]): boolean =>
  Object.keys(value).sort().join(",") === expected.sort().join(",");
const digest = (s: string): boolean => s.startsWith("sha256:") && isSha256(s.slice(7));
const commitHash = (s: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(s);
const refValid = (s: string): boolean =>
  /^refs\/(heads|tags)\/./u.test(s) &&
  !s.split("").some((char) => 32 >= char.charCodeAt(0) || 127 === char.charCodeAt(0) || "~^:?*[\\".includes(char)) &&
  !s.includes("..") &&
  !s.includes("@{") &&
  !s.includes("//") &&
  !s.endsWith("/") &&
  !s.endsWith(".") &&
  s.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

export function checkLockUrl(value: string): void {
  if (/^https:\/\//iu.test(value)) {
    const authority = value.slice(8).split(/[/?#]/u, 1)[0]!;
    let credentials = false;
    try {
      const url = new URL(value);
      credentials = "" !== url.username || "" !== url.password;
    } catch {
      /* Identity validation handles malformed URLs. */
    }
    if (credentials || authority.includes("@") || value.includes("?") || value.includes("#"))
      throw new MargraveError("lock source URL must not contain credentials, a query, or a fragment");
  }
}

export function parseLock(value: unknown): LockFile {
  if (
    !isRecord(value) ||
    !keys(value, ["version", "sources"]) ||
    (1 !== value["version"] && 2 !== value["version"]) ||
    !Array.isArray(value["sources"])
  )
    return malformed();
  const version = value["version"];
  // Check every URL first so no identity error can expose credentials.
  for (const source of value["sources"])
    if (isRecord(source)) {
      if ("string" === typeof source["spec"]) checkLockUrl(source["spec"]);
      if ("string" === typeof source["url"]) checkLockUrl(source["url"]);
    }
  const sources = new Map<string, LockedSource>();
  for (const source of value["sources"]) {
    const parsed = parseLockedSource(source, version, sources);
    sources.set(parsed.id, parsed);
  }
  return { version, sources: [...sources.keys()].sort().map((id) => sources.get(id)!) };
}

export function validatePending(raw: unknown, source: LockedSource): PendingRestore {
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

export async function readLock(file: string): Promise<LockFile> {
  const data = await readFile(file);
  try {
    return parseLock(JSON.parse(data.toString()));
  } catch (error) {
    if (error instanceof SyntaxError) return malformed();
    throw error;
  }
}

function parseLockedSource(source: unknown, version: 1 | 2, ids: Map<string, LockedSource>): LockedSource {
  if (
    !isRecord(source) ||
    !keys(source, ["spec", "id", "url", "subpath", "ref", "commit", "skills", ...(2 === version ? ["selection"] : [])])
  )
    return malformed();
  if (2 === version && null !== source["selection"] && !validSelection(source["selection"])) return malformed();
  const { spec, id, url, subpath, ref, commit: lockedCommit, skills } = source;
  if (
    "string" !== typeof spec ||
    "string" !== typeof id ||
    "string" !== typeof url ||
    "string" !== typeof subpath ||
    "string" !== typeof ref ||
    "string" !== typeof lockedCommit ||
    !Array.isArray(skills) ||
    !refValid(ref) ||
    !commitHash(lockedCommit) ||
    ids.has(id)
  )
    return malformed();
  let parsed: { kind: "git" | "local"; id?: string; url?: string; subpath?: string };
  try {
    parsed = parseSpec(spec);
  } catch {
    throw new MargraveError("lock source does not match its install spec");
  }
  if (parsed.id !== id || parsed.url !== url || parsed.subpath !== subpath)
    throw new MargraveError("lock source does not match its install spec");
  const skillIds = new Map<string, LockedSkill>();
  for (const skill of skills) {
    if (
      !isRecord(skill) ||
      !keys(skill, ["id", "revision"]) ||
      "string" !== typeof skill["id"] ||
      !skill["id"].startsWith(`${id}/`) ||
      (1 === version && skill["id"].slice(id.length + 1).includes("/")) ||
      skill["id"].length === id.length + 1 ||
      "string" !== typeof skill["revision"] ||
      !digest(skill["revision"]) ||
      skillIds.has(skill["id"])
    )
      return malformed();
    skillIds.set(skill["id"], { id: skill["id"], revision: skill["revision"] });
  }
  const entries = [...skillIds.keys()].sort().map((skillId) => skillIds.get(skillId)!);
  const selection = source["selection"] as string[] | null | undefined;
  if (
    Array.isArray(selection) &&
    JSON.stringify(selection.map((name) => `${id}/${name}`)) !== JSON.stringify(entries.map((entry) => entry.id))
  )
    return malformed();
  return {
    spec,
    id,
    url,
    subpath,
    ref,
    commit: lockedCommit,
    skills: entries,
    ...(2 === version ? { selection } : {}),
  };
}

function lockInventory(entries: readonly { id: string; revision: string }[]): { id: string; revision: string }[] {
  const groups = Map.groupBy(entries, (entry) => entry.id);
  return [...groups.keys()].sort().flatMap((id) => groups.get(id)!.map(({ revision }) => ({ id, revision })));
}

export function sameInventory(entries: readonly { id: string; revision: string }[], locked: LockedSource): boolean {
  return JSON.stringify(lockInventory(entries)) === JSON.stringify(locked.skills);
}

export function matchesLock(rec: SourceRecord, locked: LockedSource): boolean {
  return (
    "git" === rec.kind &&
    rec.id === locked.id &&
    rec.spec === locked.spec &&
    rec.url === locked.url &&
    rec.subpath === locked.subpath &&
    rec.ref === locked.ref &&
    rec.commit === locked.commit &&
    JSON.stringify(rec.selection ?? null) === JSON.stringify(locked.selection ?? null)
  );
}

export function indexedEntries(db: DatabaseSync, id: string): { id: string; revision: string; manifest: string; dir: string }[] {
  return db.prepare("SELECT id, hash AS revision, manifest, dir FROM skills WHERE source = ? ORDER BY id").all(id) as {
    id: string;
    revision: string;
    manifest: string;
    dir: string;
  }[];
}

export async function verifyInstalled(rec: SourceRecord, locked: LockedSource, db: DatabaseSync): Promise<void> {
  try {
    const scanned = await scanInstalledSource(rec, { log: () => {} });
    const indexed = indexedEntries(db, rec.id);
    if (!sameInventory(scanned, locked) || !sameInventory(indexed, locked)) throw new Error();
    const manifests = new Map(indexed.map((e) => [e.id, JSON.stringify([e.manifest, e.dir])]));
    if (scanned.some((e) => manifests.get(e.id) !== JSON.stringify([e.manifest, e.dir]))) throw new Error();
  } catch {
    throw new MargraveError(`installed source differs from the lock: ${locked.id}`);
  }
}

export async function exportLock(selected: string[]): Promise<LockFile> {
  const db = await openCatalogReadOptional();
  if (null === db && 0 === selected.length) return { version: 2, sources: [] };
  if (null === db) throw new MargraveError("--source must be an installed Git source ID");
  try {
    const sources = catalogSources(db);
    if (0 === selected.length && sources.some((s) => "git" !== s.kind))
      throw new MargraveError("select Git sources with --source when the store contains local directories");
    const targets =
      0 === selected.length
        ? sources
        : selected.map((id) => {
            const source = sources.find((s) => s.id === id && "git" === s.kind);
            if (source === undefined) throw new MargraveError("--source must be an installed Git source ID");
            return source;
          });
    for (const rec of targets) {
      checkLockUrl(rec.spec);
      checkLockUrl(rec.url as string);
    }
    const locked: LockedSource[] = [];
    for (const rec of targets) {
      locked.push({
        spec: rec.spec,
        id: rec.id,
        url: rec.url as string,
        subpath: rec.subpath,
        ref: rec.ref as string,
        commit: rec.commit as string,
        skills: lockInventory(indexedEntries(db, rec.id)),
        selection: rec.selection ?? null,
      });
    }
    return parseLock({ version: 2, sources: locked });
  } finally {
    db.close();
  }
}
