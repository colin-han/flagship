import type { Phase, SessionStatus, Task, TaskSchedule } from './types'
import { dependencyState } from './dependencies'
import { isHeldByPhase } from './phases'
import { formatWindow, inWindow } from './schedule'

// 任务分配规则（D-32，docs/requirements/dispatch.md）：纯函数，主进程派单引擎与界面共用。

export type Complexity = 'low' | 'medium' | 'high'
export type Clarity = 'clear' | 'judgment'
export type WorkerTier = 'economy' | 'standard' | 'strong'

export const COMPLEXITIES: readonly Complexity[] = ['low', 'medium', 'high']
export const CLARITIES: readonly Clarity[] = ['clear', 'judgment']
export const TIERS: readonly WorkerTier[] = ['economy', 'standard', 'strong']
export const TIER_LABEL: Record<WorkerTier, string> = { economy: '经济', standard: '标准', strong: '强' }
export const COMPLEXITY_LABEL: Record<Complexity, string> = { low: '低', medium: '中', high: '高' }
export const CLARITY_LABEL: Record<Clarity, string> = { clear: '明确', judgment: '需判断' }

export const DEFAULT_COMPLEXITY: Complexity = 'medium'
export const DEFAULT_CLARITY: Clarity = 'clear'

/** 原负责人亲和：任务被释放后，最多等原负责人这么久，之后改派其他够格的 worker。 */
export const AFFINITY_WAIT_MS = 15 * 60_000

export const tierRank = (t: WorkerTier): number => TIERS.indexOf(t)

/** 档位推断：模型名里带 haiku / glm-4.7 → 经济；opus / fable / mythos → 强；sonnet / glm-5.3 及识别不了的 → 标准。 */
export function inferTier(model: string): WorkerTier {
  const m = model.toLowerCase()
  if (m.includes('haiku') || m.includes('glm-4.7')) return 'economy'
  if (m.includes('opus') || m.includes('fable') || m.includes('mythos')) return 'strong'
  return 'standard'
}

/** 模型是否能识别（识别不出时界面提示用户确认档位）。 */
export function isKnownModel(model: string): boolean {
  const m = model.toLowerCase()
  return ['haiku', 'sonnet', 'opus', 'fable', 'mythos', 'glm-4.7', 'glm-5.3'].some((k) => m.includes(k))
}

const ALIAS_ENV: Record<string, string> = {
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL'
}

/** worker 的档位：手动设置优先；否则按模型推断（模型别名经 profile 的 ANTHROPIC_DEFAULT_*_MODEL 映射，如 GLM 下 sonnet → glm-4.7 = 经济）。 */
export function workerTier(cfg: { model: string; tier?: WorkerTier }, profileSet?: Readonly<Record<string, string>>): WorkerTier {
  if (cfg.tier && TIERS.includes(cfg.tier)) return cfg.tier
  const alias = cfg.model.toLowerCase().replace(/\[[^\]]*\]$/, '')
  const mapped = profileSet?.[ALIAS_ENV[alias] ?? '']
  return inferTier(mapped || cfg.model)
}

/** 最低档位矩阵：复杂度 × 确定性。 */
export function minTier(t: Pick<Task, 'complexity' | 'clarity'>): WorkerTier {
  const complexity = t.complexity ?? DEFAULT_COMPLEXITY
  const clarity = t.clarity ?? DEFAULT_CLARITY
  if (complexity === 'high') return 'strong'
  if (complexity === 'medium') return clarity === 'clear' ? 'standard' : 'strong'
  return clarity === 'clear' ? 'economy' : 'standard'
}

/** 快速通道：P0，或 expedite 且复杂度为 low。 */
export const isFastLane = (t: Pick<Task, 'priority' | 'expedite' | 'complexity'>): boolean => t.priority === 'P0' || (t.expedite === true && (t.complexity ?? DEFAULT_COMPLEXITY) === 'low')

/** 任务的复杂度 / 确定性一句话（"低 · 明确"，缺省按 中 · 明确）。 */
export const requirementText = (t: Pick<Task, 'complexity' | 'clarity'>): string => `${COMPLEXITY_LABEL[t.complexity ?? DEFAULT_COMPLEXITY]} · ${CLARITY_LABEL[t.clarity ?? DEFAULT_CLARITY]}`

const PRIORITY_ORDER: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }
const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0

/** 排序：P0 → 快速通道 → P1 → P2；同级先建的先派（任务号小的在前），不做提级。 */
export function dispatchRank(t: Pick<Task, 'priority' | 'expedite' | 'complexity'>): number {
  if (t.priority === 'P0') return 0
  if (isFastLane(t)) return 1
  return PRIORITY_ORDER[t.priority] + 1
}
export const compareForDispatch = (a: Task, b: Task): number => dispatchRank(a) - dispatchRank(b) || num(a.id) - num(b.id)

/** 占用 worker 的任务状态（review 中的不算占用）。 */
export const OCCUPYING: ReadonlySet<Task['status']> = new Set(['in_progress', 'rejected'])

export interface DispatchWorkerState {
  name: string
  tier: WorkerTier
  status: SessionStatus
  /** 版本落后、正等待在任务边界重启：暂不接新任务（TK-107） */
  stale?: boolean
  /** 刚被收回过任务 / 唤醒失败：暂不可用 */
  unavailable?: boolean
  /** 被临时禁用（TK-215）：不参与派单，也不计入预留名额的 N */
  disabled?: boolean
  /** 所属账号处于 token 限额（TK-224）：不参与派单；值是等待原因文案「限额中，HH:MM 重置」 */
  limited?: string
  /** 变为空闲的时间（ms）：越早越优先；缺省按 0 */
  idleSince?: number
}

export interface DispatchInput {
  now: number
  tasks: readonly Task[]
  phases?: readonly Pick<Phase, 'id' | 'status'>[]
  workers: readonly DispatchWorkerState[]
  /** 同时执行任务数上限；缺省 = worker 数 */
  maxConcurrent?: number
}

export interface Assignment {
  taskId: string
  worker: string
  tier: WorkerTier
  /** 时间线文本：「TK-n → worker-2（标准档，刚好够格）」 */
  text: string
}

export interface DispatchPlan {
  assignments: Assignment[]
  /** 仍在 todo 的任务 → 等待原因（本轮没派出去的，以及根本不可派的） */
  waits: Record<string, string>
}

const fmtMs = (iso: string): string => iso.replace('T', ' ').slice(0, 16)

/** 任务本身不可派的原因（依赖 / 暂停 / 执行时段 / 阶段）；可派返回 undefined。 */
export function notReadyReason(t: Task, all: readonly Task[], now: number, phases?: readonly Pick<Phase, 'id' | 'status'>[]): string | undefined {
  const dep = dependencyState(t, all)
  if (dep.cancelled.length > 0) return `依赖 ${dep.cancelled.join('、')} 已取消`
  if (!dep.satisfied) return `等依赖 ${dep.unmet.join('、')}`
  if (t.notBefore !== undefined && Date.parse(t.notBefore) > now) return `暂停到 ${fmtMs(t.notBefore)}`
  if (!inWindow(t.schedule as TaskSchedule | undefined, now)) return `执行时段 ${t.schedule ? formatWindow(t.schedule) : ''} 外`
  if (isHeldByPhase(t, phases)) return `阶段 ${t.phase} 未开始`
  return undefined
}

/** 一轮派单计划（纯函数）：按 dispatch.md 第 4 节的排序、档位、亲和、预留名额与并发上限匹配。 */
export function planDispatch(input: DispatchInput): DispatchPlan {
  const { now, tasks, phases } = input
  // 被禁用的 worker 不参与派单与预留名额的 N（TK-215）；只在算等待原因时用来提示
  const workers = input.workers.filter((w) => !w.disabled)
  const disabledWorkers = input.workers.filter((w) => w.disabled)
  const waits: Record<string, string> = {}
  const assignments: Assignment[] = []
  const todos = tasks.filter((t) => t.status === 'todo')
  const ready: Task[] = []
  for (const t of todos) {
    const why = notReadyReason(t, tasks, now, phases)
    if (why) waits[t.id] = why
    else ready.push(t)
  }
  ready.sort(compareForDispatch)

  const occupying = tasks.filter((t) => OCCUPYING.has(t.status) && t.assignee)
  const busy = new Set(occupying.map((t) => t.assignee as string))
  const tierOf = new Map(workers.map((w) => [w.name, w.tier]))
  const free = workers.filter((w) => (w.status === 'idle' || w.status === 'dormant') && !busy.has(w.name) && !w.stale && !w.unavailable && !w.limited)
  const n = workers.length
  const limit = input.maxConcurrent ?? n
  let active = occupying.length
  let ordinaryActive = occupying.filter((t) => !isFastLane(t)).length

  for (const t of ready) {
    if (workers.length === 0) {
      // 没有未禁用的 worker：有被禁用且够格的就说明是禁用造成的
      waits[t.id] = disabledWorkers.some((w) => tierRank(w.tier) >= tierRank(minTier(t))) ? '够格的 worker 都已禁用' : '没有可用的 worker'
      continue
    }
    if (active >= limit) {
      waits[t.id] = `已达并发上限（${limit}）`
      continue
    }
    const fast = isFastLane(t)
    // 预留名额：N ≥ 2 时普通任务最多 N−1 个同时执行；剩下的名额只接快速通道或 low 任务。
    if (!fast && n >= 2) {
      const cap = (t.complexity ?? 'medium') === 'low' ? n : n - 1
      if (ordinaryActive >= cap) {
        waits[t.id] = '预留名额只接快速通道（P0 / 用户在等的小改动）'
        continue
      }
    }
    const need = minTier(t)
    const eligible = free.filter((w) => tierRank(w.tier) >= tierRank(need))
    const owner = t.lastAssignee
    const ownerTier = owner ? tierOf.get(owner) : undefined
    let pick: DispatchWorkerState | undefined
    let how = ''
    if (owner && ownerTier !== undefined && tierRank(ownerTier) >= tierRank(need)) {
      pick = eligible.find((w) => w.name === owner)
      if (pick) how = '原负责人'
      else if (t.unassignedAt !== undefined && now - Date.parse(t.unassignedAt) < AFFINITY_WAIT_MS) {
        waits[t.id] = `等原负责人 ${owner}（最多 15 分钟，之后改派）`
        continue
      }
    }
    if (!pick) {
      pick = [...eligible].sort((a, b) => tierRank(a.tier) - tierRank(b.tier) || (a.idleSince ?? 0) - (b.idleSince ?? 0) || a.name.localeCompare(b.name))[0]
      if (pick) how = pick.tier === need ? '刚好够格' : '借用更高档位'
    }
    if (!pick) {
      const limitedFit = workers.find((w) => w.limited && tierRank(w.tier) >= tierRank(need))
      if (limitedFit && free.length === 0) {
        waits[t.id] = limitedFit.limited as string
        continue
      }
      waits[t.id] = workers.every((w) => tierRank(w.tier) < tierRank(need)) && disabledWorkers.some((w) => tierRank(w.tier) >= tierRank(need)) ? '够格的 worker 都已禁用' : free.length === 0 ? '没有空闲 worker' : `需要${TIER_LABEL[need]}档位，${TIER_LABEL[need]}档位及以上都在忙或不可用`
      continue
    }
    free.splice(free.indexOf(pick), 1)
    active += 1
    if (!fast) ordinaryActive += 1
    assignments.push({ taskId: t.id, worker: pick.name, tier: pick.tier, text: `${t.id} → ${pick.name}（${TIER_LABEL[pick.tier]}档，${how}）` })
  }
  return { assignments, waits }
}
