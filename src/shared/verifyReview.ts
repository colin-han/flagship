import type { VerifyRecord } from './verify'

/**
 * 全量失败的归因、验证 agent 的考核和 memory 修改（docs/requirements/verification-agent.md 第 2、3 节）。
 * 主进程与界面共用的类型和公式。
 */

/**
 * task：某个任务引起；combo：单独没问题、合在一起才出现；other：不是任务带来的提交（直改、文档等）；
 * flaky：偶发；environment：上次通过的提交现在也失败，输出里有环境迹象；unrelated：同样现在也失败，但没有明确迹象；unknown：没查出来。
 */
export type CauseKind = 'task' | 'combo' | 'other' | 'flaky' | 'environment' | 'unrelated' | 'unknown'

export interface Cause {
  test: string
  kind: CauseKind
  /** task / combo：合入后开始失败的任务 */
  taskId?: string
  /** combo：是同一个父任务的几个子任务合在一起（taskId 是父任务） */
  within?: true
  /** 给人看的依据 */
  note: string
}

/** 一次漏选：任务引起了这些失败，合并前验证时一个也没选。 */
export interface VerifyMiss {
  id: number
  at: string
  taskId: string
  /** 修复任务 */
  fixId: string
  /** 失败的测试（用例名）和它们的文件 */
  tests: string[]
  files: string[]
  /** 当时那次验证 */
  record: Pick<VerifyRecord, 'n' | 'base' | 'head' | 'reference'>
  /** 失败输出的末尾 */
  output: string
  /** 分析过了 */
  review?: MissReview
}

export interface MissReview {
  at: string
  /** 为什么没选到 */
  why?: string
  /** 采用了的 memory 修改 */
  change?: number
  /** 没有修改 memory 的原因 */
  note?: string
}

/** app 对验证 agent memory 的一次修改。 */
export interface MemoryChange {
  id: number
  at: string
  /** 依据的漏选 */
  missId: number
  taskId: string
  why: string
  add: string[]
  remove: string[]
  /** 回放了几个历史问题 */
  replayed: number
  /** 到了回放上限、或提交找不到，没回放的个数；都回放了的不记 */
  unreplayed?: number
  /** 用户退回的时间 */
  revertedAt?: string
}

export const SCORE_DAYS = 30
/** 漏一个问题的代价 = 几次全量的用时 */
export const MISS_COST_RUNS = 10

export interface ScoreInput {
  /** 验证过的任务数 */
  tasks: number
  /** 选中的测试一共跑了多久 */
  testMs: number
  /** 一次全量的用时 */
  fullMs: number
  missed: number
}

/** 得分 = 100 ×（1 − 总代价 ÷ 每个任务都跑全量的用时）；没有任务或没有全量用时算不出来。漏得多时是负数。 */
export function verifyScore(x: ScoreInput): number | undefined {
  const all = x.tasks * x.fullMs
  if (all <= 0) return undefined
  // + 0：不要出现 -0
  return Math.round(100 * (1 - (x.testMs + x.missed * MISS_COST_RUNS * x.fullMs) / all)) + 0
}

export interface VerifyScoreView {
  days: number
  /** 验证过的任务数（没验证成的不算） */
  tasks: number
  testMs: number
  /** 一次全量的用时（最近几次的中位数）；还没有完整跑过时没有 */
  fullMs?: number
  /** 合并前发现的、漏掉的问题数 */
  caught: number
  missed: number
  score?: number
  /** 发现数 ÷（发现数 + 漏选数），0–1；没有问题时没有 */
  detection?: number
  misses: VerifyMiss[]
  changes: MemoryChange[]
}

const median = (list: readonly number[]): number | undefined => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

/** 验证发现的问题：有不是别的任务正在修的稳定失败。 */
export const foundProblem = (r: VerifyRecord): boolean => r.outcome === 'failed' && r.stable.some((t) => !r.known?.includes(t))

/** 最近 30 天的考核。同一个任务反复没通过，算发现一个问题。 */
export function scoreView(x: { now: number; records: readonly VerifyRecord[]; misses: readonly VerifyMiss[]; changes: readonly MemoryChange[]; fullRuns: readonly { at: string; ms: number }[] }): VerifyScoreView {
  const from = x.now - SCORE_DAYS * 24 * 60 * 60_000
  const recent = <T extends { at: string }>(list: readonly T[]): T[] => list.filter((i) => Date.parse(i.at) >= from)
  const records = recent(x.records).filter((r) => r.outcome !== 'fallback')
  const misses = recent(x.misses)
  const tasks = new Set(records.map((r) => r.taskId)).size
  const testMs = records.reduce((sum, r) => sum + r.runs.reduce((n, run) => n + run.ms, 0), 0)
  const caught = new Set(records.filter(foundProblem).map((r) => r.taskId)).size
  const missed = misses.length
  const fullMs = median(recent(x.fullRuns).map((r) => r.ms))
  const score = fullMs === undefined ? undefined : verifyScore({ tasks, testMs, fullMs, missed })
  return {
    days: SCORE_DAYS, tasks, testMs, caught, missed,
    ...(fullMs !== undefined ? { fullMs } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(caught + missed > 0 ? { detection: caught / (caught + missed) } : {}),
    misses: misses.toReversed(),
    changes: x.changes.toReversed()
  }
}

/** 得分旁边的说明：什么时候不能当真。 */
export function scoreHint(v: VerifyScoreView): string | undefined {
  if (v.tasks === 0) return '这段时间还没有验证过任务'
  if (v.fullMs === undefined) return '还没有完整跑过全量测试，算不出得分'
  if (v.caught + v.missed === 0) return '这段时间没有发现问题，得分不可信：什么都不跑反而分最高'
  return undefined
}

const KIND_TEXT: Record<CauseKind, string> = { task: '某个任务引起', combo: '合在一起才出现', other: '不是任务带来的提交引起', flaky: '偶发', environment: '环境问题', unrelated: '和改动无关，原因不明', unknown: '没查出来' }

/** 写进修复任务的一条。 */
export const causeText = (c: Cause): string => `${c.test}：${c.kind === 'task' ? `${c.taskId} 引起` : KIND_TEXT[c.kind]}。${c.note}`
