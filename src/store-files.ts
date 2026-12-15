import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { TokenStrings } from "./bm25.ts";
import type { ScanOutcome } from "./safety.ts";

/** An error whose message is meant for the user. The CLI prints it and exits 1. */
export class MargraveError extends Error {}
/** A usage error. The CLI prints it and exits 2. */
export class UsageError extends Error {}
/** An error caused by the caller's input. Its message holds no server path, so a remote client may see it. */
export class RequestError extends MargraveError {}

type SourceKind = "git" | "local";

export interface SourceRecord {
  id: string;
  kind: SourceKind;
  spec: string;
  /** Git sources only. */
  url?: string;
  /** Local sources only: the absolute real path. */
  path?: string;
  /** Subdirectory inside the clone. Empty string for none. */
  subpath: string;
  ref: string | null;
  commit: string | null;
  installedAt: string;
  /** Managed Git snapshot key. */
  snapshot?: string;
  scan?: ScanOutcome;
  /** Approval of the scan for this exact locked commit. */
  reviewedScan?: string;
  selection?: string[];
}

export type IndexEntry = {
  id: string;
  name: string;
  description: string;
  source: string;
  dir: string;
  revision: string;
  manifest: string;
  frontmatter: string;
};

/** An entry to write: the row plus the token strings for the FTS columns. */
export interface NewEntry extends IndexEntry {
  tokens: TokenStrings;
}

export function home(): string {
  const env = process.env["MARGRAVE_HOME"];
  return path.resolve(env !== undefined && "" !== env ? env : path.join(homedir(), ".margrave"));
}

export const sourcesRoot = (): string => path.join(home(), "sources");
export const stagingRoot = (): string => path.join(home(), "staging");
export const reportsRoot = (): string => path.join(home(), "reports");
export const sourcesFile = (): string => path.join(home(), "sources.json");
export const indexDbFile = (): string => path.join(home(), "index.db");
export const publishedMarker = (): string => path.join(home(), "catalog-published");

export async function ensureDirs(): Promise<void> {
  await mkdir(sourcesRoot(), { recursive: true });
  await mkdir(stagingRoot(), { recursive: true });
}

/** Write a file by writing a temp file in the same directory, then renaming it. */
export async function atomicWrite(file: string, data: string, mode: "replace" | "keep" = "replace"): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fh = await open(tmp, "w");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if ("replace" === mode) await rename(tmp, file);
    else {
      try {
        await link(tmp, file);
      } catch (err) {
        if ("EEXIST" !== (err as NodeJS.ErrnoException).code) throw err;
      }
      await rm(tmp);
    }
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Open a file or a directory and flush it to durable storage. */
export async function syncPath(file: string): Promise<void> {
  const handle = await open(file, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ("ENOENT" === (err as NodeJS.ErrnoException).code) return null;
    throw err;
  }
}

/** The SHA-256 of `bytes` as lowercase hex. */
export const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export function isRecord(v: unknown): v is Record<string, unknown> {
  return "object" === typeof v && null !== v && !Array.isArray(v);
}

export function isSha256(value: unknown): value is string {
  return "string" === typeof value && /^[0-9a-f]{64}$/u.test(value);
}

/** A managed snapshot directory is named `<commit>-<16 hex>`. */
export const SNAPSHOT_KEY = /^(?:[0-9a-f]{40}|[0-9a-f]{64})-[0-9a-f]{16}$/u;

function validSourceLocation(v: Record<string, unknown>): boolean {
  if ("string" !== typeof v["id"] || !/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/u.test(v["id"])) return false;
  if ("local" === v["kind"]) return v["snapshot"] === undefined && "string" === typeof v["path"] && path.isAbsolute(v["path"]);
  return (
    "git" === v["kind"] &&
    "string" === typeof v["snapshot"] &&
    SNAPSHOT_KEY.test(v["snapshot"]) &&
    v["snapshot"].startsWith(`${String(v["commit"])}-`)
  );
}

function validSourceFields(v: Record<string, unknown>): boolean {
  if (v["selection"] !== undefined && !validSelection(v["selection"])) return false;
  if ("string" !== typeof v["spec"]) return false;
  if ("string" !== typeof v["subpath"]) return false;
  if (null !== v["commit"] && "string" !== typeof v["commit"]) return false;
  if ("string" !== typeof v["installedAt"]) return false;
  if (!validSourceLocation(v)) return false;
  if ("git" === v["kind"])
    return "string" === typeof v["url"] && "string" === typeof v["ref"] && /^refs\/(?:heads|tags)\/./u.test(v["ref"]);
  return null === v["ref"] || "string" === typeof v["ref"];
}

export function validSelection(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    0 < value.length &&
    value.every((name, i) => "string" === typeof name && "" !== name && name.trim() === name && (0 === i || value[i - 1] < name))
  );
}

export function validSource(v: unknown): v is SourceRecord {
  if (!isRecord(v) || !validSourceFields(v)) return false;
  const scan = v["scan"];
  if (scan !== undefined && ("git" !== v["kind"] || !validScan(scan))) return false;
  // Older CLIs can carry the marker forward when replacing scan metadata. It grants no baseline.
  return v["reviewedScan"] === undefined || ("git" === v["kind"] && isSha256(v["reviewedScan"]));
}

export function validScan(value: unknown): value is ScanOutcome {
  if (!isRecord(value) || "code,files,keys,overridden,tree,verdict,version" !== Object.keys(value).sort().join(",")) return false;
  if (null !== value["tree"] && !isSha256(value["tree"])) return false;
  if (!(null === value["version"] || "string" === typeof value["version"]) || "boolean" !== typeof value["overridden"]) return false;
  const verdict = value["verdict"];
  if ("failed" === verdict) {
    if (null !== value["code"] && "number" !== typeof value["code"]) return false;
  } else {
    if (!(["clean", "warn", "critical"] as unknown[]).includes(verdict)) return false;
    if (
      ("clean" === verdict && 0 !== value["code"]) ||
      ("warn" === verdict && 1 !== value["code"]) ||
      ("critical" === verdict && 2 !== value["code"])
    )
      return false;
  }
  const relative = (s: unknown): s is string =>
    "string" === typeof s && !path.isAbsolute(s) && !s.split(path.sep).some((p) => ".." === p || "" === p);
  if (!Array.isArray(value["keys"]) || !Array.isArray(value["files"])) return false;
  for (const item of value["keys"]) {
    if (!Array.isArray(item) || 2 !== item.length || "string" !== typeof item[0] || !Number.isSafeInteger(item[1]) || 1 > item[1])
      return false;
    try {
      const key: unknown = JSON.parse(item[0]);
      if (
        !Array.isArray(key) ||
        4 !== key.length ||
        !relative(key[0]) ||
        "string" !== typeof key[1] ||
        !["warn", "critical"].includes(key[2]) ||
        !isSha256(key[3])
      )
        return false;
    } catch {
      return false;
    }
  }
  return value["files"].every((item: unknown) => Array.isArray(item) && 2 === item.length && relative(item[0]) && isSha256(item[1]));
}

/** A missing file is an empty list. A malformed file is an error. */
export async function readLegacySources(raw?: string): Promise<SourceRecord[]> {
  const file = sourcesFile();
  raw ??= (await readIfExists(file)) ?? undefined;
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MargraveError(`${file} is not valid JSON. Restore a known-good backup or recover the source from a verified lock`);
  }
  if (Array.isArray(parsed)) {
    for (const [index, record] of parsed.entries()) {
      if (isRecord(record) && "string" === typeof record["id"] && (Object.hasOwn(record, "scan") || Object.hasOwn(record, "selection")))
        throw new MargraveError(
          `cannot upgrade source row ${index + 1} with scan or selection metadata. Restore a known-good backup or recover the source from a verified lock`,
        );
    }
  }
  if (!Array.isArray(parsed) || !parsed.every(validSource)) {
    throw new MargraveError(`${file} is malformed (expected a list of source records); fix or delete it`);
  }
  return parsed;
}

/** lstat, or null when the path is missing. Any other error is reported as a MargraveError, never taken as absence. */
export async function lstatIfExists(file: string): Promise<Stats | null> {
  return lstat(file).catch((err: NodeJS.ErrnoException) => {
    if ("ENOENT" === err.code) return null;
    throw new MargraveError(`cannot read ${file}: ${err.message}`);
  });
}
/** lstat, or null when the path is missing. Any other error is thrown as is. */
export async function lstatOrMissing(file: string): Promise<Stats | null> {
  return lstat(file).catch((err: NodeJS.ErrnoException) => {
    if ("ENOENT" === err.code) return null;
    throw err;
  });
}
