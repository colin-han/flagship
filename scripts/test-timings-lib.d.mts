export type RunKind = 'check:merge' | 'test' | 'test:slow' | 'e2e'
export interface FileTiming {
  file: string
  ms: number
  tests: number
  passed: number
  failed: number
  ok: boolean
}
export interface CaseTiming {
  file: string
  name: string
  ms: number
  state: 'passed' | 'failed' | 'skipped'
}
export interface TimingRecord {
  v: 1
  /** 开始时间（ISO） */
  at: string
  kind: RunKind
  /** check:merge 的记录分两种：total = 整次检查；vitest = 其中一次 vitest 运行 */
  part?: 'total' | 'vitest'
  commit?: string
  dirty?: boolean
  durationMs: number
  /** false = 中途停掉 */
  complete: boolean
  ok: boolean
  /** check:merge 失败时是哪一项 */
  failedStep?: string
  files?: FileTiming[]
  cases?: CaseTiming[]
}
export interface Ranked {
  file: string
  name?: string
  medianMs: number
  runs: number
  failed: number
}
export interface Flaky {
  commit: string
  file: string
  name?: string
  failedAt: string
  passedAt: string
}
export interface Summary {
  records: number
  totals: { kind: RunKind; runs: number; medianMs: number }[]
  files: Ranked[]
  cases: Ranked[]
  flaky: Flaky[]
}
export const DIR_NAME: string
export const MAX_AGE_DAYS: number
export const MAX_BYTES: number
export const SLOW_CASE_MS: number
export function timingsDir(cwd: string): string
export function gitInfo(cwd: string): { commit?: string; dirty?: boolean }
export function suiteKind(tool: 'vitest' | 'playwright', argv: readonly string[], env?: Record<string, string | undefined>): RunKind | undefined
export function notableCases(cases: readonly CaseTiming[]): CaseTiming[]
export function prune(dir: string, options?: { now?: number; maxAgeDays?: number; maxBytes?: number }): void
export function writeRecord(record: TimingRecord, options?: { cwd?: string; dir?: string; now?: number; warn?: (message: string) => void; maxAgeDays?: number; maxBytes?: number }): boolean
export function readRecords(dir: string, since?: number): TimingRecord[]
export function median(values: readonly number[]): number
export function summarize(records: readonly TimingRecord[]): Summary
