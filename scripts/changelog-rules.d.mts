export const FOLDER: string;
export const FILE: string;
export const NAME: RegExp;
export function git(repo: string, args: readonly string[]): string;
export function lines(text: string): string[];
export function formatFindings(repo: string, commit?: string): string[];
export function secretFindings(repo: string, commit: string, paths: readonly string[]): string[];
