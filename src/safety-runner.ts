import { execFile, type ExecException } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

type Sev = "warn" | "critical";

/** Show C0 and C1 control characters and DEL as \xNN. For terminal output only. */
export function esc(s: string): string {
  // oxlint-disable-next-line no-control-regex -- intentional: this escapes control characters
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

interface Execed {
  code: number | string | null;
  stdout: string;
  stderr: string;
  missing: boolean;
  /** Set instead of a scan: the vendored copy is not the pinned version. */
  refusal?: string;
  version?: string;
}

/**
 * The only ripwire margrave runs: the one that `pnpm build` (scripts/ensure-ripwire.mjs) and the release bundles
 * put in the package root.
 */
export const VENDORED_RIPWIRE = fileURLToPath(new URL("../vendor/ripwire/ripwire", import.meta.url));

/** The ripwire version that scripts/ensure-ripwire.mjs vendors. The vendored copy's VERSION stamp must equal it. */
export const PINNED_RIPWIRE = "0.7.2";

export const ENSURE_RIPWIRE = fileURLToPath(new URL("../scripts/ensure-ripwire.mjs", import.meta.url));
const execFileAsync = promisify(execFile);

async function exec(bin: string, dir: string): Promise<Omit<Execed, "missing">> {
  const child = execFileAsync(bin, ["security", `--scan-skills=${dir}`], { maxBuffer: 64 * 1024 * 1024 });
  try {
    const { stdout, stderr } = await child;
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as ExecException & { stdout: string; stderr: string };
    return { code: e.code ?? null, stdout: e.stdout, stderr: e.stderr };
  }
}

/**
 * The vendored binary when it exists and its VERSION stamp (written by scripts/ensure-ripwire.mjs) is PINNED_RIPWIRE,
 * refused (`refusal`) otherwise. `missing` is true when there is none. A vendored binary that cannot run fails like
 * any ripwire failure.
 */
export async function runRipwire(dir: string, vendored: string = VENDORED_RIPWIRE): Promise<Execed> {
  if (!existsSync(vendored)) return { code: "ENOENT", stdout: "", stderr: "", missing: true };
  const stamp = (await readFile(path.join(path.dirname(vendored), "VERSION"), "utf8").catch(() => "")).trim();
  if (stamp !== PINNED_RIPWIRE) {
    return {
      code: null,
      stdout: "",
      stderr: "",
      missing: false,
      refusal: `vendored ripwire at ${vendored} is ${"" === stamp ? "unstamped" : esc(stamp)}, not the pinned ${PINNED_RIPWIRE}. The npm package fetches it with: node ${ENSURE_RIPWIRE}`,
    };
  }
  // A vendored binary that cannot start (a broken interpreter line, for example) is a failure, not an absent ripwire.
  return { ...(await exec(vendored, dir)), missing: false, version: PINNED_RIPWIRE };
}

export interface Row {
  p: string;
  rule: string;
  sev: Sev;
}

const TAG_RE = /<([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>/gu;
const ATTR_RE = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
const ENTITY_RE = /&(?:(quot|amp|lt|gt|apos)|#(\d+)|#[xX]([0-9a-fA-F]+));/gu;
const NAMED: Record<string, string> = { quot: '"', amp: "&", lt: "<", gt: ">", apos: "'" };

function unescapeXml(s: string): string {
  return s.replace(ENTITY_RE, (whole: string, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
    // ENTITY_RE only matches the names in NAMED, and `hex` is set whenever `named` and `dec` are not.
    if (named !== undefined) return NAMED[named] as string;
    const n = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex as string, 16);
    try {
      return String.fromCodePoint(n);
    } catch {
      return whole;
    }
  });
}

function attrs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  // ATTR_RE always sets group 1, and one of groups 2 and 3.
  for (const m of raw.matchAll(ATTR_RE)) out.set(m[1] as string, unescapeXml((m[2] ?? m[3]) as string));
  return out;
}

/** Any severity other than "warn" counts as critical. */
function normSev(sev: string | undefined): Sev {
  return "warn" === sev ? "warn" : "critical";
}

type Parsed = { ok: true; rows: Row[] } | { ok: false; reason: string };

/** Parse ripwire's XML. Fails closed: output that does not add up is not trusted. */
export function parseScanXml(xml: string, code: number): Parsed {
  let root: Map<string, string> | null = null;
  const rows: Row[] = [];
  for (const m of xml.matchAll(TAG_RE)) {
    // TAG_RE always sets group 2 (the attribute text, possibly empty).
    if ("skillscan" === m[1] && null === root) root = attrs(m[2] as string);
    else if ("f" === m[1]) {
      const a = attrs(m[2] as string);
      rows.push({ p: a.get("p") ?? "", rule: a.get("rule") ?? "", sev: normSev(a.get("sev")) });
    }
  }
  if (null === root) return { ok: false, reason: "ripwire output has no <skillscan> element" };
  const declared = Number(root.get("findings"));
  if (!Number.isInteger(declared) || declared !== rows.length) {
    return {
      ok: false,
      reason: `ripwire declared findings="${root.get("findings") ?? ""}" but ${rows.length} finding row(s) were parsed`,
    };
  }
  const anyCritical = rows.some((r) => "critical" === r.sev);
  if ((2 === code || "critical" === root.get("verdict")) && !anyCritical) {
    return { ok: false, reason: "ripwire reported CRITICAL but no critical finding row was parsed" };
  }
  if (1 === code && 0 === rows.length) return { ok: false, reason: "ripwire exited 1 (WARN) but no finding row was parsed" };
  return { ok: true, rows };
}

/** A reviewed exception needs the whole report, including its closing tag. */
export function completeReport(xml: string, count: number, verdict: Sev): boolean {
  if (INVALID_XML_CHARACTER.test(xml)) return false;
  const report = xml.trim().replace(/^(?:<!--[\s\S]*?-->\s*)+/u, "");
  const tags = [...report.matchAll(TAG_RE)];
  const [root, ...rows] = tags;
  if (0 !== root?.index || "skillscan" !== root[1] || root[0].endsWith("/>")) return false;
  const header = completeAttributes(root[2]!);
  if (verdict !== header?.get("verdict") || rows.length !== count) return false;
  let end = root[0].length;
  for (const row of rows) {
    if ("f" !== row[1] || !row[0].endsWith("/>") || "" !== report.slice(end, row.index).trim()) return false;
    const finding = completeAttributes(row[2]!);
    const sev = finding?.get("sev");
    if (!finding?.get("rule") || ("warn" !== sev && "critical" !== sev)) return false;
    end = row.index + row[0].length;
  }
  return "</skillscan>" === report.slice(end).trim();
}

// oxlint-disable-next-line no-control-regex -- XML 1.0 permits only these code points.
const INVALID_XML_CHARACTER = /[^\u0009\u000a\u000d\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const XML_SPACE = /^[ \t\r\n]*$/u;
const REPORT_START = /^(?:[ \t\r\n]*<!--(?:[^-]|-(?!-))*-->)*[ \t\r\n]*/u;
const REPORT_END = /<\/skillscan>(?:[ \t\r\n]*<!--(?:[^-]|-(?!-))*-->)*[ \t\r\n]*$/u;
const SPACED_ATTR = new RegExp(`[ \\t\\r\\n]+${ATTR_RE.source.replaceAll("\\s", "[ \\t\\r\\n]")}`, "gu");

function completeAttributes(raw: string): Map<string, string> | undefined {
  const pattern = new RegExp(`\\s+${ATTR_RE.source}`, "gu");
  const values = attrs(raw);
  return "" === raw.replace(pattern, "").trim() &&
    values.size === [...raw.matchAll(pattern)].length &&
    !raw.replace(ENTITY_RE, "").includes("&") &&
    [...raw.matchAll(ENTITY_RE)].every(([entity]) => entity !== unescapeXml(entity)) &&
    [...values.values()].every((value) => !INVALID_XML_CHARACTER.test(value))
    ? values
    : undefined;
}

function preparationAttributes(raw: string): Map<string, string> | undefined {
  if (!XML_SPACE.test(raw.replace(SPACED_ATTR, "")) || raw.includes("<") || raw.includes("&#X")) return undefined;
  return completeAttributes(raw);
}

function reportCount(value: string | undefined): number {
  if (value === undefined || !/^(?:0|[1-9][0-9]*)$/u.test(value)) return -1;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : -1;
}

const counted = (value: string | undefined, name: string): string | undefined => {
  if (value === undefined || "0" === value) return undefined;
  return `${0 > reportCount(value) ? "an unknown number of" : value} ${name}`;
};

/**
 * What a ripwire scan did not check, in words, or undefined when it checked everything. ripwire reports both numbers
 * next to a clean verdict: the scripts as a root attribute that is absent at 0, the folders only on stderr.
 * `expected` is the number of skipped folders that need no message.
 */
export function describeUnscanned(stdout: string, stderr: string, expected: number): string | undefined {
  const root = [...stdout.matchAll(TAG_RE)].find((tag) => "skillscan" === tag[1]);
  const scripts = counted(root && attrs(root[2]!).get("code_not_flow_scanned"), "script file(s) for network use");
  // The tally is the last line. An earlier line can hold a file name from the scanned source.
  const skipped = [...stderr.matchAll(/(\S+) denylisted subtree\(s\) not descended/gu)].at(-1)?.[1];
  const folders = counted(skipped !== undefined && 0 < reportCount(skipped) ? String(Number(skipped) - expected) : skipped, "folder(s)");
  if (scripts === undefined && folders === undefined) return undefined;
  const parts = [scripts && `did not check ${scripts}`, folders && `skipped ${folders}`].filter((part) => part !== undefined);
  return `ripwire ${parts.join(" and ")}. Review them before you run them`;
}

function preparationDocument(xml: string): { header: Map<string, string>; rows: Row[] } | undefined {
  if (INVALID_XML_CHARACTER.test(xml)) return undefined;
  const report = xml.replace(REPORT_START, "");
  const closing = REPORT_END.exec(report);
  if (null === closing) return undefined;
  const body = report.slice(0, closing.index);
  const [root, ...tags] = body.matchAll(TAG_RE);
  if (0 !== root?.index || "skillscan" !== root[1] || root[0].endsWith("/>")) return undefined;
  const header = preparationAttributes(root[2]!);
  if (header === undefined) return undefined;
  const rows: Row[] = [];
  let end = root[0].length;
  for (const tag of tags) {
    if ("f" !== tag[1] || !tag[0].endsWith("/>") || !XML_SPACE.test(body.slice(end, tag.index))) return undefined;
    const row = preparationAttributes(tag[2]!);
    const p = row?.get("p");
    const rule = row?.get("rule");
    if (!p || !rule || "critical" !== row?.get("sev")) return undefined;
    rows.push({ p, rule, sev: "critical" });
    end = tag.index + tag[0].length;
  }
  return XML_SPACE.test(body.slice(end)) ? { header, rows } : undefined;
}

/** Use raw output for preparation, which needs complete reports and verified file counts. */
export function parsePreparationReport(xml: string, code: Execed["code"]): { files: number; rows: Row[] } | undefined {
  const document = preparationDocument(xml);
  if (document === undefined) return undefined;
  const { header, rows } = document;
  if ("ripwire.scan-skills/v1" !== header.get("schema") || header.has("capped") || header.has("shown")) return undefined;
  const files = reportCount(header.get("files"));
  if (0 > files || reportCount(header.get("findings")) !== rows.length || 0 !== reportCount(header.get("skipped") ?? "0")) return undefined;
  const expected = 0 === rows.length ? { code: 0, verdict: "clean" } : { code: 2, verdict: "critical" };
  return expected.code === code && expected.verdict === header.get("verdict") ? { files, rows } : undefined;
}
