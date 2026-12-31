import { canDo, DEFAULT_RUN_MODE, LEVELS, TIERS, type RunMode, type TaskLevel, type WorkerTier } from './dispatchRules'
import { defaultSlotOfRole } from './workerIdentity'
import type { ModelSlot } from './modelProfiles'
import type { SessionConfig } from './types'

/**
 * 新建项目时各档 worker 的数量（TK-619）：手动表单与建项目助手共用。
 * 临时功能：改成按需起 worker 之后换成「最多几个 worker」（docs/requirements/lead-slot.md §7）。数量只用来生成会话，不写进项目配置。
 */

export type WorkerCounts = Record<WorkerTier, number>

/** 输入框里的原文 */
export type WorkerCountsInput = Record<WorkerTier, string>

export const MAX_WORKERS_PER_TIER = 5
export const DEFAULT_WORKER_COUNTS: Readonly<WorkerCounts> = { H: 1, M: 2, L: 2 }

const TIER_WORKER: Record<WorkerTier, { model: string; slot: ModelSlot }> = {
  H: { model: 'opus', slot: 'worker-high' },
  M: { model: 'sonnet', slot: 'worker-middle' },
  L: { model: 'haiku', slot: 'worker-low' }
}

export const isWorkerCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_WORKERS_PER_TIER

export const workerCountsInputOf = (c: Readonly<WorkerCounts>): WorkerCountsInput => ({ H: String(c.H), M: String(c.M), L: String(c.L) })

/** 原文 → 数量；任一档不是 0–5 的整数返回错误原因。 */
export function parseWorkerCounts(input: WorkerCountsInput): { ok: true; value: WorkerCounts } | { ok: false; error: string } {
  const value: WorkerCounts = { ...DEFAULT_WORKER_COUNTS }
  for (const t of TIERS) {
    const text = input[t].trim()
    const n = /^\d+$/.test(text) ? Number(text) : NaN
    if (!isWorkerCount(n)) return { ok: false, error: `${t} 档 worker 数量必须是 0–${MAX_WORKERS_PER_TIER} 的整数` }
    value[t] = n
  }
  return { ok: true, value }
}

/** 不拦截创建的提示：一个 worker 都没有，或缺档导致有些级别的任务没人能做。 */
export function workerCountsWarning(counts: Readonly<WorkerCounts>, mode: RunMode = DEFAULT_RUN_MODE): string | undefined {
  if (TIERS.every((t) => counts[t] === 0)) return '没有 worker，任务不会被执行，建好后可以再添加'
  const nobody: TaskLevel[] = LEVELS.filter((level) => !TIERS.some((t) => counts[t] > 0 && canDo(t, level, mode)))
  return nobody.length > 0 ? `按当前运行模式，${nobody.join('、')} 级任务没有 worker 能做` : undefined
}

/** 按数量生成 worker 会话：H、M、L 依次连续编号 worker-1…；useSlots = 项目引用了模型 Profile。 */
export function workerSessions(counts: Readonly<WorkerCounts>, useSlots: boolean): SessionConfig[] {
  const tiers = TIERS.flatMap((t) => Array<WorkerTier>(counts[t]).fill(t))
  return tiers.map((t, i) => ({
    role: `worker-${i + 1}`,
    model: TIER_WORKER[t].model,
    cwd: 'worktree',
    modelProvider: 'claude-official',
    ...(useSlots ? { profileSlot: TIER_WORKER[t].slot } : {})
  }))
}

/**
 * 新项目的会话列表：默认会话里的 worker 换成按数量生成的（位置不变），其余会话按角色绑定槽位。
 * 不传 counts 时保留默认会话里的 worker。
 */
export function newProjectSessions(defaults: readonly SessionConfig[], useSlots: boolean, counts?: Readonly<WorkerCounts>): SessionConfig[] {
  const bind = (s: SessionConfig): SessionConfig => {
    const slot = useSlots ? defaultSlotOfRole(s.role) : undefined
    return slot ? { ...s, profileSlot: slot } : { ...s }
  }
  if (!counts) return defaults.map(bind)
  const isDefaultWorker = (s: SessionConfig): boolean => /^worker-\d+$/.test(s.role)
  const first = defaults.findIndex(isDefaultWorker)
  const reviewer = defaults.findIndex((s) => s.role === 'reviewer')
  const at = first >= 0 ? first : reviewer >= 0 ? reviewer : defaults.length
  const rest = (list: readonly SessionConfig[]): SessionConfig[] => list.filter((s) => !isDefaultWorker(s)).map(bind)
  return [...rest(defaults.slice(0, at)), ...workerSessions(counts, useSlots), ...rest(defaults.slice(at))]
}
