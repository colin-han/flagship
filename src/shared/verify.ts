import type { ModelSlot } from './modelProfiles'
import { VERIFY_DIR_NAME } from './roles'

/**
 * 合并前验证（docs/requirements/verification-agent.md 第 2 节）：任务请求合并后，一次性的只读会话按改动选测试，由 app 在单独的目录里运行。
 * 这里是主进程与界面共用的类型和文字。
 */

/** 验证 agent 默认用的模型槽位。 */
export const DEFAULT_VERIFY_SLOT: ModelSlot = 'reviewer'

/** 验证 agent 的 memory 用的名字；会话不能叫这个。 */
export const VERIFY_MEMORY = VERIFY_DIR_NAME

/** 仓库里的初始 memory：还没写过时，从主工作分支读。 */
export const VERIFY_MEMORY_SEED = '.flagship/verify-memory.md'

/** passed：选中的测试都通过（偶发失败不算）；failed：打回；fallback：没验证成，改跑完整的合并检查。 */
export type VerifyOutcome = 'passed' | 'failed' | 'fallback'

export interface VerifyPick {
  file: string
  reason: string
  /** app 补上的，不是验证 agent 选的 */
  auto?: true
}

export interface VerifySkip {
  /** 参考结果里没采用的文件（或 glob） */
  files: string[]
  reason: string
}

export interface VerifyRun {
  group: string
  files: number
  ms: number
  ok: boolean
}

export interface VerifyUsage {
  model: string
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
}

/** 一次验证。考核（第三步）按它算，所以选了什么、用时、结果都记下来。 */
export interface VerifyRecord {
  n: number
  taskId: string
  /** 子任务：它的父任务 */
  parentId?: string
  /** 合入的分支当时的提交 */
  base: string
  /** 任务分支的提交 */
  head: string
  /** 改动的文件数 */
  changed: number
  startedAt: string
  at: string
  outcome: VerifyOutcome
  /** fallback 的原因 */
  note?: string
  /** 选测试用的时间 */
  selectMs?: number
  tests: VerifyPick[]
  skipped: VerifySkip[]
  /** 现有规则选出的 */
  reference: string[]
  runs: VerifyRun[]
  stable: string[]
  /** stable 里另有任务正在修的，不是这个任务引起 */
  known?: string[]
  flaky: string[]
  usage: VerifyUsage[]
  /** 用的哪一版 memory（内容哈希） */
  memory: string
}

export interface VerifyCurrent {
  taskId: string
  parentId?: string
  step: string
  command?: string
  /** 开始时间（毫秒） */
  startedAt: number
  /** 已经选好的测试 */
  tests?: VerifyPick[]
}

export interface VerifyView {
  current?: VerifyCurrent
  queue: string[]
  waiting?: string
}

/** 任务详情里显示的。 */
export interface TaskVerifyView {
  current?: VerifyCurrent
  queued?: true
  last?: VerifyRecord
}

/** 用时，如「3 分钟」「40 秒」。 */
export function verifyDuration(r: Pick<VerifyRecord, 'startedAt' | 'at'>): string {
  const sec = Math.max(0, Math.round((Date.parse(r.at) - Date.parse(r.startedAt)) / 1000))
  return sec < 60 ? `${sec} 秒` : `${Math.round(sec / 60)} 分钟`
}

export function verifyResultText(r: VerifyRecord): string {
  const flaky = r.flaky.length > 0 ? `，偶发失败 ${r.flaky.length} 个` : ''
  if (r.outcome === 'fallback') return `没验证成，改跑完整的合并检查：${r.note ?? ''}`
  return r.outcome === 'passed' ? `通过：选了 ${r.tests.length} 个测试文件${flaky}` : `没通过：${r.stable.length} 个测试失败${flaky}`
}
