/** Each ref as its local commit and the commit the remote holds, or undefined when the line names none. */
export function pushed(input: string): [string, string | undefined][];
export function checkPush(repo: string, input: string): Promise<{ lines: string[]; ok: boolean }>;
