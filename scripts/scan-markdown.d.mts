export type ScanResult = { findings: string[]; reason?: string; files?: number };
export type ScanOptions = { binary?: string; files?: string[]; at?: string };
export function scanMarkdown(repo: string, options?: ScanOptions): Promise<ScanResult>;
export function scanReport(repo: string, options?: ScanOptions): Promise<{ lines: string[]; ok: boolean }>;
