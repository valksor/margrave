import { FIELDS } from "./bm25.ts";
import type { MatchedTerms } from "./bm25.ts";
import { clean, cleanBlock, shellQuote } from "./text.ts";

export interface FindHit {
  id: string;
  name: string;
  description: string;
  revision: string;
  score: number;
  recommended?: boolean;
  exact?: boolean;
  matchedTerms?: MatchedTerms;
}

export interface FindText {
  /** Last line under the hits. */
  loadHint: (id: string) => string;
  /** Full text when there is no hit. */
  noMatch: string;
}

const CLI_FIND_TEXT: FindText = {
  loadHint: (id) => `load: margrave load ${shellQuote(id)}`,
  noMatch:
    "no match\ntry other words or a simpler task, or retry with general, or list everything with: margrave list --skills\nIf no installed skill fits, check any public suggestions below before continuing the task directly. To add a skill, run: margrave install <owner/repo|path>",
};

export function formatFind(hits: readonly FindHit[], showLoadHint: boolean, text: FindText = CLI_FIND_TEXT): string {
  if (0 === hits.length) return text.noMatch;
  const lines: string[] = [];
  hits.forEach((h, i) => {
    lines.push(`${i + 1}. ${clean(h.id)}  (score ${h.score.toFixed(3)}${false === h.recommended ? ", weak match" : ""})`);
    lines.push(`   ${clean(h.description)}`);
    lines.push(`   revision: ${clean(h.revision)}`);
    if (true === h.exact) lines.push("   exact name or id");
    if (h.matchedTerms !== undefined) {
      const matched = h.matchedTerms;
      const fields = FIELDS.filter((field) => 0 < matched[field].length).map((field) => `${field} (${matched[field].join(", ")})`);
      if (0 < fields.length) lines.push(`   matches in ${fields.join(", ")}`);
    }
  });
  const top = hits[0];
  if (showLoadHint && top !== undefined) lines.push(text.loadHint(clean(top.id)));
  return lines.join("\n");
}

const MAX_LISTED_FILES = 200;

export interface LoadResult {
  id: string;
  source: string;
  spec: string;
  commit: string | null;
  base: string;
  frontmatter: string;
  files: string[];
  body: string;
}

/** The load header is metadata, so it is cleaned. The body is the payload and stays unchanged. */
export function formatLoad(r: LoadResult, opts: { hostPaths?: boolean } = {}): string {
  const shown = r.files.slice(0, MAX_LISTED_FILES).map((f) => `- ${clean(f)}`);
  if (r.files.length > MAX_LISTED_FILES) shown.push(`- ... ${r.files.length - MAX_LISTED_FILES} more`);
  const header = [
    `skill: ${clean(r.id)}`,
    `source: ${clean(r.source)}${"" === r.spec || false === opts.hostPaths ? "" : ` (${clean(r.spec)})`}`,
    `commit: ${null === r.commit ? "none (local directory)" : clean(r.commit)}`,
    ...(false === opts.hostPaths ? [] : [`base: ${clean(r.base)}`]),
    "frontmatter:",
    "---",
    cleanBlock(r.frontmatter),
    "---",
    "files:",
    ...shown,
    "body:",
  ].join("\n");
  return `${header}\n${r.body}`;
}
