export interface RunResult {
  code: number
  stdout: string
}
export interface SetupDeps {
  run(argv: string[], opts?: { cwd?: string; capture?: boolean }): Promise<RunResult>
  clonefile(from: string, to: string): Promise<void>
  isAlive(pid: number): boolean
  now(): number
  sleep(ms: number): Promise<void>
  log(text: string): void
  pid: number
  platform: string
  env: Record<string, string | undefined>
  yarn: string[]
  signal?: AbortSignal
}
export const LOCK_NAME: string
export const CLONEFILE_PY: string
export function findCheckout(porcelain: string, branch: string): string | undefined
export function processesUsing(dir: string, deps: SetupDeps): Promise<number[]>
export function acquireLock(file: string, deps: SetupDeps, opts: { waitMs: number; pollMs: number }): Promise<(() => Promise<void>) | undefined>
export function setupWorktree(opts: { cwd: string; replace?: boolean }, deps: SetupDeps): Promise<{ code: number; cloned: boolean; reason?: string }>
