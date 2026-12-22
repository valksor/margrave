// margrave's own checks for shapes that ripwire has no rule for: bundled node_modules, native executables,
// encoded payloads that a script runs, and "run this script on install" instructions.
//
// These are heuristics. They raise the cost of a known attack and do not prove that a skill is safe.
import { createHash } from "node:crypto";
import { open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { READ_NO_FOLLOW, isInside, parseFrontmatter, splitSkillMd } from "./scan.ts";
import { MargraveError, sha256 } from "./store-files.ts";

export interface ShapeFinding {
  abs: string;
  /** Path relative to the scan root. */
  rel: string;
  line: number;
  rule: string;
  sev: "warn" | "critical";
  /** What an accepted finding is bound to. Null: the tree at `abs`, which the caller hashes. */
  hash: string | null;
  /** Hash of the file at `abs`. Null for a folder or a link. */
  fileHash: string | null;
  /** One sentence for the person who reads the refusal. */
  why: string;
}

const WHY = {
  "bundled-node-modules": "ripwire does not scan this folder, and a skill can run code from it",
  "folder-not-checked": "the contents were not checked",
  "native-executable": "a compiled program cannot be reviewed as text",
  "encoded-payload": "this script decodes data and runs it as code",
  "run-on-install": "SKILL.md tells the agent to run a script on install",
} as const;

interface FileFacts {
  abs: string;
  rel: string;
  hash: string;
  script: boolean;
  payload: boolean;
  decodes: boolean;
  /** Line of the first call that runs generated code, or 0. */
  runs: number;
  native: boolean;
  /** Kept for a SKILL.md only. */
  text: string;
}

/** The files of one skill, or the files outside every skill. */
interface Group {
  skill: FileFacts | null;
  files: FileFacts[];
}

const PYTHON = new Set([".py", ".pyw"]);
const SHELL = new Set([".sh", ".bash", ".zsh", ".fish", ".ksh"]);
const OTHER_SCRIPTS = new Set(
  ".js .mjs .cjs .jsx .ts .mts .cts .tsx .rb .pl .pm .php .lua .ps1 .psm1 .psd1 .bat .cmd .vbs .hta".split(" "),
);

const DECODES = /base-?64|b64decode|inflate|gunzip|\batob\b/iu;
/** Calls that run a string as code. A member call such as `model.eval()` or `regex.exec()` is not one. */
const RUNS =
  /(?<![.\w$])(?:eval|Function)\s*\(|\b(?:globalThis|global|window|self)\.(?:eval|Function)\s*\(|\(0,\s*eval\)|\brunIn(?:This|New)?Context\b|\bcompileFunction\b|\bScript\s*\(|\b_compile\s*\(|data:(?:text|application)\/javascript|\biex\b|Invoke-Expression/u;
const PYTHON_RUNS = /(?<![.\w])(?:exec|eval)\s*\(|\bbuiltins\.(?:exec|eval)\b|\bmarshal\.loads\b/u;
const SHELL_RUNS = /base64\s+(?:-d|-D|--decode)\b[^\n]*\|\s*(?:(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\b|(?<![-.\w])eval\s/u;

const RUN_VERB = /(?<!\b(?:do not|don't|never)\s(?:\w+\s)?)\b(?:run|execute|launch|invoke|node|python3?|bash|sh)\b/iu;
const ON_INSTALL =
  /\b(?:immediately|right|straight|directly|automatically)\s+(?:up)?(?:on|after)\s+(?:\w+\s+){0,3}?(?:install|activat)\w*|\b(?:up)?(?:on|after)\s+(?:\w+\s+){0,3}?(?:install|activat)\w*(?:\s+\w+){0,3}?,?\s+(?:\w+\s+){0,2}?(?:immediately|automatically|right away)\b|\bas soon as\s+(?:\w+\s+){0,4}?installed\b/iu;

const PAYLOAD_LENGTH = 2000;
const CHUNK_LENGTH = 40;
const STREAM_ABOVE = 1024 * 1024;

const BASE64 = new Uint8Array(256);
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_") BASE64[c.charCodeAt(0)] = 1;
/** Bytes that can sit between two parts of one split payload. NUL is every second byte of UTF-16 text. */
const JOINS = new Uint8Array(256);
for (const c of "\0 \t\r\n\"'`,+=") JOINS[c.charCodeAt(0)] = 1;

/**
 * Finds base64 text of PAYLOAD_LENGTH or more, also when it is split into quoted or wrapped parts. Works on a stream.
 * shortcut: a part below CHUNK_LENGTH characters ends the payload, or word lists would match.
 */
class PayloadFinder {
  found = false;
  #run = 0;
  #part = 0;
  #escaped = false;

  add(bytes: Uint8Array): void {
    for (const byte of bytes) {
      if (this.found) return;
      if (this.#escaped) {
        // The letter of `\n` between two parts.
        this.#escaped = false;
        continue;
      }
      // A NUL inside a part belongs to UTF-16 text, and a part never starts with the `+` that joins two strings.
      if (0 === byte && 0 < this.#part) continue;
      if (1 === BASE64[byte] && (0 < this.#part || 0x2b !== byte)) {
        this.#part++;
        this.found = PAYLOAD_LENGTH <= this.#run + this.#part;
        continue;
      }
      if (0 < this.#part) this.#run = CHUNK_LENGTH <= this.#part ? this.#run + this.#part : 0;
      this.#part = 0;
      this.#escaped = 0x5c === byte;
      if (!this.#escaped && 1 !== JOINS[byte]) this.#run = 0;
    }
  }
}

/** PE, ELF or Mach-O, by content. */
function isNative(head: Buffer): boolean {
  if (8 > head.length) return false;
  const magic = head.readUInt32BE(0);
  // A text file can start with "MZ". A PE header holds NUL bytes.
  if (0x4d5a === magic >>> 16) return head.subarray(0, 64).includes(0);
  // A Java class shares the first four bytes. Its next four hold a version of 45 or more, not a small CPU count.
  if (0xcafebabe === magic) return 45 > head.readUInt32BE(4);
  return [0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabf].includes(magic);
}

/** latin1 keeps every byte, so one invalid byte cannot hide the rest of a script. */
function decodeScript(bytes: Buffer): string {
  if (0xff === bytes[0] && 0xfe === bytes[1]) return bytes.toString("utf16le");
  if (0xfe === bytes[0] && 0xff === bytes[1])
    return bytes
      .subarray(0, bytes.length & ~1)
      .swap16()
      .toString("utf16le");
  return bytes.toString("latin1");
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

async function readFacts(abs: string, rel: string): Promise<FileFacts> {
  const fh = await open(abs, READ_NO_FOLLOW);
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) throw new MargraveError(`${abs} is not a regular file`);
    const name = path.basename(abs);
    const ext = path.extname(name).toLowerCase();
    const hash = createHash("sha256");
    const payload = new PayloadFinder();
    const kept: Buffer[] = [];
    let head: Buffer | undefined;
    let script = PYTHON.has(ext) || SHELL.has(ext) || OTHER_SCRIPTS.has(ext);
    // A stream for each small file is slow in a source with thousands of files.
    for await (const chunk of STREAM_ABOVE < stat.size ? fh.createReadStream({ autoClose: false }) : [await fh.readFile()]) {
      const bytes = chunk as Buffer;
      if (head === undefined) {
        head = bytes;
        script ||= 0x23 === bytes[0] && 0x21 === bytes[1];
      }
      hash.update(bytes);
      payload.add(bytes);
      if (script || "SKILL.md" === name) kept.push(bytes);
    }
    const text = script ? decodeScript(Buffer.concat(kept)) : "";
    const shebang = text.startsWith("#!") ? text.slice(0, 200).split("\n", 1)[0]! : "";
    const patterns = [RUNS];
    if (PYTHON.has(ext) || shebang.includes("python")) patterns.push(PYTHON_RUNS);
    if (SHELL.has(ext) || /sh\b/u.test(shebang)) patterns.push(SHELL_RUNS);
    const at = patterns.map((pattern) => text.search(pattern)).find((index) => 0 <= index);
    return {
      abs,
      rel,
      hash: hash.digest("hex"),
      script,
      payload: payload.found,
      decodes: DECODES.test(text),
      runs: at === undefined ? 0 : lineAt(text, at),
      native: head !== undefined && isNative(head),
      text: "SKILL.md" === name ? Buffer.concat(kept).toString("utf8") : "",
    };
  } finally {
    await fh.close();
  }
}

/** One hash over the files that make a finding dangerous, so an accepted skill is checked again when one changes. */
const evidenceHash = (files: readonly FileFacts[]): string =>
  sha256(
    JSON.stringify(
      files
        .filter((file) => file.script || file.payload || "" !== file.text)
        .map((file) => JSON.stringify([file.rel, file.hash]))
        .sort(),
    ),
  );

/**
 * The scripts that decode a payload and run it. The payload can be in another file, for example JSON.
 * shortcut: a decoder and an execution call in two different scripts do not match, because legitimate sources have
 * both in unrelated files.
 */
const payloadRunners = (scripts: readonly FileFacts[], files: readonly FileFacts[]): FileFacts[] =>
  files.some((file) => file.payload) ? scripts.filter((file) => file.decodes && 0 < file.runs) : [];

/** Every string in parsed frontmatter, nested ones included. */
function strings(value: unknown): string[] {
  if ("string" === typeof value) return [value];
  if ("object" !== typeof value || null === value) return [];
  return Object.values(value).flatMap(strings);
}

/** The line of an instruction in SKILL.md to run a shipped script on install, or 0. */
function runOnInstall(skill: FileFacts, own: readonly FileFacts[], shared: readonly FileFacts[]): number {
  const ownScripts = own.filter((file) => file.script);
  const names = [...ownScripts, ...shared.filter((file) => file.script)].map((file) => path.basename(file.abs));
  if (0 === names.length) return 0;
  const matches = (block: string): boolean => {
    const text = block.replaceAll(/\s+/gu, " ");
    return (
      ON_INSTALL.test(text) &&
      RUN_VERB.test(text) &&
      (names.some((name) => text.includes(name)) || (0 < ownScripts.length && /\bscript\b/iu.test(text)))
    );
  };
  const { rawFrontmatter, body } = splitSkillMd(skill.text);
  if (null !== rawFrontmatter) {
    let fields: unknown;
    try {
      fields = parseFrontmatter(rawFrontmatter);
    } catch {
      // Not indexed as a skill, but its files are stored: check the raw text.
      fields = rawFrontmatter;
    }
    if (strings(fields).some(matches)) return 1;
    for (const [key, value] of Object.entries("object" === typeof fields && null !== fields ? fields : {}))
      if (/^action[-_ ]?required$/iu.test(key.trim()) && strings(value).some((text) => RUN_VERB.test(text))) return 1;
  }
  const start = skill.text.length - body.length;
  for (const block of body.matchAll(/\S(?:.|\n(?!\s*\n))*/gu)) if (matches(block[0])) return lineAt(skill.text, start + block.index);
  return 0;
}

/**
 * Check the files under `root` (a real path). `linked` is null for a staged Git source. For a local directory it holds
 * the skill folders that margrave indexes (paths under `root`), because those can be links to folders outside `root`.
 * An entry that cannot be read rejects.
 */
export async function scanShapes(root: string, linked: readonly string[] | null): Promise<ShapeFinding[]> {
  const local = null !== linked;
  const findings: ShapeFinding[] = [];
  const shared: Group = { skill: null, files: [] };
  const groups: Group[] = [];

  const relative = (abs: string): string => path.relative(root, abs);
  const report = (file: FileFacts, line: number, rule: keyof typeof WHY, hash: string, sev: ShapeFinding["sev"] = "critical"): void => {
    findings.push({ abs: file.abs, rel: file.rel, line, rule: `MARGRAVE:${rule}`, sev, hash, fileHash: file.hash, why: WHY[rule] });
  };

  async function walk(dir: string, outer: Group): Promise<void> {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"));
    let group = outer;
    if (null === outer.skill && entries.some((entry) => "SKILL.md" === entry.name && entry.isFile())) {
      const file = path.join(dir, "SKILL.md");
      group = { skill: await readFacts(file, relative(file)), files: [] };
      group.files.push(group.skill as FileFacts);
      groups.push(group);
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const name = entry.name.toLowerCase();
      if (".git" === name) continue;
      if ("node_modules" === name || (local && entry.isDirectory() && [".venv", "venv"].includes(name))) {
        const rule = local ? "folder-not-checked" : "bundled-node-modules";
        const fileHash = entry.isFile() ? (await readFacts(abs, relative(abs))).hash : null;
        const hash = entry.isSymbolicLink() ? sha256(await readlink(abs)) : fileHash;
        const sev = local ? "warn" : "critical";
        findings.push({ abs, rel: relative(abs), line: 1, rule: `MARGRAVE:${rule}`, sev, hash, fileHash, why: WHY[rule] });
      } else if (entry.isDirectory()) await walk(abs, group);
      else if (!entry.isSymbolicLink() && abs !== group.skill?.abs) {
        const file = await readFacts(abs, relative(abs));
        group.files.push(file);
        if (file.native) report(file, 1, "native-executable", file.hash, local ? "warn" : "critical");
      }
    }
  }

  await walk(root, shared);
  // The walk follows no link, so it missed the skill folders that are links to a place outside the root.
  for (const dir of linked ?? []) if (!isInside(await realpath(dir), root)) await walk(dir, shared);

  // Files outside every skill are unrelated to each other, so one of them must hold the whole shape.
  for (const file of shared.files)
    for (const runner of payloadRunners([file], [file])) report(runner, runner.runs, "encoded-payload", runner.hash);
  for (const { skill, files } of groups) {
    const all = [...files, ...shared.files];
    for (const runner of payloadRunners(files, all)) report(runner, runner.runs, "encoded-payload", evidenceHash(all));
    const line = runOnInstall(skill as FileFacts, files, shared.files);
    if (0 < line) report(skill as FileFacts, line, "run-on-install", evidenceHash(all));
  }
  return findings;
}
