// SKILL.md discovery, frontmatter parsing, headings.
import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { buildFieldTokens } from "./bm25.ts";
import { READ_NO_FOLLOW, hashSkillFile, listFiles } from "./skill-files.ts";
import { MargraveError } from "./store-files.ts";
import type { TokenStrings } from "./bm25.ts";

export { READ_NO_FOLLOW } from "./skill-files.ts";

export interface ScannedSkill {
  name: string;
  description: string;
  /** Absolute path of the skill directory as walked (under the scan root). */
  dir: string;
  revision: string;
  manifest: ManifestEntry[];
  frontmatter: string;
  /** Token strings for the FTS columns, built from name, description, headings, and body. */
  tokens: TokenStrings;
}

export interface ManifestEntry {
  path: string;
  digest: string;
  size: number;
}

interface ScanResult {
  skills: ScannedSkill[];
  warnings: string[];
  duplicates: string[];
}

/** True when `child` is `parent` or inside it. Compares with a trailing separator. */
export function isInside(child: string, parent: string): boolean {
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child === parent || child.startsWith(prefix);
}

interface ParsedSkillMd {
  /** Raw frontmatter text between the fences, or null when there is none. */
  rawFrontmatter: string | null;
  body: string;
}

/** Split SKILL.md into the raw frontmatter block and the body. */
export function splitSkillMd(text: string): ParsedSkillMd {
  const src = text.replace(/^﻿/u, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(src);
  if (null === m) {
    const empty = /^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/u.exec(src);
    if (null !== empty) return { rawFrontmatter: "", body: src.slice(empty[0].length) };
    return { rawFrontmatter: null, body: src };
  }
  // Group 1 always takes part in a match, so it is a string here.
  return { rawFrontmatter: m[1] as string, body: src.slice(m[0].length) };
}

/** Markdown headings outside fenced code blocks. */
export function extractHeadings(body: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/u)) {
    // Backtick info strings cannot contain backticks; group 2 marks a whitespace-only suffix.
    const f = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(?:([ \t]*$)|)/u.exec(line);
    if (null !== f) {
      const marker = f[1] as string;
      if (null === fence) fence = marker;
      else if (f[2] !== undefined && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (null !== fence) continue;
    const h = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
    if (null !== h) out.push(h[1] as string);
  }
  return out;
}

type Parsed = { ok: true; skill: Omit<ScannedSkill, "dir" | "manifest" | "frontmatter" | "revision"> } | { ok: false; reason: string };

export const parseFrontmatter: (raw: string) => unknown = parse;

/** Parse the text of a SKILL.md. The parser's tests use this entry; the scan itself parses parts it has already split. */
export function parseSkillMd(text: string): Parsed {
  return parseParts(splitSkillMd(text));
}

function parseParts({ rawFrontmatter, body }: ParsedSkillMd): Parsed {
  if (null === rawFrontmatter) return { ok: false, reason: "no frontmatter" };
  let fm: unknown;
  try {
    fm = parseFrontmatter(rawFrontmatter);
  } catch (err) {
    return { ok: false, reason: `frontmatter is not valid YAML (${(err as Error).message.split("\n")[0]})` };
  }
  if ("object" !== typeof fm || null === fm || Array.isArray(fm)) {
    return { ok: false, reason: "frontmatter is not a mapping" };
  }
  const rec = fm as Record<string, unknown>;
  const name = rec["name"];
  const description = rec["description"];
  if ("string" !== typeof name || "" === name.trim()) return { ok: false, reason: "missing name" };
  if ("string" !== typeof description || "" === description.trim()) {
    return { ok: false, reason: "missing description" };
  }
  const headings = extractHeadings(body);
  return {
    ok: true,
    skill: {
      name: name.trim(),
      description: description.trim(),
      tokens: buildFieldTokens({ name, description, headings, body }),
    },
  };
}

interface ScanState {
  followSymlinks: boolean;
  boundary: string;
  visited: Set<string>;
  duplicates: Set<string>;
  skills: Map<string, ScannedSkill>;
  warnings: string[];
}

async function buildSkillManifest(dir: string, skillBytes: Buffer): Promise<{ manifest: ManifestEntry[]; revision: string }> {
  const manifest: ManifestEntry[] = [];
  for (const rel of await listFiles(dir, true)) {
    const fingerprint =
      "SKILL.md" === rel
        ? { digest: `sha256:${createHash("sha256").update(skillBytes).digest("hex")}`, size: skillBytes.length }
        : await hashSkillFile(dir, rel);
    manifest.push({ path: rel, ...fingerprint });
  }
  if (!manifest.some((entry) => "SKILL.md" === entry.path)) throw new Error("SKILL.md disappeared during manifest construction");
  const revision = `sha256:${createHash("sha256")
    .update(JSON.stringify(manifest.map((e) => [e.path, e.digest, e.size])))
    .digest("hex")}`;
  return { manifest, revision };
}

async function ingestSkill(state: ScanState, dir: string, skillMdIsSymlink: boolean): Promise<void> {
  const file = path.join(dir, "SKILL.md");
  if (skillMdIsSymlink) {
    state.warnings.push(`skipped ${file}: SKILL.md is a symlink`);
    return;
  }
  const realDir = await realpath(dir);
  if (!state.followSymlinks && !isInside(realDir, state.boundary)) {
    state.warnings.push(`skipped ${dir}: resolves outside the source`);
    return;
  }
  let bytes: Buffer;
  const fh = await open(file, READ_NO_FOLLOW);
  try {
    if (!(await fh.stat()).isFile()) {
      state.warnings.push(`skipped ${file}: not a regular file`);
      return;
    }
    bytes = await fh.readFile();
  } finally {
    await fh.close();
  }
  const text = bytes.toString("utf8");
  const parts = splitSkillMd(text);
  const parsed = parseParts(parts);
  if (!parsed.ok) {
    state.warnings.push(`skipped ${file}: ${parsed.reason}`);
    return;
  }
  if (state.skills.has(parsed.skill.name)) {
    state.duplicates.add(parsed.skill.name);
    state.warnings.push(`skipped ${file}: duplicate skill name "${parsed.skill.name}" in this source`);
    return;
  }
  const collected = await buildSkillManifest(dir, bytes);
  state.skills.set(parsed.skill.name, { ...parsed.skill, ...collected, frontmatter: parts.rawFrontmatter as string, dir });
}

async function walkSource(state: ScanState, dir: string): Promise<void> {
  const realDir = await realpath(dir);
  if (state.visited.has(realDir)) return;
  state.visited.add(realDir);
  const entries = await readdir(dir, { withFileTypes: true });
  const entriesByName = new Map(entries.map((entry) => [entry.name, entry]));
  const skillMd = entriesByName.get("SKILL.md");
  if (skillMd !== undefined) {
    await ingestSkill(state, dir, skillMd.isSymbolicLink());
    return;
  }
  for (const name of [...entriesByName.keys()].sort()) {
    const entry = entriesByName.get(name)!;
    if (".git" === name.toLowerCase() || "node_modules" === name) continue;
    const child = path.join(dir, name);
    if (entry.isDirectory()) {
      await walkSource(state, child);
    } else if (entry.isSymbolicLink()) {
      const st = await stat(child).catch((err: NodeJS.ErrnoException) => {
        if ("ENOENT" !== err.code) throw err;
        return null;
      });
      if (null === st && !state.followSymlinks) state.warnings.push(`skipped symlink ${child} (its target is not in the source)`);
      if (null === st || !st.isDirectory()) continue;
      if (state.followSymlinks) await walkSource(state, child);
      else state.warnings.push(`skipped symlink ${child} (git sources follow no symlinks)`);
    }
  }
}

/**
 * Walk `root` for skill directories (a directory that holds a SKILL.md). Local sources follow directory
 * symlinks, Git sources follow none. `boundary`, Git sources only, is the directory that every skill must
 * stay inside, by realpath. Defaults to the scan root. A git source with a subpath passes the clone root.
 * It cannot fire today: for Git sources the walk descends real directories only, and `resolveScanRoot`
 * keeps the root inside the clone. It stays as a second guard for Git sources.
 * An entry that exists but cannot be read rejects the scan with a MargraveError that names the entry
 * and the way out. The system error is its `cause`.
 */
export async function scanSource(root: string, followSymlinks: boolean, boundary?: string): Promise<ScanResult> {
  try {
    const realRoot = await realpath(root);
    const state: ScanState = {
      followSymlinks,
      boundary: boundary !== undefined ? await realpath(boundary) : realRoot,
      visited: new Set(),
      duplicates: new Set(),
      skills: new Map(),
      warnings: [],
    };
    await walkSource(state, root);
    const skills = [...state.skills.keys()].sort().map((name) => state.skills.get(name)!);
    return { skills, warnings: state.warnings, duplicates: [...state.duplicates].sort() };
  } catch (err) {
    throw unreadable(root, err);
  }
}

/** The scan's failure with its source named in front of it. The failure itself is kept as the cause. */
export function scanFailure(id: string, err: unknown): MargraveError {
  return new MargraveError(`${id}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/**
 * The start of the report for an entry that cannot be read: the entry, by its path inside `root`, and the code.
 * Null for anything else. A missing `root` passes on as the system error: `reindex` tells a missing snapshot by it.
 */
export function cannotBeRead(root: string, err: unknown): string | null {
  const failure = err as NodeJS.ErrnoException | null | undefined;
  const code = failure?.code;
  if ("string" !== typeof code) return null;
  if (("ENOENT" === code || "ENOTDIR" === code) && (failure as NodeJS.ErrnoException).path === root) return null;
  const entry = path.relative(root, (failure as NodeJS.ErrnoException).path ?? root) || ".";
  return `${entry} cannot be read (${code}).`;
}

/** The scan's failure as the user needs it. Anything that is not an unreadable entry passes unchanged. */
function unreadable(root: string, err: unknown): unknown {
  const report = cannotBeRead(root, err);
  if (null === report) return err;
  return new MargraveError(`${report} Make it readable or remove it from the source.`, { cause: err });
}
