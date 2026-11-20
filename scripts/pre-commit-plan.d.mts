export function planPreCommit(stagedFiles: readonly string[], opts?: { merging?: boolean }): { lint: string[]; typecheck: boolean }
