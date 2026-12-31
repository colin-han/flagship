export interface DepsFs {
  readFile(p: string): Promise<Buffer | string>
  readdir(p: string): Promise<string[]>
  stat(p: string): Promise<{ mtimeMs: number }>
  writeFile(p: string, s: string): Promise<void>
}
export const RECORD_NAME: string
export const realFs: DepsFs
export function dependencyFingerprint(root: string, fs?: DepsFs): Promise<string>
export function depsRootFor(repoRoot: string, env?: Record<string, string | undefined>): string
export type DepsResult = { ok: true; installed: false } | { ok: true; installed: true; reason: string } | { ok: false; reason: string; output: string }
export function checkDependencies(
  root: string,
  opts?: {
    install: () => Promise<{ ok: boolean; output: string }>
    fs?: DepsFs
    fingerprint?: (root: string, fs: DepsFs) => Promise<string>
    warn?: (msg: string) => void
  }
): Promise<DepsResult>
