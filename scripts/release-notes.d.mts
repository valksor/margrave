export type Fragment = { name: string; type: string; text: string; credit: string };
export function renderFragments(entries: readonly Fragment[]): string;
export function releaseNotes(repo: string, backfill?: string): string;
export function changelogFile(repo: string, version: string, date: string, backfill?: string): string;
