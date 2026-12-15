import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { MargraveError, UsageError } from "./store-files.ts";
import type { SourceRecord } from "./store-files.ts";

const ID_RE = /^[A-Za-z0-9._-]+$/u;

/** Replace every character outside [A-Za-z0-9._-] with "-". */
export function sanitizeId(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/gu, "-");
}

export function checkId(id: string): string {
  if ("." === id || ".." === id || !ID_RE.test(id)) {
    throw new UsageError(`cannot derive a valid source id (got "${id}")`);
  }
  return id;
}

export type ParsedSpec = { kind: "local"; path: string } | { kind: "git"; url: string; subpath: string; id: string };

export function checkRef(ref: string): string {
  if ("" === ref || ref.startsWith("-")) throw new UsageError(`refused --ref "${ref}": must not be empty or start with "-"`);
  return ref;
}

function stripGit(s: string): string {
  return s.endsWith(".git") ? s.slice(0, -4) : s;
}

function gitUrlId(spec: string): string {
  let host: string;
  let rawPath: string;
  if (spec.startsWith("git@")) {
    const m = /^git@([^:/]+):(.+)$/u.exec(spec);
    if (null === m) throw new UsageError(`cannot parse git URL "${spec}"`);
    // Both groups take part in every match.
    host = m[1] as string;
    rawPath = m[2] as string;
  } else {
    let u: URL;
    try {
      u = new URL(spec);
    } catch {
      throw new UsageError(spec.startsWith("https://") ? "cannot parse HTTPS git URL" : `cannot parse git URL "${spec}"`);
    }
    host = u.hostname;
    rawPath = u.pathname;
  }
  const segs = rawPath.split("/").filter((s) => "" !== s);
  const last = segs.length - 1;
  if (0 <= last) segs[last] = stripGit(segs[last] as string);
  const id = [host, ...segs]
    .filter((s) => "" !== s)
    .map(sanitizeId)
    .join("__");
  return checkId(id);
}

/**
 * Parse a source spec. Checked in this order:
 * 1. ./ ../ / ~ : local path. 2. https:// git@ file:// : git URL. 3. owner/repo[/sub/path] : GitHub.
 */
export function parseSpec(spec: string): ParsedSpec {
  if ("" === spec) throw new UsageError("source spec is empty");
  if (spec.startsWith("-")) throw new UsageError(`refused spec "${spec}": must not start with "-"`);

  if (/^(\.\/|\.\.\/|\/|~)/u.test(spec)) {
    let p = spec;
    if ("~" === p || p.startsWith("~/")) p = path.join(homedir(), p.slice(1));
    else if (p.startsWith("~")) throw new UsageError(`unsupported spec "${spec}": only ~ and ~/path are expanded`);
    return { kind: "local", path: path.resolve(p) };
  }

  if (/^(https:\/\/|git@|file:\/\/)/u.test(spec)) {
    return { kind: "git", url: spec, subpath: "", id: gitUrlId(spec) };
  }

  const segs = spec.replace(/\/+$/u, "").split("/");
  if (2 > segs.length || segs.some((s) => "" === s)) {
    throw new UsageError(
      `unrecognized source "${spec}": use owner/repo, a git URL (https://, git@, file://), or a path starting with ./ ../ / or ~`,
    );
  }
  if (segs.some((s) => ".." === s)) throw new UsageError(`refused spec "${spec}": ".." is not allowed`);
  if (segs.some((s) => "." === s || !ID_RE.test(s))) {
    throw new UsageError(`unrecognized source "${spec}": use owner/repo[/sub/path] with letters, digits, ".", "_", "-"`);
  }
  // At least two segments, none empty: checked above.
  const owner = segs[0] as string;
  const repo = stripGit(segs[1] as string);
  if ("" === repo) throw new UsageError(`unrecognized source "${spec}"`);
  const sub = segs.slice(2);
  const id = checkId([owner, repo, ...sub].map(sanitizeId).join("__"));
  return {
    kind: "git",
    url: `https://github.com/${owner}/${repo}.git`,
    subpath: sub.join("/"),
    id,
  };
}

const INVALID_HTTPS_URL = "[invalid HTTPS URL]";

export function sanitizeSourceUrl(value: string): string {
  // Classify URL spellings that the URL parser would accept after ignoring tabs or line breaks.
  const withoutLineBreaks = value.replace(/[\t\n\r]/gu, "");
  let start = 0;
  while (32 >= withoutLineBreaks.charCodeAt(start)) start++;
  const inspected = withoutLineBreaks.slice(start).trimStart();
  if (/^https[\\/]{2}/iu.test(inspected)) return INVALID_HTTPS_URL;
  if (!/^https:/iu.test(inspected)) return value;
  try {
    const url = new URL(value);
    const authority = inspected
      .slice(6)
      .replace(/^[\\/]+/u, "")
      .split(/[/?#\\]/u, 1)[0]!;
    if (!url.username && !url.password && !authority.includes("@"))
      return inspected === value && /^https:\/\//iu.test(value) ? value : INVALID_HTTPS_URL;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return INVALID_HTTPS_URL;
  }
}

export function rejectSourceCredentials(value: string, legacy = false): void {
  const safe = sanitizeSourceUrl(value);
  if (safe !== value) {
    if (legacy) throw new MargraveError("legacy source contains HTTPS userinfo; see Legacy credential recovery in the README");
    if (INVALID_HTTPS_URL === safe) throw new UsageError("cannot parse HTTPS git URL");
    throw new UsageError("HTTPS source URLs must not contain userinfo; use a Git credential helper or SSH");
  }
}

export function localId(realPath: string): string {
  const hash = createHash("sha1").update(realPath).digest("hex").slice(0, 6);
  return checkId(`local__${sanitizeId(path.basename(realPath))}-${hash}`);
}

export function githubRepository(url: string): string | undefined {
  const match = /^(?:https:\/\/(?:[^/?#@\s]+@)?github\.com(?::443)?\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9._-]+?)(?:\.git)?\/?$/iu.exec(
    url,
  );
  if (null === match) return undefined;
  return `${match[1]}/${match[2]}`.toLowerCase();
}

export function gitRepositoryKey(url: string): string {
  const github = githubRepository(url);
  return github === undefined ? `remote:${url}` : `github:${github}`;
}

export function repositorySources(sources: readonly SourceRecord[], url: string): SourceRecord[] {
  const key = gitRepositoryKey(url);
  return sources.filter((s) => "git" === s.kind && gitRepositoryKey(s.url as string) === key);
}

const GIT_ENV_PROTOCOLS = "https:ssh:git:file";
export const qualifiedRef = (ref: string | null): ref is `refs/heads/${string}` | `refs/tags/${string}` =>
  /^refs\/(heads|tags)\//u.test(String(ref));

export const refValid = (s: string): boolean =>
  /^refs\/(heads|tags)\/./u.test(s) &&
  !s.split("").some((char) => 32 >= char.charCodeAt(0) || 127 === char.charCodeAt(0) || "~^:?*[\\".includes(char)) &&
  !s.includes("..") &&
  !s.includes("@{") &&
  !s.includes("//") &&
  !s.endsWith("/") &&
  !s.endsWith(".") &&
  s.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

export function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        // Never prompt: a missing credential must fail, not hang.
        env: { ...process.env, GIT_ALLOW_PROTOCOL: GIT_ENV_PROTOCOLS, GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout, stderr) => {
        if (null === err) {
          resolve(stdout);
          return;
        }
        const cmd = `git ${args.join(" ")}`;
        if ("ENOENT" === (err as NodeJS.ErrnoException).code) {
          reject(new MargraveError(`git was not found on PATH (command: ${cmd})`, { cause: err }));
          return;
        }
        reject(new MargraveError(`command failed: ${cmd}\n${stderr.trim() || err.message}`, { cause: err }));
      },
    );
  });
}

export async function gitClone(url: string, ref: string | null, dest: string): Promise<string> {
  const qualified = qualifiedRef(ref);
  const args = ["clone", "--depth", "1"];
  if (null !== ref && !qualified) args.push("--branch", ref);
  args.push("--", url, dest);
  await git(args);
  if (qualified) {
    await git(["-C", dest, "fetch", "--depth", "1", "origin", ref]);
    await git(["-C", dest, "checkout", "--detach", "FETCH_HEAD"]);
  }
  return (await git(["-C", dest, "rev-parse", "HEAD"])).trim();
}

export async function gitCloneCommit(url: string, commit: string, dest: string): Promise<void> {
  await git(["init", "--quiet", ...(64 === commit.length ? ["--object-format=sha256"] : []), dest]);
  await git(["-C", dest, "remote", "add", "origin", url]);
  await git(["-C", dest, "fetch", "--depth", "1", "origin", commit]);
  await git(["-C", dest, "checkout", "--detach", "FETCH_HEAD"]);
  if ((await git(["-C", dest, "rev-parse", "HEAD"])).trim() !== commit) throw new MargraveError("Git returned a different commit");
}

export async function installedRef(clone: string, ref: string | null): Promise<string> {
  if (qualifiedRef(ref)) return ref;
  if (null === ref) return (await git(["-C", clone, "symbolic-ref", "HEAD"])).trim();
  return git(["-C", clone, "symbolic-ref", "-q", "HEAD"])
    .then((head) => head.trim())
    .catch(() => `refs/tags/${ref}`);
}

export async function validateUpdateRef(ref: string | null, source: SourceRecord | undefined): Promise<void> {
  if (null === ref) return;
  if ("git" !== source?.kind) throw new UsageError("update --ref requires one Git source");
  rejectSourceCredentials(source.spec, true);
  rejectSourceCredentials(source.url as string, true);
  await validateUpdateRefSyntax(ref);
}

export async function validateUpdateRefSyntax(ref: string): Promise<void> {
  if (!qualifiedRef(ref)) throw new UsageError("update --ref requires a fully qualified Git branch or tag");
  await validateGitRef(ref, "update --ref requires a fully qualified Git branch or tag");
}

export async function validateGitRef(ref: string, message?: string): Promise<void> {
  try {
    await git(["check-ref-format", ref]);
  } catch (err) {
    if (err instanceof MargraveError && 1 === (err.cause as { code?: string | number } | undefined)?.code) {
      throw new UsageError(message ?? err.message);
    }
    throw err;
  }
}

export async function remoteRefs(url: string, ref: string, ...otherRefs: string[]): Promise<Map<string, string>> {
  const names = [ref, ...otherRefs];
  let output: string;
  try {
    output = await git(["ls-remote", "--", url, ...names, ...names.map((name) => `${name}^{}`)]);
  } catch {
    throw new MargraveError("cannot read remote tracking ref");
  }
  const found = new Map<string, string>();
  const peeled = new Map<string, string>();
  for (const line of output.trim().split("\n")) {
    const [sha, name] = line.split("\t") as [string, string?];
    if (name === undefined) continue;
    if (name.endsWith("^{}")) peeled.set(name.slice(0, -3), sha);
    else if (names.includes(name)) found.set(name, sha);
  }
  for (const [name, sha] of peeled) if (found.has(name)) found.set(name, sha);
  return found;
}

export async function trackingRef(rec: SourceRecord): Promise<string> {
  rejectSourceCredentials(rec.spec, true);
  rejectSourceCredentials(rec.url as string, true);
  const ref = rec.ref as string;
  await validateGitRef(ref);
  const refs = await remoteRefs(rec.url as string, ref);
  const sha = refs.get(ref);
  if (sha === undefined) throw new MargraveError("remote tracking ref was not found");
  return sha;
}
