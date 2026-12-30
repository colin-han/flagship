export interface Selection {
  run: string[]
  skip: string[]
  /** 全跑的原因 */
  reason?: string
}
export interface Selector {
  all: string[]
  select(files: readonly string[] | undefined): Promise<Selection>
  close(): Promise<void>
}
export const SLOW_PROJECT: string
export const PATH_TESTS: Record<string, string[]>
export const SCAN_GUARD_TESTS: string[]
export function classify(files: readonly string[] | undefined): { all: string } | { graph: string[]; tests: string[] }
export function changedFiles(cwd: string, base: string): { from: string; files: string[] } | undefined
export function openSelector(root: string): Promise<Selector>
export function relatedUnitTests(root: string, files: readonly string[]): Promise<string[]>
export function resolveBase(cwd: string, name?: string): string
export function repoRoot(): string
