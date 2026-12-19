#!/usr/bin/env node
// margrave CLI. Exit codes: 0 ok, 1 error, 2 usage.
import { parseArgs } from "node:util";
import { isSea } from "node:sea";
import { isIP } from "node:net";
import { serveHttp } from "./serve.ts";
import { listSkillCatalog } from "./source-maintenance.ts";
import { verifyBackupChild } from "./migration-backup.ts";
import { exportLock, readLock, restoreLock } from "./lock.ts";
import { refValid } from "./source-git.ts";
import { localMcpOptions, version } from "./mcp.ts";
import { runBackend, runBridge } from "./mcp-backend.ts";
import { preparePack } from "./prepare.ts";
import { pruneStore } from "./prune.ts";
import {
  NO_SOURCES_MESSAGE,
  clean,
  cleanBlock,
  formatFind,
  formatLoad,
  loadContext,
  loadSkill,
  readSelectedFile,
  resolveSkill,
  validateRevision,
} from "./skills.ts";
import { checkSources, installSource, listSources, migrateStore, reindexAll, removeSource, updateSources } from "./sources.ts";
import type { Ctx } from "./sources.ts";
import { MargraveError, RequestError, UsageError } from "./store.ts";
import { isSha256 } from "./store-files.ts";
import { readSources } from "./catalog.ts";
import { wrap } from "./wrap.ts";
import { FIND_CATEGORY_ERROR, findGuidance, formatClarification, formatSuggestions, parseFindCategory, searchSkills } from "./search.ts";

const USAGE = `usage: margrave <command>

  install <spec> [--ref R] [--allow-unsafe] [--skill NAME ...]   add a skill source (owner/repo[/sub/path], git URL, or local path)
  prepare <dir> --wrap-json <path> ... --output <dir>   prepare a separate pack with wrapped JSON data
  update [source] [--ref R] [--allow-unsafe] [--skill NAME ...]  refresh one Git repository or local source, or all
  check [source] [--json]                     check for updates and installed-file drift
  lock export [--source <id> ...]             export installed Git sources
  lock restore <file> [--accept-scan HASH]    restore locked Git sources
  remove <source>                             remove a source (never deletes a local directory)
  prune                                       reclaim retired snapshots and idle MCP files with readers, writers and launchers stopped
  list [--skills] [--json]                    list sources, and with --skills every skill
  find "<task>" --category CATEGORY [--limit N] [--json] [--explain] [--browse] [--catalog-query QUERY]
                                              search installed skills by technology (for example react) or use general
                                              set MARGRAVE_SKILLS_SH=1 and pass --catalog-query for public suggestions
  load <id> [--json] [--revision <hash>]      print one skill
  load <id> --file <path> [--revision <hash>] print one file inside a skill directory
  reindex                                     rescan all sources
  migrate                                     upgrade the skill catalog
  mcp [--hosted-url URL]                      run the stdio MCP server with optional hosted tools
  serve [--host IP] [--port N]                run the HTTP MCP server
  wrap <claude|codex|bb|generic>              print setup text for an agent
  version                                     print the version
`;

type Parsed = ReturnType<typeof parseArgs>;

function parse(args: string[], options: NonNullable<Parameters<typeof parseArgs>[0]>["options"]): Parsed {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

/** With `min` of 1 or more, the first element exists: callers cast it. */
function positionals(p: Parsed, min: number, max: number, what: string): string[] {
  if (p.positionals.length < min || p.positionals.length > max) throw new UsageError(`expected ${what}`);
  return p.positionals;
}

const out = (s: string): void => {
  process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
};
const err = (s: string): void => {
  const t = cleanBlock(s);
  process.stderr.write(t.endsWith("\n") ? t : `${t}\n`);
};
const ctx = (allowUnsafe: boolean = false): Ctx => ({ log: err, allowUnsafe });
const json = (v: unknown): void => out(JSON.stringify(v, null, 2));

const short = (sha: string | null): string => (null === sha ? "-" : sha.slice(0, 7));

function selection(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  const seen = new Set<string>();
  for (const name of values) {
    if (seen.has(name)) throw new UsageError(`skill "${name}" was selected more than once`);
    if ("" === name || name.trim() !== name) throw new UsageError("invalid skill name");
    seen.add(name);
  }
  return [...seen].sort();
}

async function installCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { ref: { type: "string" }, "allow-unsafe": { type: "boolean" }, skill: { type: "string", multiple: true } });
  const [spec] = positionals(p, 1, 1, "install <spec>");
  const r = await installSource(
    spec as string,
    "string" === typeof p.values["ref"] ? p.values["ref"] : null,
    ctx(true === p.values["allow-unsafe"]),
    selection(p.values["skill"] as string[] | undefined),
  );
  out(`installed ${clean(r.id)} (${r.skills.length} skills)`);
  for (const s of r.skills) out(`  ${clean(s)}`);
}

async function updateCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { ref: { type: "string" }, "allow-unsafe": { type: "boolean" }, skill: { type: "string", multiple: true } });
  const ref = p.values["ref"] as string | undefined;
  if (ref !== undefined && 1 !== p.positionals.length) throw new UsageError("update --ref requires one Git source");
  const [source] = positionals(p, 0, 1, "update [source]");
  const selected = selection(p.values["skill"] as string[] | undefined);
  if (ref !== undefined && !refValid(ref)) throw new UsageError("update --ref requires a fully qualified Git branch or tag");
  await migrateStore();
  const { results, errors } = await updateSources(source ?? null, ctx(true === p.values["allow-unsafe"]), ref, selected);
  for (const r of results) {
    out("git" === r.kind ? `${clean(r.id)}: ${short(r.oldCommit)} → ${short(r.newCommit)}` : `${clean(r.id)}: reindexed`);
    for (const id of r.added) out(`  added: ${clean(id)}`);
    for (const id of r.changed) out(`  changed: ${clean(id)}`);
    for (const id of r.removed) out(`  removed: ${clean(id)}`);
  }
  if (0 === results.length && 0 === errors.length) out(NO_SOURCES_MESSAGE);
  for (const e of errors) err(`margrave: update ${clean(e.id)} failed: ${e.message}`);
  if (0 < errors.length) process.exitCode = 1;
}

async function checkCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { json: { type: "boolean" } });
  const [source] = positionals(p, 0, 1, "check [source] [--json]");
  await migrateStore();
  const results = await checkSources(source ?? null);
  if (0 === results.length) out(NO_SOURCES_MESSAGE);
  else if (true === p.values["json"]) {
    json(
      results.map(({ id, updateAvailable, added, changed, removed, error }) => ({
        id: clean(id),
        updateAvailable,
        added: added.map(clean),
        changed: changed.map(clean),
        removed: removed.map(clean),
        error: null === error ? null : cleanBlock(error),
      })),
    );
  } else {
    for (const r of results) {
      const drift = 0 < r.added.length + r.changed.length + r.removed.length;
      if (r.updateAvailable) out(`${clean(r.id)}: update available (${short(r.oldCommit)} → ${short(r.newCommit)})`);
      if (drift) {
        out(`${clean(r.id)}: installed files changed`);
        for (const id of r.added) out(`  added: ${clean(id)}`);
        for (const id of r.changed) out(`  changed: ${clean(id)}`);
        for (const id of r.removed) out(`  removed: ${clean(id)}`);
      }
      if (null !== r.error) err(`${clean(r.id)}: ${r.error}`);
      if (!r.updateAvailable && !drift && null === r.error) out(`${clean(r.id)}: current`);
    }
  }
  if (results.some((r) => r.updateAvailable || 0 < r.added.length + r.changed.length + r.removed.length || null !== r.error))
    process.exitCode = 1;
}

async function lockCommand(rest: string[]): Promise<void> {
  const [action, ...args] = rest;
  if ("export" === action) {
    const p = parse(args, { source: { type: "string", multiple: true } });
    positionals(p, 0, 0, "lock export [--source <id> ...]");
    await migrateStore();
    json(await exportLock((p.values["source"] as string[] | undefined) ?? []));
    return;
  }
  if ("restore" === action) {
    const p = parse(args, { "accept-scan": { type: "string" } });
    const [file] = positionals(p, 1, 1, "lock restore <file> [--accept-scan HASH]");
    const fingerprint = p.values["accept-scan"];
    if (fingerprint !== undefined && !isSha256(fingerprint)) throw new UsageError("--accept-scan requires a SHA-256 fingerprint");
    const locked = await readLock(file as string);
    await migrateStore();
    await restoreLock(locked, ctx(), out, fingerprint);
    return;
  }
  throw new UsageError("expected lock export or lock restore");
}

async function listCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { skills: { type: "boolean" }, json: { type: "boolean" } });
  positionals(p, 0, 0, "list [--skills] [--json]");
  await migrateStore();
  const withSkills = true === p.values["skills"];
  if (true === p.values["json"]) {
    json(withSkills ? await listSkillCatalog() : { sources: (await listSources(withSkills)).sources });
    return;
  }
  const { sources, skills } = await listSources(withSkills);
  if (0 === sources.length) {
    out(NO_SOURCES_MESSAGE);
    return;
  }
  for (const s of sources) {
    out(`${clean(s.id)}  ${s.kind}  ref=${null === s.ref ? "-" : clean(s.ref)}  commit=${short(s.commit)}  skills=${s.skillCount}`);
    for (const e of skills) {
      if (e.source === s.id) out(`  ${clean(e.id)}: ${clean(e.description)}`);
    }
  }
}

async function findCommand(rest: string[]): Promise<void> {
  const p = parse(rest, {
    category: { type: "string" },
    limit: { type: "string" },
    json: { type: "boolean" },
    explain: { type: "boolean" },
    browse: { type: "boolean" },
    "catalog-query": { type: "string" },
  });
  const words = positionals(p, 1, Number.POSITIVE_INFINITY, 'find "<task>" --category CATEGORY');
  const task = words.join(" ");
  const categoryQuery = parseFindCategory(p.values["category"] as string | undefined);
  if (categoryQuery === undefined) throw new UsageError(`Invalid --category. ${FIND_CATEGORY_ERROR}`);
  await migrateStore();
  const result = await searchSkills(
    task,
    p.values["limit"],
    true === p.values["explain"],
    "1" === process.env["MARGRAVE_SKILLS_SH"],
    undefined,
    p.values["catalog-query"] as string | undefined,
    true === p.values["browse"],
    categoryQuery,
  );
  const { hits, showLoadHint, noSources, suggestions, clarification } = result;
  const guidance = findGuidance("cli", result);
  if (true === p.values["json"])
    json({
      task,
      results: hits,
      guidance,
      ...(clarification ? { clarification } : {}),
      ...(noSources ? { message: NO_SOURCES_MESSAGE } : {}),
      ...(0 < suggestions.length ? { suggestions } : {}),
    });
  else if (clarification) out(`${guidance}\n\n${formatClarification(clarification)}`);
  else out((noSources ? NO_SOURCES_MESSAGE : formatFind(hits, showLoadHint)) + formatSuggestions(suggestions) + `\n\n${guidance}`);
}

async function loadCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { json: { type: "boolean" }, file: { type: "string" }, revision: { type: "string" } });
  const revision = p.values["revision"] as string | undefined;
  validateRevision(revision);
  const [id] = positionals(p, 1, 1, "load <id>");
  await migrateStore();
  const c = await loadContext();
  if (null === c)
    throw revision === undefined ? new MargraveError(NO_SOURCES_MESSAGE) : new RequestError("skill revision changed; search again");
  let entry;
  try {
    entry = resolveSkill(c.db, id as string, revision);
  } finally {
    c.db.close();
  }
  const gitDrift = c.sources.some((s) => s.id === entry.source && "git" === s.kind) ? "cli" : undefined;
  if ("string" === typeof p.values["file"]) {
    const content = await readSelectedFile(entry, p.values["file"], revision, gitDrift);
    if (true === p.values["json"]) json({ id: entry.id, path: p.values["file"], content });
    else process.stdout.write(content);
    return;
  }
  const r = await loadSkill(entry, c.sources, revision, gitDrift);
  // Written as is: the body is the payload, so no newline is added.
  if (true === p.values["json"]) json(r);
  else process.stdout.write(formatLoad(r));
}

async function serveCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { host: { type: "string" }, port: { type: "string" } });
  positionals(p, 0, 0, "serve [--host IP] [--port N]");
  const host = (p.values["host"] as string | undefined) ?? "127.0.0.1";
  const port = (p.values["port"] as string | undefined) ?? "8080";
  if (host.includes("%") || 0 === isIP(host)) throw new UsageError("--host must be an IP address");
  if (!/^\d+$/u.test(port) || 65535 < Number(port)) throw new UsageError("--port must be an integer from 0 to 65535");
  await serveHttp(host, Number(port));
}

async function prepareCommand(rest: string[]): Promise<void> {
  const p = parse(rest, { "wrap-json": { type: "string", multiple: true }, output: { type: "string" } });
  const usage = "prepare <dir> --wrap-json <path> ... --output <dir>";
  const [source] = positionals(p, 1, 1, usage);
  const files = p.values["wrap-json"] as string[] | undefined;
  const output = p.values["output"];
  if (files === undefined || "string" !== typeof output || "" === output) throw new UsageError(`expected ${usage}`);
  json(await preparePack(source!, output, files));
}

async function run(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === undefined) throw new UsageError("missing command");
  if ("--help" === command || "-h" === command || "help" === command) {
    out(USAGE);
    return;
  }
  if ("--version" === command || "-v" === command || "version" === command) {
    out(`margrave ${version()}`);
    return;
  }
  switch (command) {
    case "lock":
      return lockCommand(rest);
    case "prepare":
      return prepareCommand(rest);
    case "install":
      return installCommand(rest);
    case "update":
      return updateCommand(rest);
    case "check":
      return checkCommand(rest);
    case "remove": {
      const p = parse(rest, {});
      const [source] = positionals(p, 1, 1, "remove <source>");
      await migrateStore();
      const rec = await removeSource(source as string);
      out("local" === rec.kind ? `unregistered ${clean(rec.id)} (the directory was not touched)` : `removed ${clean(rec.id)}`);
      return;
    }
    case "list":
      return listCommand(rest);
    case "prune": {
      positionals(parse(rest, {}), 0, 0, "prune");
      const { snapshots, runtimes } = await pruneStore();
      out(`pruned ${snapshots} snapshots and ${runtimes} MCP runtime directories`);
      return;
    }
    case "find":
      return findCommand(rest);
    case "load":
      return loadCommand(rest);
    case "reindex": {
      positionals(parse(rest, {}), 0, 0, "reindex");
      await migrateStore();
      const r = await reindexAll(ctx());
      out(`reindexed ${r.skills} skills from ${r.sources} sources`);
      return;
    }
    case "migrate": {
      positionals(parse(rest, {}), 0, 0, "migrate");
      if (await migrateStore()) out("store upgraded");
      else {
        await readSources();
        out("store is current");
      }
      return;
    }
    case "mcp": {
      const p = parse(rest, { "hosted-url": { type: "string" } });
      positionals(p, 0, 0, "mcp [--hosted-url URL]");
      await runBridge(localMcpOptions(p.values["hosted-url"] as string | undefined));
      return;
    }
    case "serve":
      return serveCommand(rest);
    case "wrap": {
      const p = parse(rest, {});
      const [agent] = positionals(p, 1, 1, "wrap <claude|codex|bb|generic>");
      const w = wrap(agent as string);
      if (null !== w.note) err(w.note);
      out(w.text);
      return;
    }
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

// A closed pipe (`margrave load x | head`) is not an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if ("EPIPE" !== e.code) throw e;
});

("--internal-mcp-backend" === process.argv[2]
  ? runBackend()
  : isSea() && "--internal-verify-backup" === process.argv[2]
    ? verifyBackupChild(process.argv.slice(3))
    : run(process.argv.slice(2))
).catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof UsageError) {
    err(`margrave: ${msg}\nrun: margrave --help`);
    process.exitCode = 2;
  } else {
    err(`margrave: ${msg}`);
    process.exitCode = 1;
  }
});
