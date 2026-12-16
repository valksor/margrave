export function pushed(input: string): string[];
export function checkPush(repo: string, input: string): Promise<{ lines: string[]; ok: boolean }>;
