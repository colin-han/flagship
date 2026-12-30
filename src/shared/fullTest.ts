import type { AppMergeProgress } from './appMergeProgress'
import type { Task, TaskStatus } from './types'

/**
 * 全量测试（docs/requirements/merge-checks.md §6）：每晚、阶段完成前或用户手动触发，由 app 在单独的目录里固定测主工作分支的一个提交。
 * 这里是主进程与界面共用的类型和判定。
 */

/** 每晚运行的默认时间（本机时区）。 */
export const DEFAULT_NIGHTLY_AT = '20:00'

/** 失败的测试第二次还失败 = stable；第二次通过 = flaky。 */
export type TestFixKind = 'stable' | 'flaky'

/** 全量测试建的修复任务上的标记：未完成期间，同样的失败只追加进展，不重复建任务。 */
export interface TestFixInfo {
  kind: TestFixKind
  /** 第几次全量测试；合并前验证建的是 0 */
  run: number
  /** 合并前验证建的：当时在验证哪个任务 */
  from?: string
  /** 这个任务负责修的测试 */
  tests: string[]
  /** 之后的第几次全量测试里，这些测试都通过了：任务还没结束，但不再拦住发布 */
  passed?: number
  /** 查明是环境问题，不是代码引起的：不再拦住发布 */
  environment?: true
}

/** 为什么跑：每晚、用户手动、阶段 P-n 完成前。 */
export type FullTestReason = 'nightly' | 'manual' | `phase:${string}`

export const phaseOfReason = (r: FullTestReason): string | undefined => (r.startsWith('phase:') ? r.slice('phase:'.length) : undefined)

export function reasonsText(reasons: readonly FullTestReason[]): string {
  return reasons.map((r) => (r === 'nightly' ? '每晚' : r === 'manual' ? '手动' : `${phaseOfReason(r)} 完成前`)).join('、')
}

/** 跑完的一次。环境问题没跑成的不算。 */
export interface FullTestResult {
  n: number
  commit: string
  /** 结束时间（ISO） */
  at: string
  minutes: number
  reasons: FullTestReason[]
  stable: string[]
  flaky: string[]
}

/** 通过 = 没有稳定失败；偶发失败另建任务，不影响结论。 */
export const fullTestPassed = (r: Pick<FullTestResult, 'stable'>): boolean => r.stable.length === 0

export interface FullTestCurrent {
  n: number
  commit: string
  reasons: FullTestReason[]
  step: string
  command?: string
  /** 开始时间（毫秒） */
  startedAt: number
  progress?: AppMergeProgress
}

export interface FullTestView {
  /** 设了全量测试命令 */
  configured: boolean
  /** 每晚几点跑；没打开时没有 */
  nightlyAt?: string
  current?: FullTestCurrent
  /** 已经排上、还没开始的原因 */
  waiting?: string
  /** 没在跑全量测试时，在查失败是谁引起的、或在改进验证 agent 的 memory */
  followUp?: string
  last?: FullTestResult
  /** 上次通过后又合入了几个任务；没有通过过、或算不出来时没有 */
  mergedSincePass?: number
  /** 有没有通过过 */
  everPassed: boolean
  /** 项目没有发布方式（不能打开自动发布）的原因 */
  releaseUnavailable?: string
}

const CLOSED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done', 'cancelled'])

/** 还没结束的修复任务。 */
export const openTestFixes = (tasks: readonly Task[], kind: TestFixKind): Task[] => tasks.filter((t) => t.testFix?.kind === kind && !CLOSED.has(t.status))

/** 稳定失败还没修好的任务：拦住发布和阶段完成。 */
export const blockingFixes = (tasks: readonly Task[]): Task[] => openTestFixes(tasks, 'stable').filter((t) => t.testFix?.passed === undefined && !t.testFix?.environment)

/** 一句话说明；没有没修好的返回 undefined。 */
export function blockingFixesText(tasks: readonly Task[]): string | undefined {
  const fixes = blockingFixes(tasks)
  return fixes.length > 0 ? `全量测试发现的问题还没修好：${fixes.map((t) => t.id).join('、')}` : undefined
}

/** 发布拦截标记文件的内容：每行「fix<TAB>任务号<TAB>说明」；没有要拦的返回 undefined。 */
export function releaseMarkerContent(tasks: readonly Task[]): string | undefined {
  const fixes = blockingFixes(tasks)
  return fixes.length > 0 ? `${fixes.map((t) => `fix\t${t.id}\t${t.title}（${t.testFix?.tests.join('; ') ?? ''}）`).join('\n')}\n` : undefined
}

/** 手动发布前的提示。没设全量测试的项目返回 undefined。 */
export function releaseHint(v: FullTestView | null | undefined): string | undefined {
  if (!v?.configured) return undefined
  if (v.current) return '全量测试正在运行'
  if (!v.everPassed) return '全量测试还没有通过过'
  if (v.mergedSincePass === undefined) return '算不出上次全量通过后合入了几个任务'
  return v.mergedSincePass === 0 ? '上次全量通过后没有合入新任务' : `上次全量通过后又合入了 ${v.mergedSincePass} 个任务`
}

export function resultText(r: FullTestResult): string {
  const flaky = r.flaky.length > 0 ? `，偶发失败 ${r.flaky.length} 个` : ''
  return fullTestPassed(r) ? `通过${flaky}` : `没通过：稳定失败 ${r.stable.length} 个${flaky}`
}

/** 左栏那一行的说明。 */
export function fullTestLine(v: FullTestView): string {
  if (v.current) return `#${v.current.n}（${reasonsText(v.current.reasons)}）· ${v.current.step}`
  if (v.waiting !== undefined) return v.waiting
  if (v.followUp !== undefined) return v.followUp
  if (v.last) return `上次${resultText(v.last)}`
  return v.nightlyAt !== undefined ? `还没跑过，每晚 ${v.nightlyAt} 运行` : '还没跑过'
}

/** at（HH:mm，本机时区）最近一次到点的时刻，不晚于 now。 */
export function lastDue(at: string, now: number): Date {
  const [h, m] = at.split(':').map(Number)
  const d = new Date(now)
  d.setHours(h, m, 0, 0)
  if (d.getTime() > now) {
    d.setDate(d.getDate() - 1)
    d.setHours(h, m, 0, 0)
  }
  return d
}
