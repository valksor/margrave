export type ScanResult = { findings: string[]; reason?: string; files?: number };
export function scanMarkdown(repo: string, options?: { binary?: string; files?: string[] }): Promise<ScanResult>;
