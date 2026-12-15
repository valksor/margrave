// Tokenizer and query terms for the FTS5 index. Pure and deterministic: no I/O, no clock, no randomness.
import { stemmer } from "stemmer";

export const FIELDS = ["name", "description", "headings", "body"] as const;
export type Field = (typeof FIELDS)[number];

export const FIELD_WEIGHTS: Readonly<Record<Field, number>> = {
  name: 2,
  description: 5,
  headings: 1,
  body: 0.3,
};

export const BODY_TOKEN_LIMIT = 2000;
export const NAME_BONUS = 10;
const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 25;
/** Cap on OR terms in one FTS query: 20k terms took 33 s, which would block a hosted event loop. */
export const MAX_QUERY_TERMS = 32;

// Two-letter tech tokens (go, js, ci, db) are meaningful, so the minimum token
// length is 2. These grammar words are dropped instead.
const STOPWORDS = new Set([
  "is",
  "in",
  "on",
  "at",
  "to",
  "of",
  "or",
  "if",
  "it",
  "be",
  "as",
  "by",
  "we",
  "do",
  "no",
  "so",
  "up",
  "an",
  "my",
  "me",
  "us",
  "the",
  "and",
  "for",
  "with",
  "use",
  "used",
  "using",
  "when",
  "into",
  "from",
  "your",
  "that",
  "this",
  "you",
  "are",
  "not",
  "any",
  "its",
  "how",
  "why",
  "what",
  "which",
  "will",
  "can",
  "get",
  "set",
  "via",
  "per",
  "out",
  "new",
  "two",
  "all",
  "but",
  "has",
  "have",
  "had",
  "was",
  "were",
  "them",
  "then",
  "than",
  "over",
  "under",
  "before",
  "after",
]);

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;

/** Lazily yields normalized words, stemming ASCII terms and keeping duplicates. */
function* tokens(input: string, originals?: Map<string, string>): Generator<string> {
  for (const [raw] of input.normalize("NFC").toLowerCase().matchAll(WORD)) {
    const ascii = /^[a-z0-9]+$/u.test(raw);
    if (STOPWORDS.has(raw)) continue;
    const word = ascii ? stemmer(raw) : raw;
    if ((ascii && 2 > word.length) || STOPWORDS.has(word)) continue;
    originals?.set(raw, word);
    yield word;
  }
}

/** Normalize words, drop stopwords, and stem ASCII terms. Keeps duplicates. */
export function tokenize(input: string): string[] {
  return [...tokens(input)];
}

/** The four space-joined token strings of one skill, one per FTS column. */
export type TokenStrings = Record<Field, string>;
export type MatchedTerms = Record<Field, string[]>;

/** Test indexed evidence for a non-exact search candidate. Such a candidate has at least one query term. */
export function hasRecommendationEvidence(terms: readonly string[], matched: MatchedTerms): boolean {
  if (1 === terms.length) return 0 < matched.name.length;
  const all = new Set(FIELDS.flatMap((field) => matched[field]));
  const prominent = new Set([...matched.name, ...matched.description, ...matched.headings]);
  return all.size === terms.length || (2 <= prominent.size && prominent.size * 3 >= terms.length);
}

/** Build the token strings for one skill. Body is cut to its first 2000 tokens; duplicates stay, so term frequency is kept. */
export function buildFieldTokens(parts: { name: string; description: string; headings: readonly string[]; body: string }): TokenStrings {
  return {
    name: tokenize(parts.name).join(" "),
    description: tokenize(parts.description).join(" "),
    headings: tokenize(parts.headings.join("\n")).join(" "),
    body: tokenize(parts.body).slice(0, BODY_TOKEN_LIMIT).join(" "),
  };
}

export interface QueryTerms {
  terms: string[];
  originals: ReadonlyMap<string, string>;
}

/** Only the distinct stems enter MATCH. Keep their original forms for ordering. */
export function queryTerms(task: string): QueryTerms {
  const originals = new Map<string, string>();
  const seen = new Set<string>();
  for (const token of tokens(task, originals)) {
    seen.add(token);
    if (seen.size === MAX_QUERY_TERMS) break;
  }
  return { terms: [...seen], originals };
}

/** Count each query stem once, even when multiple original forms match. */
export function originalMatches(text: string, originals: ReadonlyMap<string, string>): number {
  const found = new Set<string>();
  for (const word of text.normalize("NFC").toLowerCase().match(WORD) ?? []) {
    const stem = originals.get(word);
    if (stem !== undefined) found.add(stem);
  }
  return found.size;
}

export function clampLimit(limit: unknown): number {
  const n = Math.trunc(Number(limit));
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}
