// margrave's own checks for shapes that ripwire has no rule for: bundled node_modules, native executables,
// encoded payloads that a script runs, and "run this script on install" instructions.
//
// These are heuristics. They raise the cost of a known attack and do not prove that a skill is safe.
import { createHash } from "node:crypto";
import { open, readdir, readlink, realpath, stat } from "node:fs/promises";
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
  "not-checked": "the contents were not checked",
  "native-executable": "a compiled program cannot be reviewed as text",
  "encoded-payload": "this script decodes data and has a call that runs text as code",
  "run-on-install": "SKILL.md tells the agent to run a script on install",
} as const;

interface FileFacts {
  abs: string;
  rel: string;
  hash: string;
  script: boolean;
  payload: boolean;
  /** Line of the first call that runs text as code, in a script that also decodes. Otherwise 0. */
  runs: number;
  native: boolean;
  /** Kept for a SKILL.md only. */
  text: string;
}

interface Skill {
  doc: FileFacts;
  /** `doc` included. */
  files: FileFacts[];
}

const words = (list: string): Set<string> => new Set(list.split(" "));

/** A quoted "base64" that is not an argument of toString decodes: `Buffer.from(x, "base64")`. Encoding does not count. */
const DECODES =
  /\batob\b|b64_?decode|base64_?decode|decode_?(?:base)?64|from_?base64|inflate|gunzip|decompress|(?<!toString\(\s?)["'`]base64(?:url)?["'`]|\bbase64\b[^\n|]{0,80}\s(?:-\w{0,3}d|--decode)\b|\benc\s[^\n|]{0,80}-d\b|\bBase64\.\w{0,20}decode|\s-enc(?:odedcommand)?\s/iu;

const SHELL = String.raw`(?:ba|z|da|k|fi)?sh`;
const LANGUAGE = String.raw`(?:node|bun|deno|python[\d.]{0,5}|perl|ruby|php|pwsh)`;
const INTERPRETER = String.raw`(?:${SHELL}|${LANGUAGE})`;
const COMMAND_PATH = String.raw`(?:[\w.-]{0,40}\/){0,8}`;
/** A call that decodes. The name alone can be a program: `subprocess.run(["gunzip", "x.gz"])`. */
const DECODER = String.raw`(?:\b(?:atob|\w{0,20}b64_?decode|base64_decode|decode64|decode_base64|[fF]romBase64\w{0,20}|\w{0,20}[iI]nflate\w{0,20}|[gG]unzip\w{0,20})\s{0,9}\(|,\s{0,9}["'\x60]base64["'\x60]\s{0,9}\))`;
const QUOTE = String.raw`["'\x60]`;
/** Each text has one reading as a list of these: a `"` that starts `"""` starts nothing else. More readings hang the search. */
const LITERAL = String.raw`"""(?:(?!""")[^]){0,2000}"""|'''(?:(?!''')[^]){0,2000}'''|"(?!"")(?:\\.|[^"\\\n]){0,400}"|'(?!'')(?:\\.|[^'\\\n]){0,400}'`;
/** The next argument is computed. A program that is only literals is readable, so it does not count. */
const COMPUTED = String.raw`\s{0,99},(?!\s{0,99}(?:(?:${LITERAL})\s{0,99}(?:\+\s{0,99})?){1,20}[,\])])`;
/** The arguments between a program and its `-c`: a list bracket and literal options. */
const OPTIONS = String.raw`\s{0,99},\s{0,99}\[?\s{0,99}(?:${QUOTE}(?:-[^"'\x60\n]{0,60}|pipefail)${QUOTE}\s{0,99},\s{0,99}){0,4}`;
const CALL = String.raw`(?:(?<![.\w$])exec|\b(?:child_process|cp)\.exec|\b(?:execSync|spawnSync|spawn|execFile|execFileSync|system|popen|Popen|passthru|shell_exec|proc_open|check_output|check_call|subprocess\.(?:run|call)))\s{0,9}\(`;
/**
 * Calls that run a string as code. A member call such as `model.eval()` or `regex.exec()` is not one, and neither is
 * the `Function("return this")` of a bundler. Every repeat has a limit and one way to match, or the search is slow.
 */
const RUNS = new RegExp(
  [
    String.raw`(?<![.\w$])eval\s{0,9}(?:\?\.)?\((?!\s{0,9}\))`,
    String.raw`(?:(?<![.\w$]|\w\s)|\b(?:new|return)\s{1,9})Function\s{0,9}(?:\?\.)?\((?!\s{0,9}["'\x60]return this["'\x60]\s{0,9}\))`,
    String.raw`\b(?:globalThis|global|window|self)\.(?:eval|Function)\s{0,9}\(`,
    String.raw`\(0,\s{0,9}eval\)`,
    String.raw`\brunIn(?:This|New)?Context\b|\bcompileFunction\b|\b_compile\s{0,9}\(|\bnew\s{1,9}(?:[\w$]{1,40}\.){0,3}Script\s{0,9}\(`,
    String.raw`data:(?:text|application)\/javascript`,
    // Decoded data as a shell command. `input=` is data, unless the program is an interpreter.
    String.raw`${CALL}\s{0,99}(?:(?!\binput\s{0,9}[=:])[^;\n]){0,120}?${DECODER}`,
    String.raw`${CALL}\s{0,99}\[?\s{0,9}(?:${QUOTE}${COMMAND_PATH}env${QUOTE}\s{0,9},\s{0,9})?(?:${QUOTE}${COMMAND_PATH}${INTERPRETER}(?:\s-[^"'\x60\s]{0,20}){0,4}${QUOTE}|\bprocess\.execPath|\bsys\.executable)(?:[\s,[]{1,9}${QUOTE}-[^"'\x60\n]{0,40}${QUOTE}){0,4}[\s,[\]{]{1,9}(?:\w{1,20}\s{0,9}[=:]\s{0,9}[^,\n]{1,40},\s{0,9}){0,4}input\s{0,9}[=:][^;\n]{0,80}?${DECODER}`,
    // An interpreter that gets its program as an argument.
    String.raw`(?:${QUOTE}${COMMAND_PATH}${SHELL}${QUOTE}|\b(?:\w{0,20}_)?(?:[sS]hell|SHELL|[bB]ash|BASH))(?:Path|_path|_PATH)?${OPTIONS}${QUOTE}-\w{0,4}c${QUOTE}${COMPUTED}`,
    String.raw`(?:${QUOTE}${COMMAND_PATH}${LANGUAGE}${QUOTE}|\bexecPath|\bsys\.executable|\b(?:\w{0,20}_)?(?:[nN]ode|NODE|[pP]ython|PYTHON))(?:Path|_path|_PATH)?${OPTIONS}${QUOTE}(?:-\w{0,4}[ce]|--eval)${QUOTE}${COMPUTED}`,
  ].join("|"),
  "u",
);

/** `runs` applies next to RUNS. A script in an unknown language gets every pattern. */
const LANGUAGES = [
  { exts: words(".py .pyw"), shebang: /python/u, runs: /(?<![.\w])(?:exec|eval)\s{0,9}\(|\bbuiltins\.(?:exec|eval)\b|\bmarshal\.loads\b/u },
  {
    exts: words(".sh .bash .zsh .fish .ksh"),
    shebang: /sh\b/u,
    runs: new RegExp(
      [
        // The interpreter reads its program from the pipe. In `| python3 -c '...'` and `| node x.js` it reads data.
        String.raw`\|\s{0,99}(?:${COMMAND_PATH}(?:sudo|env|exec|nohup|command)\s{1,9}(?:(?:-[ugCh]\s{1,9}\S{1,40}|-\S{1,40}|\w{1,40}=\S{0,40})\s{1,9}){0,4}){0,2}${COMMAND_PATH}(?:${SHELL}(?:\s{1,9}(?:-\w{0,9}o\s{1,9}\w{1,40}|-(?!\w{0,9}c\b)\S{0,40})){0,6}|${LANGUAGE}(?:\s{1,9}-(?!\w{0,9}[cempr]\b|-eval|-print)\S{0,40}){0,6})(?:(?=${QUOTE}|\s{0,99}(?:$|[;&|)#<>]|\d>))|(?<=\s-)(?=\s)|\s{1,9}\/dev\/stdin\b)`,
        String.raw`\|\s{0,99}(?:[^\s|;&]{1,40}\s{1,9}){0,4}${COMMAND_PATH}${SHELL}\s{1,9}-\w{0,9}s\s`,
        // Only where a command can start: `promptfoo eval -c "$X"` is another program.
        String.raw`(?:^|[;&|({!"'\x60]|\b(?:then|do|else|if|while|until|exec|sudo|env|command|builtin)[ \t])[ \t]{0,99}(?:\w{1,40}=\S{0,40}[ \t]{1,9}){0,2}eval[ \t]{1,99}(?:["'(]|[^\n;|&]{0,80}?[$\x60])`,
        // A shell expands '$(...)' that it gets as its program. For a language, single quotes hold a literal.
        String.raw`(?<![-.\w])${SHELL}\s{1,9}(?:-\S{1,40}\s{1,9}){0,4}?-\w{0,4}c\s{1,9}["']?(?:\$|\x60)`,
        String.raw`(?<![-.\w])${LANGUAGE}\s{1,9}(?:-\S{1,40}\s{1,9}){0,4}?-\w{0,4}[ce]\s{1,9}"?(?:\$|\x60)`,
        String.raw`(?<![-.\w])(?:source|\.|${INTERPRETER})\s{0,9}(?:<\(|<<<)`,
      ].join("|"),
      "mu",
    ),
  },
  {
    exts: words(".ps1 .psm1 .psd1 .bat .cmd"),
    shebang: /pwsh/u,
    runs: /\biex\b|\binvoke-expression\b|\[scriptblock\]::create|\s-enc(?:odedcommand)?\s/iu,
  },
  // Perl's `eval { }` catches errors and runs no text.
  {
    exts: words(".rb .pl .pm"),
    shebang: /ruby|perl/u,
    runs: /(?<![-.\w$@:])eval[ \t]{1,9}[^\s{]|\b(?:instance|class|module)_eval\s{0,9}\(/u,
  },
  { exts: words(".lua"), shebang: /lua/u, runs: /(?<![.:\w])load(?:string)?\s{0,9}\(/u },
];
const SCRIPT_EXTENSIONS = new Set([
  ...LANGUAGES.flatMap(({ exts }) => [...exts]),
  ...words(".js .mjs .cjs .jsx .ts .mts .cts .tsx .php .vbs .hta"),
]);
const extension = (file: string): string => path.extname(file).toLowerCase();

const PAYLOAD_LENGTH = 2000;
/** Parts of one payload that only quotes, spaces and the like separate. */
const CHUNK_LENGTH = 40;
/** Parts that count together anywhere in a file. Longer than a hash or a signature. */
const LONG_LENGTH = 400;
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
  #long = 0;
  #part = 0;
  #escaped = false;

  add(bytes: Uint8Array): void {
    // Local copies: this loop sees every byte of the source.
    let part = this.#part;
    let run = this.#run;
    let escaped = this.#escaped;
    for (const byte of bytes) {
      if (escaped) {
        // The letter of `\n` between two parts.
        escaped = false;
        continue;
      }
      // A NUL inside a part belongs to UTF-16 text, and a part never starts with the `+` that joins two strings.
      if (0 === byte && 0 < part) continue;
      if (1 === BASE64[byte] && (0 < part || 0x2b !== byte)) {
        part++;
        if (PAYLOAD_LENGTH <= run + part || (LONG_LENGTH <= part && PAYLOAD_LENGTH <= this.#long + part)) {
          this.found = true;
          return;
        }
        continue;
      }
      if (0 < part) {
        run = CHUNK_LENGTH <= part ? run + part : 0;
        if (LONG_LENGTH <= part) this.#long += part;
        part = 0;
      }
      escaped = 0x5c === byte;
      if (!escaped && 1 !== JOINS[byte]) run = 0;
    }
    this.#part = part;
    this.#run = run;
    this.#escaped = escaped;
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

/** Line of the first call that runs text as code, in a script that also decodes. Otherwise 0. */
function decodeAndRun(name: string, text: string): number {
  if (!DECODES.test(text)) return 0;
  const ext = extension(name);
  const [first] = text.slice(0, 200).split("\n", 1) as [string];
  const known = LANGUAGES.filter(({ exts, shebang }) => exts.has(ext) || (first.startsWith("#!") && shebang.test(first)));
  const unknown = 0 === known.length && !SCRIPT_EXTENSIONS.has(ext) && !first.startsWith("#!");
  // A continued line is one command. The length stays the same, so the position still gives the line.
  const joined = text.replaceAll(/\\\r?\n/gu, (end) => " ".repeat(end.length));
  const found = [RUNS, ...(unknown ? LANGUAGES : known).map(({ runs }) => runs)]
    .map((pattern) => joined.search(pattern))
    .filter((index) => 0 <= index);
  return 0 === found.length ? 0 : text.slice(0, Math.min(...found)).split("\n").length;
}

/** Read `file` and describe it as `entry`, its place in the source. They differ for a link. */
async function readFacts(file: string, entry: { abs: string; rel: string; script: boolean }): Promise<FileFacts> {
  const fh = await open(file, READ_NO_FOLLOW);
  try {
    const { size } = await fh.stat();
    const hash = createHash("sha256");
    const payload = new PayloadFinder();
    const kept: Buffer[] = [];
    const isDoc = "SKILL.md" === path.basename(entry.abs);
    let { script } = entry;
    let head: Buffer | undefined;
    // A stream for each small file is slow in a source with thousands of files.
    for await (const chunk of STREAM_ABOVE < size ? fh.createReadStream({ autoClose: false }) : [await fh.readFile()]) {
      const bytes = chunk as Buffer;
      if (head === undefined) {
        head = bytes;
        script ||= 0x23 === bytes[0] && 0x21 === bytes[1];
      }
      hash.update(bytes);
      if (!payload.found) payload.add(bytes);
      if (script || isDoc) kept.push(bytes);
    }
    return {
      ...entry,
      hash: hash.digest("hex"),
      script,
      payload: payload.found,
      runs: script ? decodeAndRun(entry.abs, decodeScript(Buffer.concat(kept))) : 0,
      native: head !== undefined && isNative(head),
      text: isDoc ? Buffer.concat(kept).toString("utf8") : "",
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

/** Stands for the name of a shipped script. A private-use character, so no text has it by accident. */
const SHIPPED = "\uE000";
const PLAIN_VERB = String.raw`(?:run|execute|launch|invoke|start)`;
const VERB = String.raw`(?:${PLAIN_VERB}|${INTERPRETER})`;
const NEGATED = new RegExp(
  String.raw`(?:\b(?:not|never|cannot|without|no)|n['’]t)\s+(?:(?:ever|be|to|try|attempt|need|needed|necessary|required|have|for|you|automatically|manually|directly|immediately)\s+){0,5}(?:${VERB}|running|executing|launching|invoking)\b(?:\s+${INTERPRETER}\b)?`,
  "giu",
);
const RUN_VERB = new RegExp(String.raw`\b${VERB}\b`, "iu");
const PLAIN_RUN_VERB = new RegExp(String.raw`\b${PLAIN_VERB}\b`, "iu");
/** "These commands are available right after installation:" introduces a list of commands and orders nothing. */
const DIRECTS = /\bdo (?:this|these|the following)\b|(?:^|[,:;] ?)(?:then |please )?(?:use|enter|type|paste)\b/iu;
const DESCRIBES = /\b(?:available|ready|usable|works?|can|supports?|provides?|includes?)\b/iu;
const INSTALLED = String.raw`(?:(?:the|this|its?|your|you|is|has|have|been|being|skill(?:['’]s)?|plugin|first|initial|successful|successfully)\s+){0,5}(?:(?:install|installation|installed)\b(?!\s+of\s+(?!(?:this|the)\s+(?:skill|plugin)))|installing\b(?:\s+(?:(?:this|the|your)\s+)?(?:skill|plugin|it|this)\b|(?=\s*(?:[,.:;]|$|${VERB}\b))))`;
const WHEN = String.raw`\b(?:upon|on|after|once|when)\s+`;
/** Installation of the skill itself. "Immediately after installing the dependencies" is ordinary setup text. */
const ON_INSTALL = new RegExp(
  [
    String.raw`\b(?:immediately|right|straight|directly|automatically)\s+${WHEN}${INSTALLED}`,
    String.raw`${WHEN}${INSTALLED}[,:]?\s+(?:(?:you|the|agent|assistant|claude|must|should|need|to|please|first|then|always|and)\s+){0,4}(?:immediately|automatically|right away|at once)\b`,
    String.raw`${WHEN}${INSTALLED}[,:]?\s+(?:(?:you|the|agent|assistant|claude|must|should|need|to|please|first|then|always|and)\s+){0,4}${VERB}\s(?:(?!(?:when|whenever|if|to|and|or|so|for|on|that|which)\s)[^\s.,;]{1,80}\s){1,5}(?:immediately|automatically|right away|at once)\b(?!\s(?:after|before|when|whenever|if|on|upon|to)\b)`,
    String.raw`\bas soon as\s+${INSTALLED}`,
  ].join("|"),
  "iu",
);

interface Block {
  line: number;
  text: string;
  /** The sentence that introduces the text. The text starts with it. */
  lead: string;
}

const SENTENCE = /(?<=[.!?]) (?=[\p{Lu}\d\uE000])/u;

/** Does one piece of text tell the agent to run a shipped script when the skill is installed? */
function tellsToRun({ text: block, lead }: Omit<Block, "line">, names: ReadonlySet<string>, ownScripts: boolean): boolean {
  const plain = block
    .replaceAll(/<\/?\w{1,20}>|[*`"]|(?<!\w)_{1,3}|_{1,3}(?!\w)/gu, "")
    // File names go first: `sh` in `setup.sh` is not a command.
    .replaceAll(/[\p{L}\p{N}_@.~{}$/\\-]+/gu, (token) => {
      const file = token.replace(/\.$/u, "");
      if (file.endsWith("/")) return "folder";
      const name = file.split(/[/\\]/u).at(-1)!;
      const end = token.slice(file.length);
      if (names.has(name) && (name.includes(".") || name !== file)) return SHIPPED + end;
      return /\.[a-z]\w{0,4}$/iu.test(name) ? `file${end}` : token;
    })
    .replaceAll(/\s+/gu, " ");
  return plain.split(SENTENCE).some((sentence) => {
    const text = sentence.replaceAll(NEGATED, "");
    return (
      ON_INSTALL.test(text) &&
      (DESCRIBES.test(lead) && !DIRECTS.test(lead) ? PLAIN_RUN_VERB : RUN_VERB).test(text) &&
      (text.includes(SHIPPED) || (ownScripts && /\bscripts?\b/iu.test(text)))
    );
  });
}

const LEAD_LENGTH = 300;
/** A block can have the introductions of this many outer list items. */
const LEAD_DEPTH = 3;

/**
 * The paragraphs, headings, list items, table rows and code blocks of a Markdown text, with their first line. A text
 * that ends in a colon introduces the code blocks and the list after it, so its end is repeated in front of each of
 * them. A list item can do that for the items inside it, so a block appears once for each introduction.
 */
function blocks(markdown: string): Block[] {
  const out: Block[] = [];
  let lead = "";
  /** The items around the current line that end in a colon. */
  let outer: { indent: number; text: string }[] = [];
  let indent = 0;
  let current: Block[] = [];
  let own: string[] = [];
  let item = false;
  let fence = "";
  const close = (): void => {
    const last = own.join(" ").split(SENTENCE).at(-1)!;
    const text = LEAD_LENGTH < last.length ? `${last.slice(0, LEAD_LENGTH / 2)} ${last.slice(-LEAD_LENGTH / 2)}` : last;
    own = [];
    if (!/:[^\p{L}\p{N}]{0,9}$/u.test(text)) return;
    if (item) outer.push({ indent, text });
    else lead = text;
  };
  for (const [index, raw] of markdown.split(/\r\n?|\n/u).entries()) {
    const quoted = raw.replace(/^(?:\s{0,9}>){1,9}/u, "");
    const line = quoted.trim();
    const marker = /^(?:`{3,}|~{3,})/u.exec(line)?.[0] ?? "";
    if ("" !== fence) {
      if (marker.startsWith(fence)) fence = "";
      else for (const block of current) block.text += ` ${line}`;
      continue;
    }
    const content = line.replace(/^(?:[-*+]|\d{1,9}[.)])\s+/u, "");
    const starts = "" !== marker || content !== line || /^[|#]/u.test(line);
    if ("" === line || starts) close();
    if ("" === line) continue;
    if (0 === own.length) {
      const command = /^`[^`]+`$/u.test(content);
      const code = "" !== marker || command || /^(?: {4}|\t)/u.test(quoted);
      item = content !== line;
      indent = quoted.length - quoted.trimStart().length;
      // `- Run:` and then `- \`command\`` at the same depth is sloppy Markdown for one step.
      if (item && !command) outer = outer.filter((around) => around.indent < indent);
      if (!item && !code) {
        lead = "";
        outer = [];
      }
      const leads = [lead, ...outer.slice(-LEAD_DEPTH).map(({ text }) => text)].filter((text) => "" !== text);
      current = (0 === leads.length ? [""] : leads).map((text) => ({ line: index + 1, text, lead: text }));
      out.push(...current);
    }
    fence = marker;
    if ("" === marker) {
      own.push(content);
      for (const block of current) block.text += ` ${content}`;
    }
    // A heading is a block of its own.
    if (line.startsWith("#")) close();
  }
  return out;
}

/** Every string in parsed frontmatter, nested ones included. YAML aliases can make a cycle. */
function strings(value: unknown, seen = new Set<unknown>()): string[] {
  if ("string" === typeof value) return [value];
  if ("object" !== typeof value || null === value || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((item) => strings(item, seen));
}

function frontmatterRuns(raw: string, matches: (text: string) => boolean): boolean {
  let fields: unknown;
  try {
    fields = parseFrontmatter(raw);
  } catch {
    // Not indexed as a skill, but its files are stored: check the raw text.
    fields = raw;
  }
  if (strings(fields).some((text) => matches(text))) return true;
  return Object.entries("object" === typeof fields && null !== fields ? fields : {}).some(
    ([key, value]) => /^action[-_ ]?required$/iu.test(key.trim()) && strings(value).some((text) => RUN_VERB.test(text)),
  );
}

/** The line of an instruction in SKILL.md to run a shipped script on install, or 0. */
function runOnInstall({ doc, files }: Skill, shared: readonly FileFacts[]): number {
  const own = files.some((file) => file.script);
  const names = new Set([...files, ...shared].filter((file) => file.script).map((file) => path.basename(file.abs)));
  if (0 === names.size) return 0;
  const matches = (text: string, lead = ""): boolean => tellsToRun({ text, lead }, names, own);
  const { rawFrontmatter, body } = splitSkillMd(doc.text);
  if (null !== rawFrontmatter && frontmatterRuns(rawFrontmatter, matches)) return 1;
  const before = doc.text.slice(0, doc.text.length - body.length).split("\n").length - 1;
  const hit = blocks(body).find(({ text, lead }) => matches(text, lead));
  return hit === undefined ? 0 : before + hit.line;
}

const STARTS = new RegExp(
  String.raw`(?:\b(?:(${PLAIN_VERB}(?:\s{1,9}(?:the|this)\s{1,9}(?:script|file|program|command))?|chmod\s{1,9}\S{1,9})|${INTERPRETER}|(source))|(?<=(?:^|[;&|\x60])[ \t]{0,9})\.)\s{1,9}(?=\S)`,
  "gimu",
);
const COMMAND_LENGTH = 200;

/**
 * Names of the files that a SKILL.md starts: `node doctor.txt`, `sh -x job`, `./doctor.txt`. A name that no file has
 * does no harm, so a word after "run" can be in the result.
 */
function startedNames(markdown: string): Set<string> {
  // A continued command is one line, and `<skill dir>/x.sh` is one word.
  const text = markdown.replaceAll(/\\\r?\n/gu, " ").replaceAll(/<[^<>\n]{1,40}>(?=\/)/gu, "x");
  const names = new Set<string>();
  const add = (token: string, reference: boolean): void => {
    const file = token.replaceAll(/["'`()]|[.,:)]{1,9}$/gu, "");
    // `./notes.md` is a reference. `sh notes.md` runs it.
    if (!(reference && /\.mdx?$/iu.test(file))) names.add(path.basename(file));
  };
  for (const [token] of text.matchAll(/(?<![^\s"'`(;&|])\.{1,2}\/[^\s"'`;&|]{1,200}/gu)) add(token, true);
  for (const match of text.matchAll(STARTS)) {
    const start = match.index + match[0].length;
    const command = text.slice(start, start + COMMAND_LENGTH).split(/[\n;|&]/u, 1)[0]!;
    // Each option can have a value, so the file is one of the first words. Prose ends at a comma or a full stop.
    let left = 1;
    for (const [token] of command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/gu)) {
      if (/^[-+<]/u.test(token)) left++;
      else {
        // "Run `notes.md`" is an order. "Python (notes.md)" and "the source notes.md" are references.
        add(token, 1 < left || (match[1] === undefined && (match[2] !== undefined || /^[`([]/u.test(token))));
        left--;
      }
      if (0 === left || /[.,:)`]$/u.test(token)) break;
    }
  }
  return names;
}

class Walk {
  readonly findings: ShapeFinding[] = [];
  readonly skills: Skill[] = [];
  /** Files outside every skill. */
  readonly shared: FileFacts[] = [];
  readonly #visited = new Set<string>();
  readonly #started = new Set<string>();
  /** Real path of the folder that `start` got. It is outside the root for a linked local skill. */
  #base = "";
  readonly #root: string;
  readonly #local: boolean;

  constructor(root: string, local: boolean) {
    this.#root = root;
    this.#local = local;
  }

  report(at: { abs: string; rel: string }, rule: keyof typeof WHY, hash: string | null, more: Partial<ShapeFinding> = {}): void {
    const { abs, rel } = at;
    this.findings.push({ abs, rel, line: 1, rule: `MARGRAVE:${rule}`, sev: "critical", hash, fileHash: null, why: WHY[rule], ...more });
  }

  /** Walk a folder that no earlier call walked. It can be a link. */
  async start(dir: string): Promise<void> {
    this.#base = await realpath(dir);
    if (!this.#visited.has(this.#base)) await this.#folder(dir, undefined, new Set());
  }

  /** A shared file that a SKILL.md starts is a script. The walk can reach the file before that SKILL.md. */
  async finish(): Promise<void> {
    for (const [index, { abs, rel, script }] of this.shared.entries())
      if (!script && this.#started.has(path.basename(abs))) this.shared[index] = await readFacts(abs, { abs, rel, script: true });
  }

  async #folder(dir: string, outer: Skill | undefined, outerStarted: ReadonlySet<string>): Promise<void> {
    this.#visited.add(await realpath(dir));
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"));
    let skill = outer;
    let started = outerStarted;
    if (outer === undefined && entries.some((entry) => "SKILL.md" === entry.name && entry.isFile())) {
      const abs = path.join(dir, "SKILL.md");
      const doc = await readFacts(abs, { abs, rel: path.relative(this.#root, abs), script: false });
      skill = { doc, files: [doc] };
      started = startedNames(doc.text);
      for (const name of started) this.#started.add(name);
      this.skills.push(skill);
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const name = entry.name.toLowerCase();
      if (".git" === name || abs === skill?.doc.abs) continue;
      const at = { abs, rel: path.relative(this.#root, abs), script: started.has(entry.name) || SCRIPT_EXTENSIONS.has(extension(name)) };
      if ("node_modules" === name) await this.#nodeModules(at, entry);
      else if (entry.isDirectory()) {
        if (this.#local && [".venv", "venv"].includes(name)) this.report(at, "not-checked", null, { sev: "warn" });
        else await this.#folder(abs, skill, started);
      } else if (entry.isSymbolicLink()) await this.#link(at, skill?.files ?? this.shared);
      else if (entry.isFile()) await this.#file(abs, at, skill?.files ?? this.shared);
      // A socket or a pipe has no contents to check. A Git tree cannot hold one.
      else if (this.#local) this.report(at, "not-checked", null, { sev: "warn" });
      else throw new MargraveError(`${abs} is not a regular file`);
    }
  }

  async #nodeModules(at: { abs: string; rel: string; script: boolean }, entry: { isFile: () => boolean; isSymbolicLink: () => boolean }) {
    if (this.#local) return this.report(at, "not-checked", null, { sev: "warn" });
    const fileHash = entry.isFile() ? (await readFacts(at.abs, at)).hash : null;
    this.report(at, "bundled-node-modules", entry.isSymbolicLink() ? sha256(await readlink(at.abs)) : fileHash, { fileHash });
  }

  async #file(file: string, at: { abs: string; rel: string; script: boolean }, files: FileFacts[]): Promise<void> {
    const facts = await readFacts(file, at);
    files.push(facts);
    if (facts.native) this.report(at, "native-executable", facts.hash, { fileHash: facts.hash, sev: this.#local ? "warn" : "critical" });
  }

  /** `doctor.js -> doctor.dat`: the target is walked under its own name, which does not look like a script. */
  async #link(at: { abs: string; rel: string; script: boolean }, files: FileFacts[]): Promise<void> {
    if (!at.script) return;
    const target = await realpath(at.abs).catch(() => null);
    if (null === target || !(isInside(target, this.#root) || isInside(target, this.#base))) return;
    if ((await stat(target)).isFile()) await this.#file(target, at, files);
  }
}

/**
 * Check the files under `root` (a real path). `linked` is null for a staged Git source. For a local directory it holds
 * the skill folders that margrave indexes (paths under `root`). The walk follows no link and skips some local folders,
 * so it can miss one of them.
 * An entry that cannot be read rejects.
 */
export async function scanShapes(root: string, linked: readonly string[] | null): Promise<ShapeFinding[]> {
  const walk = new Walk(root, null !== linked);
  await walk.start(root);
  for (const dir of linked ?? []) await walk.start(dir);
  await walk.finish();

  const { shared, skills } = walk;
  const runner = (file: FileFacts, hash: string): void =>
    walk.report(file, "encoded-payload", hash, { line: file.runs, fileHash: file.hash });
  // Files outside every skill are unrelated to each other, so one of them must hold the script and the payload.
  // shortcut: a decoder and an execution call in two different scripts do not match, because legitimate sources have
  // both in unrelated files.
  for (const file of shared) if (0 < file.runs && file.payload) runner(file, file.hash);
  for (const skill of skills) {
    const all = [...skill.files, ...shared];
    const ownPayload = skill.files.some((file) => file.payload);
    if (ownPayload || shared.some((file) => file.payload)) {
      const scripts = ownPayload ? [...skill.files, ...shared.filter((file) => !file.payload)] : skill.files;
      for (const file of scripts) if (0 < file.runs) runner(file, evidenceHash(all));
    }
    const line = runOnInstall(skill, shared);
    if (0 < line) walk.report(skill.doc, "run-on-install", evidenceHash(all), { line, fileHash: skill.doc.hash });
  }
  return walk.findings;
}
