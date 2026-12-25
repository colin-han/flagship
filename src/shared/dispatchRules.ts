import type { Phase, SessionStatus, Task, TaskSchedule } from './types'
import type { ModelPrice } from './cost'
import { dependencyState, isHeldByPhase, type TaskLevel, readyToVerify, subtaskProgress, subtasksOf } from '@flagship/board-core'
import { formatWindow, inWindow } from './schedule'

// 任务分配规则（D-32 / D-40，docs/requirements/dispatch.md）：纯函数，主进程派单引擎与界面共用。

/** 任务难度级别（D-40）：1 最难、5 最简单。 */
export type { TaskLevel }
/** worker 档位（D-40）：H 高 / M 中 / L 低。 */
export type WorkerTier = 'H' | 'M' | 'L'

export const LEVELS: readonly TaskLevel[] = [1, 2, 3, 4, 5]
/** 档位的展示顺序（高 → 低）。 */
export const TIERS: readonly WorkerTier[] = ['H', 'M', 'L']
export const TIER_LABEL: Record<WorkerTier, string> = { H: 'H', M: 'M', L: 'L' }
/**
 * 运行模式（TK-365，应用级全局设置）：决定各档位可接的任务级别。
 * - default（默认）：H 1–2、M 2–4、L 4–5（D-40 原规则）；
 * - poor（贫穷 / 省成本）：H 1、M 2–3、L 4–5；
 * - efficiency（效率）：H 1–2、M 2–5、L 4–5。
 */
export type RunMode = 'default' | 'poor' | 'efficiency'
export const RUN_MODES: readonly RunMode[] = ['default', 'poor', 'efficiency']
export const DEFAULT_RUN_MODE: RunMode = 'default'
export const RUN_MODE_LABEL: Record<RunMode, string> = { default: '默认', poor: '贫穷', efficiency: '效率' }
export const RUN_MODE_HINT: Record<RunMode, string> = {
  default: '原规则：H 做 1–2 级、M 做 2–4 级、L 做 4–5 级',
  poor: '省成本：H 只做 1 级、M 做 2–3 级、L 做 4–5 级（贵模型只接最难的活）',
  efficiency: '效率：H 做 1–2 级、M 做 2–5 级、L 做 4–5 级（M 多接 5 级，干活的人更多）'
}
export const isRunMode = (v: unknown): v is RunMode => v === 'default' || v === 'poor' || v === 'efficiency'
/** 各模式下各档位可做的级别（硬边界，不向上 / 向下借用）。 */
export const MODE_TIER_LEVELS: Record<RunMode, Record<WorkerTier, readonly TaskLevel[]>> = {
  default: { H: [1, 2], M: [2, 3, 4], L: [4, 5] },
  poor: { H: [1], M: [2, 3], L: [4, 5] },
  efficiency: { H: [1, 2], M: [2, 3, 4, 5], L: [4, 5] }
}
/** 档位在指定模式下可做的级别。 */
export const tierLevels = (tier: WorkerTier, mode: RunMode = DEFAULT_RUN_MODE): readonly TaskLevel[] => MODE_TIER_LEVELS[mode][tier]
/** 档位可做级别的简写，如默认模式 H → `1–2`、贫穷模式 H → `1`。 */
export const tierLevelsText = (tier: WorkerTier, mode: RunMode = DEFAULT_RUN_MODE): string => {
  const ls = tierLevels(tier, mode)
  return ls.length === 1 ? String(ls[0]) : `${ls[0]}–${ls[ls.length - 1]}`
}
/** 三个档位的可做级别对照（「H 1–2 级、M 2–4 级、L 4–5 级」）。 */
export const modeRangesText = (mode: RunMode = DEFAULT_RUN_MODE): string => TIERS.map((t) => `${t} ${tierLevelsText(t, mode)} 级`).join('、')

export const LEVEL_HINT: Record<TaskLevel, string> = {
  1: '跨模块、需要设计、有不确定性',
  2: '中等改动且需要判断',
  3: '中等改动、做法明确',
  4: '小改动但需要判断',
  5: '小改动、做法明确'
}
/** 没填过级别的存量任务按 3 级处理。 */
export const DEFAULT_LEVEL: TaskLevel = 3

/** 原负责人亲和：任务被释放后，最多等原负责人这么久，之后改派其他够格的 worker。 */
export const AFFINITY_WAIT_MS = 15 * 60_000

export const isTaskLevel = (v: unknown): v is TaskLevel => typeof v === 'number' && (LEVELS as readonly number[]).includes(v)
export const isWorkerTier = (v: unknown): v is WorkerTier => v === 'H' || v === 'M' || v === 'L'
/** 档位能否做该级别。 */
export const canDo = (tier: WorkerTier, level: TaskLevel, mode: RunMode = DEFAULT_RUN_MODE): boolean => tierLevels(tier, mode).includes(level)
/** 能做该级别的档位（高 → 低）。 */
export const tiersFor = (level: TaskLevel, mode: RunMode = DEFAULT_RUN_MODE): WorkerTier[] => TIERS.filter((t) => canDo(t, level, mode))
/** 任务的级别（缺省 3）。 */
export const levelOf = (t: Pick<Task, 'level'>): TaskLevel => (isTaskLevel(t.level) ? t.level : DEFAULT_LEVEL)
/** 任务级别一句话（「3 级」）。 */
export const levelText = (t: Pick<Task, 'level'>): string => `${levelOf(t)} 级`

/** 存量任务换算（D-40）：high→1，medium+judgment→2，medium+clear→3，low+judgment→4，low+clear→5；都没填 → 3。 */
export function legacyLevel(complexity: unknown, clarity: unknown): TaskLevel {
  if (complexity === 'high') return 1
  const judgment = clarity === 'judgment'
  if (complexity === 'low') return judgment ? 4 : 5
  if (complexity === 'medium') return judgment ? 2 : 3
  // 只填了确定性：复杂度按旧缺省 medium
  if (clarity === 'judgment') return 2
  return DEFAULT_LEVEL
}

/** 旧档位名迁移（D-40）：economy→L、standard→M、strong→H；已是 H/M/L 原样返回；认不出返回 undefined。 */
export function normalizeTier(v: unknown): WorkerTier | undefined {
  if (isWorkerTier(v)) return v
  if (v === 'economy') return 'L'
  if (v === 'standard') return 'M'
  if (v === 'strong') return 'H'
  return undefined
}

/** 档位推断：模型名里带 haiku / glm-4.7 → L；opus / fable / mythos → H；sonnet / glm-5.3 及识别不了的 → M。 */
export function inferTier(model: string): WorkerTier {
  const m = model.toLowerCase()
  if (m.includes('haiku') || m.includes('glm-4.7')) return 'L'
  if (m.includes('opus') || m.includes('fable') || m.includes('mythos')) return 'H'
  return 'M'
}

/** 模型是否能识别（识别不出时界面提示用户确认档位）。 */
export function isKnownModel(model: string): boolean {
  const m = model.toLowerCase()
  return ['haiku', 'sonnet', 'opus', 'fable', 'mythos', 'glm-4.7', 'glm-5.3'].some((k) => m.includes(k))
}

import { SLOT_TIER, isModelSlot } from './modelProfiles'

const ALIAS_ENV: Record<string, string> = {
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL'
}

/** worker 实际使用的模型 id：模型别名（sonnet / opus…）经 profile 的 ANTHROPIC_DEFAULT_*_MODEL 映射（如 GLM 下 sonnet → glm-4.7），没有映射就是配置里的模型。 */
export function workerModel(cfg: { model: string }, profileSet?: Readonly<Record<string, string>>): string {
  const alias = cfg.model.toLowerCase().replace(/\[[^\]]*\]$/, '')
  return profileSet?.[ALIAS_ENV[alias] ?? ''] || cfg.model
}

/** 汇率（人民币 / 美元）：仅用于比较不同币种的模型单价（GLM 按人民币计价），不是结算汇率。 */
export const CNY_PER_USD = 7.2

/**
 * 模型单价（美元 / 百万 token）：输入单价 + 输出单价（两者直接相加，不看缓存价与分档价；人民币按 CNY_PER_USD 折算）。
 * 只用来比较「哪个 worker 更便宜」，不是成本核算。没有价格返回 undefined。
 */
export function unitPriceUsd(price: Pick<ModelPrice, 'input' | 'output' | 'currency'> | undefined): number | undefined {
  if (!price) return undefined
  return (price.input + price.output) / (price.currency === 'CNY' ? CNY_PER_USD : 1)
}

/** worker 的档位：绑定 worker-* 槽位时由槽位直接决定（TK-278，不经模型推断）；否则手动设置优先（兼容旧档位名）；再否则按模型推断（模型别名经 profile 的 ANTHROPIC_DEFAULT_*_MODEL 映射，如 GLM 下 sonnet → glm-4.7 = L）。 */
export function workerTier(cfg: { model: string; tier?: string; profileSlot?: string }, profileSet?: Readonly<Record<string, string>>): WorkerTier {
  const slotTier = isModelSlot(cfg.profileSlot) ? SLOT_TIER[cfg.profileSlot] : undefined
  if (slotTier) return slotTier
  const manual = normalizeTier(cfg.tier)
  if (manual) return manual
  const alias = cfg.model.toLowerCase().replace(/\[[^\]]*\]$/, '')
  const mapped = profileSet?.[ALIAS_ENV[alias] ?? '']
  return inferTier(mapped || cfg.model)
}

const PRIORITY_ORDER: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }
const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
const byPriorityThenAge = (a: Task, b: Task): number => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || num(a.id) - num(b.id)

/**
 * 各档位挑任务的偏好顺序（D-40 第 4.3 节）：
 * - H：级别升序（1 → 2）→ 优先级 → 创建时间；
 * - L：级别降序（5 → 4）→ 优先级 → 创建时间；
 * - M：只看优先级 → 创建时间（不看级别，D-40 用户更正）。
 * 「创建时间」以任务号代替（任务号按创建顺序递增）。
 */
export function compareForTier(tier: WorkerTier): (a: Task, b: Task) => number {
  if (tier === 'H') return (a, b) => levelOf(a) - levelOf(b) || byPriorityThenAge(a, b)
  if (tier === 'L') return (a, b) => levelOf(b) - levelOf(a) || byPriorityThenAge(a, b)
  return byPriorityThenAge
}
/** 不分档位的展示顺序（等待列表等）：优先级 → 创建时间。 */
export const compareForDispatch = byPriorityThenAge

/** 同一轮多个空闲 worker 的挑选顺序：先便宜的（L → M → H，TK-263），同档按模型单价从低到高，再按空闲最久。 */
const PICK_ROUND: Record<WorkerTier, number> = { L: 0, M: 1, H: 2 }
/** a 比 b 严格便宜：档位更低，或同档且单价更低（空闲时长 / 名称只决定先后，不算便宜）。 */
const cheaperThan = (a: DispatchWorkerState, b: DispatchWorkerState): boolean => PICK_ROUND[a.tier] < PICK_ROUND[b.tier] || (a.tier === b.tier && (a.unitPrice ?? Infinity) < (b.unitPrice ?? Infinity))
/** 挑选顺序比较：档位 → 单价（没有价格排同档最后）→ 空闲最久 → 名称。 */
const comparePick = (a: DispatchWorkerState, b: DispatchWorkerState): number =>
  PICK_ROUND[a.tier] - PICK_ROUND[b.tier] ||
  (a.unitPrice ?? Infinity) - (b.unitPrice ?? Infinity) || // Infinity - Infinity = NaN → 视为相同
  (a.idleSince ?? 0) - (b.idleSince ?? 0) ||
  a.name.localeCompare(b.name)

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
  /** 被临时禁用（TK-215）：不参与派单 */
  disabled?: boolean
  /** 所属账号处于 token 限额（TK-224）：不参与派单；值是等待原因文案「限额中，HH:MM 重置」 */
  limited?: string
  /** 模型单价（美元 / 百万 token，见 unitPriceUsd）：同档内越低越先挑；缺省 = 识别不出价格，排同档最后（TK-263） */
  unitPrice?: number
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
  /** 运行模式（TK-365）：决定各档位能做的级别；缺省 = 默认模式 */
  mode?: RunMode
  /** 资源锁（TK-492）：任务此刻取不到声明的锁的原因（不可派）；缺省 = 不检查 */
  resourceGate?: (t: Task) => string | undefined
  /** 不为原负责人留 15 分钟的任务（等互斥资源恢复的，TK-544）：原负责人空闲仍优先，忙则直接派给别人 */
  skipAffinityWait?: (t: Task) => boolean
}

export interface Assignment {
  taskId: string
  worker: string
  tier: WorkerTier
  /** 时间线文本：「TK-n（3 级）→ worker-2（M 档）」 */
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
  if (t.main && !readyToVerify(t.id, all)) {
    const { finished, total } = subtaskProgress(t.id, all)
    return total === 0 ? '还没有子任务' : `等子任务完成（${finished}/${total}）`
  }
  const parent = t.parentId === undefined ? undefined : all.find((x) => x.id === t.parentId)
  if (parent && !dependencyState(parent, all).satisfied) return `主任务 ${parent.id} 在等依赖 ${dependencyState(parent, all).unmet.join('、')}`
  const dep = dependencyState(t, all)
  if (dep.cancelled.length > 0) return `依赖 ${dep.cancelled.join('、')} 已取消`
  if (!dep.satisfied) return `等依赖 ${dep.unmet.join('、')}`
  if (t.notBefore !== undefined && Date.parse(t.notBefore) > now) return `暂停到 ${fmtMs(t.notBefore)}`
  if (!inWindow(t.schedule as TaskSchedule | undefined, now)) return `执行时段 ${t.schedule ? formatWindow(t.schedule) : ''} 外`
  if (isHeldByPhase(t, phases)) return `阶段 ${t.phase} 未开始`
  return undefined
}

/** 「需要 H 档（1 级）」/「需要 H 或 M 档（2 级）」 */
const needText = (level: TaskLevel, mode: RunMode): string => `需要 ${tiersFor(level, mode).join(' 或 ')} 档（${level} 级）`

/** 派不出去的任务的等待原因（没有能做该级别的空闲 worker 时）。 */
function capacityReason(level: TaskLevel, mode: RunMode, workers: readonly DispatchWorkerState[], disabled: readonly DispatchWorkerState[]): string {
  const fit = workers.filter((w) => canDo(w.tier, level, mode))
  if (fit.length === 0) {
    if (disabled.some((w) => canDo(w.tier, level, mode))) return '够格的 worker 都已禁用'
    return `${needText(level, mode)}，没有 ${tiersFor(level, mode).join(' / ')} 档 worker`
  }
  const limited = fit.find((w) => w.limited)
  if (limited && fit.every((w) => w.limited)) return limited.limited as string
  return `${needText(level, mode)}，${tiersFor(level, mode).join(' / ')} 都在忙`
}

/**
 * 一轮派单计划（纯函数，D-40）：
 * 1. 亲和：原负责人能做该级别且空闲 → 先派给他；原负责人不空闲且释放不满 15 分钟 → 留给他（等待）；
 * 2. 其余空闲 worker 从便宜到贵依次挑（L → M → H，同档按模型单价从低到高，单价相同空闲最久的先；TK-263），各自在能做的级别里按档位偏好挑一个任务；
 *    主任务的验收优先派给没做过它的子任务的 worker；没有别人能接时照常派，不死等；
 * 3. 并发上限内派发；派不出去的写等待原因。
 */
export function planDispatch(input: DispatchInput): DispatchPlan {
  const { now, tasks, phases } = input
  const mode = input.mode ?? DEFAULT_RUN_MODE
  // 被禁用的 worker 不参与派单（TK-215）；只在算等待原因时用来提示
  const workers = input.workers.filter((w) => !w.disabled)
  const disabledWorkers = input.workers.filter((w) => w.disabled)
  const waits: Record<string, string> = {}
  const assignments: Assignment[] = []
  const ready: Task[] = []
  for (const t of tasks) {
    if (t.status !== 'todo') continue
    const why = notReadyReason(t, tasks, now, phases) ?? input.resourceGate?.(t)
    if (why) waits[t.id] = why
    else ready.push(t)
  }
  ready.sort(compareForDispatch)

  const occupying = tasks.filter((t) => OCCUPYING.has(t.status) && t.assignee)
  const busy = new Set(occupying.map((t) => t.assignee as string))
  const tierOf = new Map(workers.map((w) => [w.name, w.tier]))
  const free = workers
    .filter((w) => (w.status === 'idle' || w.status === 'dormant') && !busy.has(w.name) && !w.stale && !w.unavailable && !w.limited)
    .sort(comparePick)
  const limit = input.maxConcurrent ?? workers.length
  let active = occupying.length
  const remaining = new Set(ready)

  const assign = (t: Task, w: DispatchWorkerState, how?: string): void => {
    remaining.delete(t)
    free.splice(free.indexOf(w), 1)
    active += 1
    assignments.push({ taskId: t.id, worker: w.name, tier: w.tier, text: `${t.id}（${levelOf(t)} 级）→ ${w.name}（${w.tier} 档${how ? `，${how}` : ''}）` })
  }

  /** 验收主任务时，做过它的子任务的 worker 先让给别人 */
  const doers = (t: Task): ReadonlySet<string | undefined> => new Set(t.main ? subtasksOf(t.id, tasks).filter((x) => x.status !== 'cancelled').map((x) => x.assignee ?? x.lastAssignee) : [])
  const shouldYield = (t: Task, name: string): boolean => {
    const did = doers(t)
    return did.has(name) && free.some((x) => !did.has(x.name) && canDo(x.tier, levelOf(t), mode))
  }

  // 1. 亲和
  for (const t of ready) {
    const owner = t.lastAssignee
    const ownerTier = owner ? tierOf.get(owner) : undefined
    if (!owner || ownerTier === undefined || !canDo(ownerTier, levelOf(t), mode) || shouldYield(t, owner)) continue
    const w = free.find((x) => x.name === owner)
    if (w) {
      if (active < limit) assign(t, w, '原负责人')
    } else if (!input.skipAffinityWait?.(t) && t.unassignedAt !== undefined && now - Date.parse(t.unassignedAt) < AFFINITY_WAIT_MS) {
      remaining.delete(t)
      waits[t.id] = `等原负责人 ${owner}（最多 15 分钟，之后改派）`
    }
  }

  // 2. 从便宜到贵依次挑（L → M → H，同档按单价），各自按偏好挑；派发记录注明「比 H 便宜」
  // 第二轮不再避让：该避让的人都接了别的任务，验收就照常派
  for (const w of [...free, ...free]) {
    if (active >= limit) break
    if (!free.includes(w)) continue
    const pick = [...remaining].filter((t) => canDo(w.tier, levelOf(t), mode) && !shouldYield(t, w.name)).sort(compareForTier(w.tier))[0]
    if (!pick) continue
    // 当时还空闲、也能做这个任务、但排在后面（更贵）的 worker：说明优先了便宜的
    const costlier = free.filter((x) => x !== w && canDo(x.tier, levelOf(pick), mode) && cheaperThan(w, x))
    const tiers = TIERS.filter((t) => t !== w.tier && costlier.some((x) => x.tier === t))
    assign(pick, w, tiers.length > 0 ? `比 ${tiers.join(' / ')} 便宜` : costlier.length > 0 ? '同档单价更低' : undefined)
  }

  // 3. 等待原因
  for (const t of remaining) {
    if (workers.length === 0) {
      waits[t.id] = disabledWorkers.some((w) => canDo(w.tier, levelOf(t), mode)) ? '够格的 worker 都已禁用' : '没有可用的 worker'
    } else if (active >= limit && free.some((w) => canDo(w.tier, levelOf(t), mode))) {
      waits[t.id] = `已达并发上限（${limit}）`
    } else {
      waits[t.id] = capacityReason(levelOf(t), mode, workers, disabledWorkers)
    }
  }
  return { assignments, waits }
}
