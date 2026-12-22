// Install scan: ripwire, then margrave's own checks (skill-shape.ts). Syntax checked against `ripwire --help`: `ripwire security --scan-skills=<dir>`.
// Exit codes: 0 clean, 1 WARN, 2 CRITICAL, 3 could not read.
// stdout is `<skillscan files= findings= verdict=><f p="<abs path>:<line>" rule= sev=/>…</skillscan>`.
//
// ripwire lookup: only the vendored `vendor/ripwire/ripwire` runs (the pinned version; ensure-ripwire.mjs checks its
// SHA-256 at build, and this module checks only the VERSION stamp it writes).
//
// Git updates compare new findings with the accepted scan recorded in the catalog.
import { createHash } from "node:crypto";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { READ_NO_FOLLOW, cannotBeRead, isInside } from "./scan.ts";
import { sha256 } from "./store-files.ts";
import { MargraveError, atomicWrite, reportsRoot } from "./store.ts";
import { completeReport, describeUnscanned, ENSURE_RIPWIRE, esc, parseScanXml, runRipwire, VENDORED_RIPWIRE } from "./safety-runner.ts";
import type { Row } from "./safety-runner.ts";
import { scanShapes } from "./skill-shape.ts";
import type { ShapeFinding } from "./skill-shape.ts";
export { esc } from "./safety-runner.ts";

export interface ScanOutcome {
  /** 0 clean, 1 warn, 2 critical, over the findings of ripwire and margrave. For a failed scan, the ripwire exit code or null. */
  code: number | null;
  /** True when an explicit CLI option overrode a refusal. */
  overridden: boolean;
  version: string | null;
  verdict: "clean" | "warn" | "critical" | "failed";
  keys: [string, number][];
  files: [string, string][];
  tree: string | null;
}

interface ScanOptions {
  allowUnsafe: boolean;
  log: (msg: string) => void;
  /** Names the report file: <home>/reports/<sourceId>.xml. */
  sourceId: string;
  /** Skill directories under the scan root. Findings are grouped by them. */
  skills: readonly { name: string; dir: string }[];
  /**
   * `update` of a git source only. The accepted scan, or null when it is unavailable.
   * Left out for `install`, which has nothing to compare against.
   */
  baseline?: ScanOutcome | null;
  /** Tree hash of `dir`, taken by the caller before it scanned the skills. The scan is refused when the hash differs after ripwire. Left out for a directory that is not staged. */
  tree?: string;
  /** Only a fresh Git lock restore can offer or accept a reviewed scan. */
  review?: { commit: string; fingerprint: string | undefined };
  /** What to do about a refused critical scan when the command has no --allow-unsafe. */
  advice?: string;
  /** The vendored ripwire. Tests only: the default is the vendored binary in the package root. */
  vendored?: string;
}

type Finding = {
  /** Path relative to the real scan root. The path as reported when it is outside the root. */
  rel: string;
  /** Absolute path as reported. */
  abs: string;
  line: number;
  rule: string;
  sev: Row["sev"];
  /** Set for a finding of margrave's own checks. */
  why?: string;
} /** Key contains the relative path, rule, severity, and a hash: of the trimmed line, or of what margrave's own check covers. */ & (
  | { key: string; fileHash: string }
  | { key: null; fileHash: null }
);

/** ripwire missing, exit 3, another exit code, output that cannot be trusted, or files that margrave cannot check. */
interface FailedScan {
  status: "failed";
  code: number | null;
  reason: string;
  detail: string;
  xml: string | null;
  version: string | null;
}

/** ripwire's own result. Exit 0 is trusted without parsing. */
interface RipwireScan {
  status: "scanned";
  code: 0 | 1 | 2;
  findings: Finding[];
  xml: string;
  version: string | null;
  unscanned: string | undefined;
}

interface FoundScan {
  status: "findings";
  code: 1 | 2;
  /** ripwire's findings, then margrave's. */
  findings: Finding[];
  /** The report file: ripwire's output unchanged, then margrave's block when it found something. */
  xml: string;
  version: string | null;
  ripwire: RipwireScan;
}

type ScanResult = { status: "clean"; version: string | null; unscanned: string | undefined } | FoundScan | FailedScan;

const utf8 = new TextDecoder("utf-8", { fatal: true });

interface FileInfo {
  hash: string;
  lines: string[];
}

/**
 * Read a flagged file. Null unless it is a regular file (not a symlink) with no symlink in its path,
 * inside the real scan root, and valid UTF-8.
 */
async function readFlagged(realRoot: string, rel: string, cache: Map<string, FileInfo | null>): Promise<FileInfo | null> {
  // `has` says the entry exists, so get() does not return undefined.
  if (cache.has(rel)) return cache.get(rel) as FileInfo | null;
  let info: FileInfo | null = null;
  try {
    const abs = path.join(realRoot, rel);
    const fh = await open(abs, READ_NO_FOLLOW);
    try {
      if ((await fh.stat()).isFile() && (await realpath(abs)) === abs) {
        const buf = await fh.readFile();
        const lines = utf8.decode(buf).split("\n");
        if ("" === lines.at(-1)) lines.pop();
        info = { hash: sha256(buf), lines };
      }
    } finally {
      await fh.close();
    }
  } catch {
    info = null;
  }
  cache.set(rel, info);
  return info;
}

async function toFinding(row: Row, realRoot: string, cache: Map<string, FileInfo | null>): Promise<Finding> {
  const cut = row.p.lastIndexOf(":");
  const pathPart = 0 > cut ? row.p : row.p.slice(0, cut);
  const line = 0 > cut ? 0 : Number(row.p.slice(cut + 1));
  const base = { abs: pathPart, line, rule: row.rule, sev: row.sev };
  const rel = path.isAbsolute(pathPart) ? path.relative(realRoot, pathPart) : "";
  if ("" === rel || ".." === rel || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ...base, rel: pathPart, key: null, fileHash: null };
  }
  const info = await readFlagged(realRoot, rel, cache);
  const unreadable: Finding = { ...base, rel, key: null, fileHash: null };
  if (null === info) return unreadable;
  const text = info.lines[line - 1];
  if (text === undefined) return unreadable;
  return { ...base, rel, key: JSON.stringify([rel, row.rule, row.sev, sha256(text.trim())]), fileHash: info.hash };
}

async function toShapeFinding(shape: ShapeFinding, git: boolean): Promise<Finding> {
  const { abs, rel, line, rule, sev, why } = shape;
  const base = { abs, rel, line, rule, sev, why };
  // Only a Git source has an accepted scan. Hashing the node_modules of a local directory is slow and has no use.
  if (null === shape.hash && !git) return { ...base, key: null, fileHash: null };
  const hash = shape.hash ?? (await scanInventory(abs));
  return { ...base, key: JSON.stringify([rel, rule, sev, hash]), fileHash: shape.fileHash ?? hash };
}

const xmlAttribute = (s: string): string =>
  esc(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** margrave's findings in ripwire's format, as a block of their own: ripwire's output is evidence and stays unchanged. */
function shapeReport(shapes: readonly Finding[]): string {
  const rows = shapes.map((f) => `<f p="${xmlAttribute(f.abs)}:${f.line}" rule="${f.rule}" sev="${f.sev}"/>\n`);
  const verdict = shapes.some((f) => "critical" === f.sev) ? "critical" : "warn";
  return `\n<skillscan scanner="margrave" findings="${shapes.length}" verdict="${verdict}">\n${rows.join("")}</skillscan>\n`;
}

/** Run ripwire and margrave's own checks on `dir` and sort the result into clean, findings, or failed. */
async function runScan(dir: string, opts: ScanOptions): Promise<ScanResult> {
  let realRoot: string;
  try {
    realRoot = await realpath(dir);
  } catch {
    return { status: "failed", code: null, reason: `cannot resolve the scan root ${dir}`, detail: "", xml: null, version: null };
  }
  const ripwire = await scanRipwire(realRoot, opts.vendored ?? VENDORED_RIPWIRE);
  const git = opts.tree !== undefined;
  const shapes: Finding[] = [];
  try {
    const found = await scanShapes(realRoot, git ? null : opts.skills.map((skill) => skill.dir));
    for (const shape of found) shapes.push(await toShapeFinding(shape, git));
  } catch (err) {
    const { version, xml } = ripwire;
    const also = "failed" === ripwire.status ? `\n${ripwire.reason}\n${ripwire.detail}` : "";
    return {
      status: "failed",
      code: null,
      reason: "margrave could not check the files",
      detail: `${(err as Error).message}${also}`,
      xml,
      version,
    };
  }
  if ("failed" === ripwire.status) {
    if (0 === shapes.length) return ripwire;
    return { ...ripwire, detail: [...listed("margrave's own checks found:", shapes), ripwire.detail].join("\n") };
  }
  const findings = [...ripwire.findings, ...shapes];
  if (0 === findings.length) return { status: "clean", version: ripwire.version, unscanned: ripwire.unscanned };
  return {
    status: "findings",
    code: 2 === ripwire.code || shapes.some((f) => "critical" === f.sev) ? 2 : 1,
    findings,
    xml: 0 === shapes.length ? ripwire.xml : ripwire.xml + shapeReport(shapes),
    version: ripwire.version,
    ripwire,
  };
}

async function scanRipwire(realRoot: string, vendored: string): Promise<RipwireScan | FailedScan> {
  const r = await runRipwire(realRoot, vendored);
  const version = r.version ?? null;
  const stderr = r.stderr.trim();
  const detail = "" !== stderr ? stderr : r.stdout.trim();
  if (r.refusal !== undefined) return { status: "failed", code: null, reason: r.refusal, detail: "", xml: null, version };
  // ripwire skips .git like the other folders on its list. A local checkout has one, and it holds no skill files.
  const gitFolder = await lstat(path.join(realRoot, ".git")).then(
    (stat) => Number(stat.isDirectory()),
    () => 0,
  );
  const unscanned = describeUnscanned(r.stdout, r.stderr, gitFolder);
  if (0 === r.code) return { status: "scanned", code: 0, findings: [], xml: r.stdout, version, unscanned };
  if (r.missing)
    return {
      status: "failed",
      code: null,
      reason: `ripwire was not found at ${vendored}. The npm package fetches it with: node ${ENSURE_RIPWIRE}`,
      detail,
      xml: null,
      version,
    };
  if (3 === r.code) return { status: "failed", code: 3, reason: "ripwire could not read the files (exit 3)", detail, xml: null, version };
  if (1 !== r.code && 2 !== r.code) {
    return {
      status: "failed",
      code: "number" === typeof r.code ? r.code : null,
      reason: `ripwire failed (exit ${String(r.code)})`,
      detail,
      xml: null,
      version,
    };
  }
  const parsed = parseScanXml(r.stdout, r.code);
  if (!parsed.ok) {
    return { status: "failed", code: r.code, reason: `${parsed.reason} (exit ${r.code})`, detail, xml: r.stdout, version };
  }
  const cache = new Map<string, FileInfo | null>();
  const findings: Finding[] = [];
  for (const row of parsed.rows) findings.push(await toFinding(row, realRoot, cache));
  return { status: "scanned", code: r.code, findings, xml: r.stdout, version, unscanned };
}

/** Multiset of readable finding keys, and the hash of every readable flagged file. */
interface Baseline {
  keys: Map<string, number>;
  files: Map<string, string>;
}

function toBaseline(findings: readonly Finding[]): Baseline {
  const keys = new Map<string, number>();
  const files = new Map<string, string>();
  for (const f of findings) {
    if (null === f.key) continue;
    keys.set(f.key, (keys.get(f.key) ?? 0) + 1);
    files.set(f.rel, f.fileHash);
  }
  return { keys, files };
}

/** Split `findings` into new and known. A key is used up once per baseline occurrence. */
function diff(findings: readonly Finding[], base: Baseline): { fresh: Finding[]; changed: Finding[] } {
  const left = new Map<string | null, number>(base.keys);
  const fresh: Finding[] = [];
  const changed: Finding[] = [];
  for (const f of findings) {
    const n = left.get(f.key) ?? 0;
    if (0 < n) {
      left.set(f.key, n - 1);
      if (f.fileHash !== base.files.get(f.rel)) changed.push(f);
    } else {
      fresh.push(f);
    }
  }
  return { fresh, changed };
}

const OUTSIDE = "(outside skills)";
const MAX_RULES = 10;
const MAX_SKILLS = 10;
const MAX_NEW = 20;
const MAX_CHANGED = 10;
const MAX_DETAIL_LINES = 40;
const MAX_DETAIL_WIDTH = 500;

function ranked(counts: Map<string, number>): [string, number][] {
  return [...counts.keys()]
    .sort()
    .map((key): [string, number] => [key, counts.get(key)!])
    .sort((a, b) => b[1] - a[1]);
}

function tally(items: readonly string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

interface Compared {
  fresh: Finding[];
  changed: Finding[];
}

/** A title and the first MAX_NEW findings under it. Empty when there is none. */
function listed(title: string, findings: readonly Finding[]): string[] {
  if (0 === findings.length) return [];
  const rows = findings.slice(0, MAX_NEW).map((f) => {
    const note = f.why ?? (null === f.key ? "unreadable" : "");
    return `    ${esc(f.rel)}:${f.line}  ${esc(f.rule)}  ${f.sev}${"" === note ? "" : ` (${note})`}`;
  });
  if (findings.length > MAX_NEW) rows.push(`    … ${findings.length - MAX_NEW} more`);
  return [`  ${title}`, ...rows];
}

/** Known findings whose file differs from the accepted scan. */
function changedFiles(changed: readonly Finding[]): string[] {
  const groups = ranked(tally(changed.map((f) => JSON.stringify([f.rel, f.rule]))));
  if (0 === groups.length) return [];
  const rows = groups.slice(0, MAX_CHANGED).map(([k, n]) => {
    const [rel, rule] = JSON.parse(k) as [string, string];
    return `    ${esc(rel)} · ${esc(rule)} · ${n}`;
  });
  if (groups.length > MAX_CHANGED) rows.push(`    … ${groups.length - MAX_CHANGED} more`);
  return ["  known findings in changed files:", ...rows];
}

function summarize(findings: readonly Finding[], opts: ScanOptions, report: string, cmp: Compared | null): string {
  const crit = findings.filter((f) => "critical" === f.sev).length;
  const warn = findings.length - crit;
  const skillOf = (f: Finding): string => opts.skills.find((s) => isInside(f.abs, s.dir))?.name ?? OUTSIDE;
  const perSkill = tally(findings.map(skillOf));
  const inSkills = [...perSkill.keys()].filter((k) => k !== OUTSIDE).length;
  const counts = [0 < crit ? `${crit} critical` : "", 0 < warn ? `${warn} warn` : ""].filter((s) => "" !== s).join(", ");
  const vs = null === cmp ? "" : `; ${cmp.fresh.length} new vs accepted scan`;
  const lines = [`scan: ${0 < crit ? "CRITICAL" : "WARN"} — ${findings.length} finding(s) (${counts}) in ${inSkills} skill(s)${vs}`];

  const rules = ranked(tally(findings.map((f) => esc(f.rule))));
  lines.push(
    `  by rule:   ${rules
      .slice(0, MAX_RULES)
      .map(([k, n]) => `${k} ${n}`)
      .join(" · ")}${rules.length > MAX_RULES ? " · …" : ""}`,
  );
  const skills = ranked(new Map([...perSkill].map(([k, n]) => [esc(k), n] as [string, number])));
  lines.push(
    `  top skills: ${skills
      .slice(0, MAX_SKILLS)
      .map(([k, n]) => `${k} ${n}`)
      .join(" · ")}`,
  );

  if (null === cmp) {
    const own = findings.filter((f) => f.why !== undefined);
    lines.push(...listed("found by margrave's own checks:", own));
  } else lines.push(...listed("new findings:", cmp.fresh), ...changedFiles(cmp.changed));
  lines.push(`  full report: ${report}`);
  return lines.join("\n");
}

/** ripwire's own stderr or non-XML output, escaped, up to 40 lines. */
function clipDetail(detail: string): string {
  if ("" === detail) return "";
  const all = detail.split("\n");
  const shown = all.slice(0, MAX_DETAIL_LINES).map((l) => {
    const e = esc(l);
    return e.length > MAX_DETAIL_WIDTH ? `${e.slice(0, MAX_DETAIL_WIDTH)}…` : e;
  });
  if (all.length > MAX_DETAIL_LINES) shown.push(`… ${all.length - MAX_DETAIL_LINES} more line(s)`);
  return `\n${shown.join("\n")}`;
}

const critical = (res: FoundScan): string =>
  2 === res.ripwire.code ? "ripwire found CRITICAL findings (exit 2)" : "margrave found CRITICAL findings";

/** ripwire's own output must be complete for its own exit code, whatever margrave found next to it. */
const completeRipwire = ({ code, xml, findings }: RipwireScan): boolean =>
  0 === code || completeReport(xml, findings.length, 1 === code ? "warn" : "critical");

function reviewFingerprint(opts: ScanOptions, tree: string | null, res: FoundScan): string | undefined {
  if (
    opts.review === undefined ||
    null === tree ||
    null === res.version ||
    2 !== res.code ||
    !completeRipwire(res.ripwire) ||
    res.findings.some((f) => null === f.key || f.rule.startsWith("SCAN-INCOMPLETE:"))
  )
    return undefined;
  const findings = res.findings.map((f) => JSON.stringify([f.line, f.key])).sort();
  return sha256(JSON.stringify([opts.sourceId, opts.review.commit, tree, res.version, findings]));
}

/**
 * Scan `dir` with ripwire and margrave's own checks. A clean scan continues silently and a WARN scan continues after a summary.
 * With a baseline (`update`), only new critical or unreadable findings refuse. Without one, exit 2,
 * exit 3, any other code, output that cannot be parsed, or ripwire missing refuses.
 * `allowUnsafe` overrides a refusal.
 */
export async function scanWithRipwire(dir: string, opts: ScanOptions): Promise<ScanOutcome> {
  const before = opts.tree ?? null;
  const res = await runScan(dir, opts);
  // shortcut: the two hashes compare only their edges, so a change made and undone between them is not seen. Upgrade when a caller passes `tree` for a directory another identity can write.
  if (null !== before && before !== (await scanInventory(dir))) throw new MargraveError("staged skills changed during scan");
  if (null === opts.baseline || "failed" === opts.baseline?.verdict || null === opts.baseline?.tree)
    opts.log("scan: no accepted baseline. Applying install rules");
  const unscanned = "findings" === res.status ? res.ripwire.unscanned : "clean" === res.status ? res.unscanned : undefined;
  if (unscanned !== undefined) opts.log(`scan: ${unscanned}`);
  const base = "findings" === res.status ? toBaseline(res.findings) : toBaseline([]);
  const outcome: ScanOutcome = {
    code: "clean" === res.status ? 0 : res.code,
    overridden: false,
    version: res.version,
    verdict: "clean" === res.status ? "clean" : "failed" === res.status ? "failed" : 1 === res.code ? "warn" : "critical",
    keys: [...base.keys],
    files: [...base.files],
    tree: before,
  };
  const approved = opts.review?.fingerprint;
  if ("clean" === res.status) {
    if (approved !== undefined) throw new MargraveError("reviewed scan fingerprint does not match the scan");
    return outcome;
  }

  const reportFile = path.join(reportsRoot(), `${opts.sourceId}.xml`);
  if ("failed" === res.status) {
    if (null !== res.xml) await atomicWrite(reportFile, res.xml);
    if (approved !== undefined) throw new MargraveError(res.reason + clipDetail(res.detail));
    return refuseOrOverride(res.reason + clipDetail(res.detail), outcome, opts);
  }
  await atomicWrite(reportFile, res.xml);

  return applyFindings(res, outcome, opts, reportFile, approved);
}

async function applyFindings(
  res: FoundScan,
  outcome: ScanOutcome,
  opts: ScanOptions,
  reportFile: string,
  approved: string | undefined,
): Promise<ScanOutcome> {
  const fingerprint = reviewFingerprint(opts, outcome.tree, res);
  if (fingerprint !== undefined) {
    reportFile = path.join(reportsRoot(), "reviewed", `${fingerprint}.xml`);
    await atomicWrite(reportFile, res.xml, "keep");
  }
  if (approved !== undefined || fingerprint !== undefined) {
    const approvalSummary = summarize(res.findings, opts, reportFile, null);
    if (approved === undefined)
      throw new MargraveError(
        `refused: ${critical(res)}\n${approvalSummary}\nreviewed scan fingerprint: ${fingerprint}\nReview the report before using --accept-scan.`,
      );
    if (approved !== fingerprint) throw new MargraveError(`reviewed scan fingerprint does not match the scan\n${approvalSummary}`);
    opts.log(`${approvalSummary}\naccepted reviewed scan: ${approved}`);
    // Keep the full report, but do not grant an update baseline from this approval.
    return { ...outcome, overridden: true, keys: [], files: [] };
  }

  // Compare with the recorded accepted scan, never with mutable installed files.
  let cmp: Compared | null = null;
  if (opts.baseline !== undefined && null !== opts.baseline && "failed" !== opts.baseline.verdict && null !== opts.baseline.tree) {
    const baseline = { keys: new Map(opts.baseline.keys), files: new Map(opts.baseline.files) };
    cmp = diff(res.findings, baseline);
  }

  const summary = summarize(res.findings, opts, reportFile, cmp);
  if (null === cmp) {
    if (1 === res.code) {
      opts.log(summary);
      return outcome;
    }
    return refuseOrOverride(`${critical(res)}\n${summary}`, outcome, opts);
  }
  if (cmp.fresh.some((f) => "critical" === f.sev || null === f.key)) {
    return refuseOrOverride(`new critical or unreadable findings that are not in the accepted scan\n${summary}`, outcome, opts);
  }
  opts.log(summary);
  return outcome;
}

export async function scanInventory(dir: string): Promise<string> {
  const hash = createHash("sha256");
  async function visit(root: string, rel: string): Promise<void> {
    const entries = await readdir(root, { withFileTypes: true });
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    for (const name of [...byName.keys()].sort()) {
      const entry = byName.get(name)!;
      const file = path.join(root, name);
      const child = "" === rel ? name : `${rel}/${name}`;
      if (entry.isDirectory()) {
        hash.update(JSON.stringify([child, "dir"]));
        await visit(file, child);
      } else if (entry.isSymbolicLink()) hash.update(JSON.stringify([child, "link", await readlink(file)]));
      else if (entry.isFile()) {
        const handle = await open(file, READ_NO_FOLLOW);
        try {
          if (!(await handle.stat()).isFile()) throw new MargraveError("staged skills changed during scan");
          const content = createHash("sha256");
          for await (const chunk of handle.createReadStream({ autoClose: false })) content.update(chunk as Buffer);
          hash.update(JSON.stringify([child, "file", content.digest("hex")]));
        } finally {
          await handle.close();
        }
      } else throw new MargraveError("staged skills changed during scan");
    }
  }
  try {
    await visit(dir, "");
    return hash.digest("hex");
  } catch (err) {
    // Not "remove it from the source": on a snapshot that only makes the next run disagree with the lock.
    const report = cannotBeRead(dir, err);
    if (null === report) throw err;
    throw new MargraveError(`${report} Make it readable.`, { cause: err });
  }
}

function refuseOrOverride(message: string, outcome: ScanOutcome, opts: ScanOptions): ScanOutcome {
  if (opts.allowUnsafe) {
    opts.log(`--allow-unsafe: overriding refusal (${message})`);
    return { ...outcome, overridden: true };
  }
  // A failed scan has nothing to accept, so its own message is the advice.
  const advice =
    opts.advice === undefined
      ? "re-run with --allow-unsafe to override for this one command"
      : "failed" === outcome.verdict
        ? ""
        : opts.advice;
  throw new MargraveError(`refused: ${message}${"" === advice ? "" : `\n${advice}`}`);
}
