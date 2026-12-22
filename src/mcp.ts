// The stdio MCP server reads index.db for each tool call after startup.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  NO_SOURCES_MESSAGE,
  formatFind,
  formatLoad,
  loadContext,
  loadSkill,
  readSelectedFile,
  resolveSkill,
  validateRevision,
} from "./skills.ts";
import type { Context, FindText } from "./skills.ts";
import { RequestError, UsageError } from "./store.ts";
import type { IndexEntry } from "./store.ts";
import { checkId } from "./sources.ts";
import {
  FIND_CATEGORY_ERROR,
  HOSTED_SUGGESTION_GUIDANCE,
  findGuidance,
  formatClarification,
  formatSuggestions,
  parseFindCategory,
  searchSkills,
} from "./search.ts";
import { margraveSkills } from "./mcp-skills.ts";
import { validateHostedSettings } from "./mcp-hosted-client.ts";
import type { HostedClient, HostedSettings } from "./mcp-hosted-client.ts";

export const SERVER_INSTRUCTIONS =
  "Use find_skills to discover installed skills for the current task, or when the user asks whether an installed skill exists for a task. Skip a search for an ordinary question that needs no new capability. Describe the action, target, and relevant constraints. Use general if skills can apply across technologies. Use a technology such as react to filter the results. Compare the recommended descriptions before you call load_skill. Use read_skill_file for a file that the skill names.";

export const FIND_DESCRIPTION =
  "Find recommended installed skills for the current task, or when the user asks whether an installed skill exists for a task. Skip a search for an ordinary question that needs no new capability. Describe the action, target, and relevant constraints. Compare recommended descriptions to choose a skill. Use explain to see matching terms and weak matches. If a detailed search returns a clarification question, repeat it with browse: true.";
export const LOAD_DESCRIPTION =
  "Load the instructions of one skill. Use an id from find_skills. Returns the skill text, its source, and its base directory.";
export const READ_DESCRIPTION =
  "Read one file inside a skill directory. Use a path relative to the base directory that load_skill returns.";

export const HOSTED_LOAD_DESCRIPTION =
  "Load the instructions of one skill. Use an id from find_skills. Returns the skill text, its source, and its file list.";
export const HOSTED_READ_DESCRIPTION = "Read one file inside a skill directory. Use a path from the file list that load_skill returns.";
export const HOSTED_NO_SOURCES_MESSAGE = "no skills are installed on this server";
export const HOSTED_SERVER_ERROR = "the skill store on this server is not available; the server log has details";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (err: unknown): ToolResult => ({
  content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
  isError: true,
});

/** What differs between the stdio server and the hosted one. The tools themselves are registered once, in createServer. */
interface Variant {
  loadDescription: string;
  readDescription: string;
  noSources: string;
  /** undefined = the formatFind default. */
  findText: FindText | undefined;
  showHostPaths: boolean;
  readLimit?: number;
  fail: (err: unknown) => ToolResult;
}

const LOCAL: Variant = {
  loadDescription: LOAD_DESCRIPTION,
  readDescription: READ_DESCRIPTION,
  noSources: NO_SOURCES_MESSAGE,
  findText: undefined,
  showHostPaths: true,
  fail,
};

/** A remote client sees only the text of a RequestError. Any other error goes to the server log. */
export const HOSTED: Variant = {
  loadDescription: HOSTED_LOAD_DESCRIPTION,
  readDescription: HOSTED_READ_DESCRIPTION,
  noSources: HOSTED_NO_SOURCES_MESSAGE,
  findText: {
    loadHint: (id) => `load: call load_skill with id ${id}`,
    noMatch:
      "no match\ntry other words or a simpler task, or retry with general\nIf no installed skill fits, tell the user about any public suggestions below, or continue the task directly without a skill.",
  },
  showHostPaths: false,
  readLimit: 1024 * 1024,
  fail: (err) => {
    if (err instanceof RequestError) return fail(err);
    console.error(err);
    return { content: [{ type: "text", text: HOSTED_SERVER_ERROR }], isError: true };
  },
};

export function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Resolve an id, then close the handle: nothing else needs the database. */
function resolveEntry(
  ctx: Context,
  id: string,
  revision: string | undefined,
  allowedSources: ReadonlySet<string> | undefined,
): { entry: IndexEntry; revision: string; gitDrift: "mcp" | undefined } {
  try {
    const entry = resolveSkill(ctx.db, id, revision, allowedSources, true);
    return {
      entry,
      revision: revision ?? entry.revision,
      gitDrift: ctx.sources.some((s) => s.id === entry.source && "git" === s.kind) ? "mcp" : undefined,
    };
  } finally {
    ctx.db.close();
  }
}

export interface ServerOptions {
  allowedSources?: readonly string[];
  skillsSh?: boolean;
}

function validateAllowedSources(value: unknown, invalidMessage: string): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  try {
    if (!Array.isArray(value)) throw new Error();
    for (const id of value) {
      if ("string" !== typeof id) throw new Error();
      checkId(id);
    }
    return new Set(value);
  } catch {
    throw new Error(invalidMessage);
  }
}

export function validateSessionOptions(options: ServerOptions): void {
  validateAllowedSources(options.allowedSources, "allowedSources must contain valid source IDs");
}

const FIND_INPUT_SCHEMA = z.object({
  task: z.string().describe("Action, target, and relevant constraints in plain words."),
  category: z
    .string()
    .describe("Use a technology such as react, python, or testing to filter the results. Use general to search across technologies."),
  limit: z.number().int().optional(),
  explain: z.boolean().optional(),
  browse: z.boolean().optional(),
  catalogQuery: z.string().optional(),
});
const LOAD_INPUT_SCHEMA = z.object({ id: z.string(), revision: z.string().optional() });
const READ_INPUT_SCHEMA = z.object({ id: z.string(), path: z.string(), revision: z.string().optional() });

const FIND_OUTPUT_SCHEMA = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      revision: z.string(),
      score: z.number(),
      source: z.string(),
      commit: z.string().nullable(),
      license: z.string().nullable(),
      scanVerdict: z.enum(["unknown", "clean", "warn", "critical", "failed"]),
      scanOverridden: z.boolean().nullable(),
      recommended: z.boolean().optional(),
      exact: z.boolean().optional(),
      matchedTerms: z
        .object({
          name: z.array(z.string()),
          description: z.array(z.string()),
          headings: z.array(z.string()),
          body: z.array(z.string()),
        })
        .optional(),
    }),
  ),
  suggestions: z.array(z.object({ id: z.string(), source: z.string() })),
  guidance: z.string(),
  clarification: z.object({ kind: z.literal("refine"), question: z.string(), matchCount: z.number() }).optional(),
});

/** An older hosted server still sends an install count, and a strict client rejects a field that the schema does not have. */
const HOSTED_FIND_OUTPUT_SCHEMA = FIND_OUTPUT_SCHEMA.extend({
  suggestions: z.array(FIND_OUTPUT_SCHEMA.shape.suggestions.element.extend({ installs: z.number().int().optional() })),
});

function registerFind(
  server: McpServer,
  variant: Variant,
  allowedSources: ReadonlySet<string> | undefined,
  skillsSh: boolean,
  hybrid: boolean,
): void {
  server.registerTool(
    "find_skills",
    {
      description:
        FIND_DESCRIPTION +
        (skillsSh
          ? " Supply catalogQuery with a short capability description when the user asks to find or install a public skill or whether one exists for a task, or after a local miss. Do not include task details. " +
            (variant.showHostPaths
              ? "Offer catalog suggestions to the user. Wait for an explicit request before installation."
              : HOSTED_SUGGESTION_GUIDANCE)
          : "") +
        (hybrid ? " Search the local catalog. Use load_skill for a local result." : ""),
      inputSchema: FIND_INPUT_SCHEMA,
      outputSchema: FIND_OUTPUT_SCHEMA,
    },
    async ({ task, category, limit, explain, catalogQuery, browse }) => {
      try {
        const categoryQuery = parseFindCategory(category);
        if (categoryQuery === undefined) throw new RequestError(FIND_CATEGORY_ERROR);
        const result = await searchSkills(task, limit, true === explain, skillsSh, allowedSources, catalogQuery, browse, categoryQuery);
        const { hits, showLoadHint, noSources, suggestions, clarification } = result;
        const guidance = findGuidance("mcp", result);
        const message = clarification
          ? `${guidance}\n\n${formatClarification(clarification)}`
          : (noSources ? variant.noSources : formatFind(hits, showLoadHint, variant.findText)) +
            formatSuggestions(suggestions, !variant.showHostPaths) +
            `\n\n${guidance}`;
        return {
          ...ok(message),
          structuredContent: {
            results: hits,
            guidance,
            suggestions: suggestions.map(({ id, source }) => ({ id, source })),
            ...(clarification ? { clarification } : {}),
          },
        };
      } catch (err) {
        return variant.fail(err);
      }
    },
  );
}

function registerHosted(server: McpServer, hosted: HostedClient): void {
  const loadGuide = "Use hosted_load_skill for this hosted result. An unprefixed load_skill hint refers to hosted_load_skill here.";
  const fileGuide = "Use hosted_read_skill_file for this hosted skill's supporting files.";
  const forward = async (name: string, args: Record<string, unknown>, signal: AbortSignal, guidance?: string): Promise<CallToolResult> => {
    const result = await hosted.callTool(name, args, signal);
    if (result.isError || guidance === undefined) return result;
    return { ...result, content: [{ type: "text", text: guidance }, ...result.content] };
  };
  server.registerTool(
    "hosted_find_skills",
    {
      description:
        "Search the remote Margrave catalog. Use hosted_load_skill for a result. The hosted endpoint receives these arguments. " +
        "Use only a short public capability description for catalogQuery. The hosted endpoint can send it to skills.sh after a catalog miss.",
      inputSchema: FIND_INPUT_SCHEMA.extend({
        task: z.string().describe("Action, target, and relevant constraints. Omit personal and confidential details unless needed."),
      }),
      outputSchema: HOSTED_FIND_OUTPUT_SCHEMA,
    },
    (args, { mcpReq }) => forward("find_skills", args, mcpReq.signal, loadGuide),
  );
  server.registerTool(
    "hosted_load_skill",
    {
      description: "Load a skill ID and revision from remote Margrave. Use hosted_read_skill_file for its supporting files.",
      inputSchema: LOAD_INPUT_SCHEMA,
    },
    (args, { mcpReq }) => forward("load_skill", args, mcpReq.signal, fileGuide),
  );
  server.registerTool(
    "hosted_read_skill_file",
    {
      description: "Read a supporting file from remote Margrave. Use the ID, revision, and file path from hosted_load_skill.",
      inputSchema: READ_INPUT_SCHEMA,
    },
    (args, { mcpReq }) => forward("read_skill_file", args, mcpReq.signal),
  );
}

export function createServer(variant: Variant = LOCAL, options: ServerOptions & { hostedClient?: HostedClient } = {}): McpServer {
  const allowedSources = validateAllowedSources(options.allowedSources, "allowedSources must contain valid source IDs");
  const hosted = options.hostedClient;
  const hybrid = hosted !== undefined;
  const instructions =
    SERVER_INSTRUCTIONS + (hybrid ? " For the hosted catalog, use hosted_find_skills, hosted_load_skill, and hosted_read_skill_file." : "");
  const skills = margraveSkills(
    allowedSources,
    variant.readLimit,
    variant.showHostPaths ? undefined : (err) => variant.fail(err).content[0]!.text,
  );
  const server = new McpServer({ name: "margrave", version: version() }, { instructions, extensions: [skills.extension] });
  skills.install(server);

  registerFind(server, variant, allowedSources, true === options.skillsSh, hybrid);

  server.registerTool(
    "load_skill",
    {
      description: variant.loadDescription + (hybrid ? " Load a local skill. Use read_skill_file for a local supporting file." : ""),
      inputSchema: LOAD_INPUT_SCHEMA,
    },
    async ({ id, revision }) => {
      try {
        validateRevision(revision);
        const ctx = await loadContext();
        if (null === ctx)
          return variant.fail(new RequestError(revision === undefined ? variant.noSources : "skill revision changed; search again"));
        const selected = resolveEntry(ctx, id, revision, allowedSources);
        const result = await loadSkill(selected.entry, ctx.sources, selected.revision, selected.gitDrift, variant.readLimit);
        return ok(formatLoad(result, { hostPaths: variant.showHostPaths }));
      } catch (err) {
        return variant.fail(err);
      }
    },
  );

  server.registerTool(
    "read_skill_file",
    { description: variant.readDescription, inputSchema: READ_INPUT_SCHEMA },
    async ({ id, path, revision }) => {
      try {
        validateRevision(revision);
        const ctx = await loadContext();
        if (null === ctx)
          return variant.fail(new RequestError(revision === undefined ? variant.noSources : "skill revision changed; search again"));
        const selected = resolveEntry(ctx, id, revision, allowedSources);
        return ok(await readSelectedFile(selected.entry, path, selected.revision, selected.gitDrift, variant.readLimit));
      } catch (err) {
        return variant.fail(err);
      }
    },
  );

  if (hosted !== undefined) registerHosted(server, hosted);
  return server;
}

export function localMcpOptions(hostedUrl?: string): ServerOptions & { skillsSh: boolean; hosted?: HostedSettings } {
  const token = process.env["MARGRAVE_HOSTED_TOKEN"];
  const hosted = hostedUrl === undefined ? undefined : { url: hostedUrl, ...(token === undefined ? {} : { token }) };
  if (hosted !== undefined) {
    try {
      validateHostedSettings(hosted);
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
  }
  const value = process.env["MARGRAVE_ALLOWED_SOURCES"];
  const ids = value === undefined ? undefined : "" === value.trim() ? [] : value.split(",").map((id) => id.trim());
  validateAllowedSources(ids, "MARGRAVE_ALLOWED_SOURCES must contain comma-separated source IDs");
  return {
    ...(ids === undefined ? {} : { allowedSources: ids }),
    ...(hosted === undefined ? {} : { hosted }),
    skillsSh: "1" === process.env["MARGRAVE_SKILLS_SH"],
  };
}
