export function lockFilePaths(env?: Record<string, string | undefined>, platform?: string, home?: string): string[]
export function checkLocks(files: { path: string; content: string }[], now: number): { ok: true } | { ok: false; reason: string }
