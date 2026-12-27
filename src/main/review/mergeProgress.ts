import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { PROGRESS_MIN_SAMPLES, median, progressAt, type AppMergeProgress } from '../../shared/appMergeProgress'
import { writeFileAtomic } from '../store/atomicFile'

/** 合并 / 同步 / 压力段各步骤的历史耗时与这次运行的进度。历史只用于显示进度条，读写出问题不影响合并。 */

export const MERGE_HISTORY_FILE = 'app-merge-history.json'
export const HISTORY_KEEP = 20

/** 步骤键 → 最近几次的耗时（毫秒），旧的在前。 */
export type StepHistory = Record<string, number[]>
export interface StepSample {
  key: string
  ms: number
}

/** 按「类别 + 检查分档 + 命令（或步骤名）」区分。 */
export const stepKey = (kind: 'merge' | 'stress' | 'sync', tier: string, command: string): string => JSON.stringify([kind, tier, command])

/** 文件没有或损坏时当作没有历史。 */
export async function readHistory(file: string): Promise<StepHistory> {
  try {
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
    const out: StepHistory = {}
    for (const [k, v] of Object.entries(raw)) if (Array.isArray(v)) out[k] = v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0).slice(-HISTORY_KEEP)
    return out
  } catch {
    return {}
  }
}

export async function addHistory(file: string, samples: readonly StepSample[]): Promise<void> {
  if (samples.length === 0) return
  const history = await readHistory(file)
  for (const s of samples) history[s.key] = [...(history[s.key] ?? []), s.ms].slice(-HISTORY_KEEP)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, JSON.stringify(history))
}

/** 一次运行的步骤计划与计时。 */
export class RunProgress {
  private plan: { key: string; done: boolean }[] | undefined
  private current: { key: string; startedAt: number } | undefined
  private floor = 0
  private readonly timed: StepSample[] = []
  /** 失败或重跑过的步骤：不计入历史 */
  private readonly excluded = new Set<string>()

  constructor(
    private readonly history: StepHistory,
    private readonly now: () => number
  ) {}

  /** 这次要走的全部步骤；之前已经走过的（试合并）算完成。 */
  setPlan(keys: readonly string[]): void {
    const passed = new Set(this.timed.map((s) => s.key))
    this.plan = keys.map((key) => ({ key, done: passed.has(key) }))
  }

  /** 进入下一步；key 为空 = 现在没有在执行（等待合入、等待重试），进度停住。 */
  enter(key: string | undefined): void {
    this.keep()
    this.leave()
    if (key !== undefined) this.current = { key, startedAt: this.now() }
  }

  /** 当前步骤失败、要重跑：它不计入历史，重跑那一次的预估加进总时长。 */
  fail(): void {
    if (!this.current) return
    this.keep()
    const { key } = this.current
    this.excluded.add(key)
    const i = this.plan?.findIndex((s) => s.key === key && !s.done) ?? -1
    if (i >= 0) this.plan?.splice(i, 0, { key, done: false })
  }

  /** 这次成功走完后记入历史的耗时。 */
  samples(): StepSample[] {
    return this.timed.filter((s) => !this.excluded.has(s.key))
  }

  /** 有任何一步历史不够就不给预估。 */
  snapshot(): AppMergeProgress | undefined {
    if (!this.plan) return undefined
    let doneMs = 0
    let totalMs = 0
    let samples = Number.POSITIVE_INFINITY
    for (const s of this.plan) {
      const past = this.history[s.key] ?? []
      if (past.length < PROGRESS_MIN_SAMPLES) return undefined
      const ms = median(past)
      samples = Math.min(samples, past.length)
      totalMs += ms
      if (s.done) doneMs += ms
    }
    if (this.plan.length === 0) return undefined
    const key = this.current?.key
    const current = this.current && key !== undefined && this.plan.some((s) => s.key === key && !s.done) ? { startedAt: this.current.startedAt, estimateMs: median(this.history[key] ?? [0]) } : undefined
    return { doneMs, totalMs, ...(current ? { current } : {}), floor: this.floor, samples }
  }

  /** 改动之前记下现在走到哪了，之后不倒退。 */
  private keep(): void {
    const p = this.snapshot()
    if (p) this.floor = progressAt(p, this.now()).ratio
  }

  private leave(): void {
    if (!this.current) return
    const { key, startedAt } = this.current
    this.current = undefined
    this.timed.push({ key, ms: Math.max(0, this.now() - startedAt) })
    const step = this.plan?.find((s) => s.key === key && !s.done)
    if (step) step.done = true
  }
}
