/**
 * Worker 编号与显示名（D-56，TK-290，docs/requirements/worker-identity.md）。
 *
 * - 只有 architect（固定 `W-0`）和各 worker 有编号；triage / reviewer / task-manager / Monitor 仍用角色名。
 * - 编号项目内自增（`ProjectConfig.nextWorkerId`），删除后不复用；`W-n` 只用于会话之间与工具参数；**对用户**（消息、讨论、通知、时间线）一律用显示名，不写编号 / 会话名（TK-446，见 humanizeNames）。
 * - 内部角色名 / 会话名 / worktree 目录不变（旧 worker 保留 `worker-1` 等，新 worker 用 `w-<编号>`）。
 *
 * 纯函数，主进程、渲染进程共用。
 */
import { isMonitor, isWorker } from './roles'
import type { ModelSlot } from './modelProfiles'
import type { ProjectConfig, SessionConfig } from './types'

/** architect 的固定编号与显示名。 */
export const ARCHITECT_ID = 0
export const ARCHITECT_DISPLAY_NAME = 'Architect'

/** 迁移时未引用 Profile 的项目改为引用它（D-56 第 3 条）。 */
export const MIGRATION_DEFAULT_PROFILE = 'Claude Official'

const REF_RE = /^W-(0|[1-9]\d*)$/

/** 编号 → 对外引用 `W-n`。 */
export const workerRef = (id: number): string => `W-${id}`

/** `W-n` → 编号；不是合法引用返回 undefined（大小写敏感：`w-3` 是新 worker 的内部角色名，不是引用）。 */
export function parseWorkerRef(ref: string): number | undefined {
  const m = REF_RE.exec(ref.trim())
  return m ? Number(m[1]) : undefined
}

/** 是否带编号的会话（architect 与 worker；Monitor 不算）。 */
export const isNumbered = (s: Pick<SessionConfig, 'role' | 'kind'>): boolean => !isMonitor(s) && (s.role === 'architect' || isWorker(s))

/** 新 worker 的内部角色名（同时是会话名后缀与 worktree 目录名）。 */
export const internalRoleOf = (id: number): string => `w-${id}`

/** 对外标签：带编号的会话 `W-n（显示名）`，其余用角色名。 */
export function sessionLabel(s: Pick<SessionConfig, 'role' | 'workerId' | 'displayName'>): string {
  if (s.workerId === undefined) return s.role
  return s.displayName ? `${workerRef(s.workerId)}（${s.displayName}）` : workerRef(s.workerId)
}

// ---------- 自动命名（D-56 第 4 条） ----------

/** 槽位 → 前缀：取最后一段的首字母大写（worker-high → H，plan → P，triage → T）。 */
export function slotPrefix(slot: string): string {
  const last = slot.split('-').filter((x) => x !== '').at(-1) ?? slot
  return last.charAt(0).toUpperCase()
}

/** 模型名 → 前缀：转大写，非字母数字换成 `_`，合并重复 `_` 并去掉首尾 `_`（`glm-5.7-flash[1m]` → `GLM_5_7_FLASH_1M`）。 */
export function modelPrefix(model: string): string {
  const p = model
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
  return p === '' ? 'WORKER' : p
}

/** 自动显示名：`W-{前缀}-{该前缀在项目内的序号}`，序号取已有同前缀名字的最大值 + 1（不回填空缺，保证唯一）。 */
export function autoDisplayName(input: { profileSlot?: string; model: string }, existing: readonly string[]): string {
  const prefix = input.profileSlot ? slotPrefix(input.profileSlot) : modelPrefix(input.model)
  const re = new RegExp(`^W-${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`, 'i')
  let max = 0
  for (const n of existing) {
    const m = re.exec(n)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `W-${prefix}-${max + 1}`
}

// ---------- 显示名校验 ----------

export const DISPLAY_NAME_MAX = 40

/** 对外引用的形式（W-n / M-n / S-n）：显示名不能写成这种形式，免得和编号混淆。 */
const ANY_REF_RE = /^[WMS]-(0|[1-9]\d*)$/

/**
 * 校验显示名（worker / Monitor / scheduler 统一，D-56 补充）；合法返回 undefined。
 * 允许中文与任意特殊字符，只要求去掉首尾空白后非空、不超过 DISPLAY_NAME_MAX，不含换行 / 制表符等控制字符（会破坏单行输出），
 * 且不写成 W-n / M-n / S-n 的形式。改名不检查引用。
 * `others` 为同项目内其他 worker / Monitor / scheduler 的显示名：三类合起来不能重名（大小写不敏感）。
 */
export function validateDisplayName(name: string, others: readonly string[] = []): string | undefined {
  const n = name.trim()
  if (n === '') return '显示名不能为空'
  if (n.length > DISPLAY_NAME_MAX) return `显示名不能超过 ${DISPLAY_NAME_MAX} 个字符`
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(n)) return '显示名不能包含换行、制表符等控制字符'
  if (ANY_REF_RE.test(n)) return `显示名不能写成编号引用的形式（${n}）`
  const lower = n.toLowerCase()
  if (others.some((o) => o.trim().toLowerCase() === lower)) return `显示名 ${n} 已被项目内其他 worker / Monitor / 计划任务使用`
  return undefined
}

/** 按显示名（大小写不敏感）找匹配项：唯一返回它，重名（旧数据）返回 'ambiguous'，没有返回 undefined。 */
export function matchDisplayName<T>(input: string, items: readonly T[], displayOf: (t: T) => string | undefined): T | 'ambiguous' | undefined {
  const lower = input.trim().toLowerCase()
  const hits = items.filter((t) => displayOf(t)?.toLowerCase() === lower)
  return hits.length === 0 ? undefined : hits.length === 1 ? hits[0] : 'ambiguous'
}

/** 重名时的报错文案：列出各自的编号，提示改用编号。 */
export const ambiguousNameMessage = (input: string, refs: readonly string[]): string => `显示名 ${input} 对应多个（${refs.join('、')}），请改用编号`

export interface NameHolder {
  /** 稳定标识（仅用于回传结果） */
  key: string
  name: string
}

/**
 * 迁移：按给定顺序（先出现的优先保留）检查显示名，大小写不敏感地发现重名，给后面的追加 ` (2)`、` (3)`…（超长时截断本名保证总长不超过 40）。
 * 返回需要改名的条目 key → 新名字；没有重名返回空表。
 */
export function dedupeDisplayNames(holders: readonly NameHolder[]): Map<string, string> {
  const used = new Set(holders.map((h) => h.name.trim().toLowerCase()))
  const seen = new Set<string>()
  const out = new Map<string, string>()
  for (const h of holders) {
    const lower = h.name.trim().toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      continue
    }
    let n = 2
    let next: string
    do {
      const suffix = ` (${n++})`
      next = `${h.name.trim().slice(0, DISPLAY_NAME_MAX - suffix.length)}${suffix}`
    } while (used.has(next.toLowerCase()))
    used.add(next.toLowerCase())
    seen.add(next.toLowerCase())
    out.set(h.key, next)
  }
  return out
}

// ---------- 三向解析：W-n / 显示名 / 内部角色名（或会话名） ----------

/**
 * 把工具参数（`W-n`、显示名、内部角色名或完整会话名）解析成会话配置。
 * 依次匹配：角色名 → 会话名 → `W-n` → 显示名（大小写不敏感）。找不到返回 undefined；显示名重名（不要求唯一）时抛错，提示改用编号。
 */
export function resolveSession<T extends Pick<SessionConfig, 'role' | 'workerId' | 'displayName'>>(
  input: string,
  sessions: readonly T[],
  sessionNames: Readonly<Record<string, string>> = {}
): T | undefined {
  const q = input.trim()
  if (q === '') return undefined
  const byRole = sessions.find((s) => s.role === q)
  if (byRole) return byRole
  const byName = sessions.find((s) => sessionNames[s.role] === q)
  if (byName) return byName
  const id = parseWorkerRef(q)
  if (id !== undefined) return sessions.find((s) => s.workerId === id)
  const hit = matchDisplayName(q, sessions, (s) => s.displayName)
  if (hit === 'ambiguous') {
    const lower = q.toLowerCase()
    throw new Error(ambiguousNameMessage(q, sessions.filter((s) => s.displayName?.toLowerCase() === lower).map((s) => workerRef(s.workerId ?? 0))))
  }
  return hit
}

/** 会话名 → 对外标签（任务负责人、事件会话字段的输出层映射）；不是本项目的会话原样返回。 */
export function labelOfSessionName(sessionName: string, sessions: readonly Pick<SessionConfig, 'role' | 'workerId' | 'displayName'>[], sessionNames: Readonly<Record<string, string>>): string {
  const s = sessions.find((x) => sessionNames[x.role] === sessionName)
  return s && s.workerId !== undefined ? sessionLabel(s) : sessionName
}

/** 会话名 → 只含显示名的对外名字（用户可见的告警正文等）：有显示名用显示名，没有用角色名，不带 W-n（TK-538）；不是本项目的会话原样返回。 */
export function displayNameOfSessionName(sessionName: string, sessions: readonly Pick<SessionConfig, 'role' | 'workerId' | 'displayName'>[], sessionNames: Readonly<Record<string, string>>): string {
  const s = sessions.find((x) => sessionNames[x.role] === sessionName)
  if (!s) return sessionName
  return s.displayName || s.role
}

// ---------- 补号（新建项目 / 新增会话 / 迁移后的兜底） ----------

/** 下一个可分配的编号：nextWorkerId 与已有最大编号 + 1 取大（删除后不复用，最小 1） */
export function nextWorkerIdOf(cfg: Pick<ProjectConfig, 'sessions' | 'nextWorkerId'>): number {
  return Math.max(cfg.nextWorkerId ?? 1, 1, ...cfg.sessions.map((s) => (s.workerId ?? 0) + 1))
}

/**
 * 给缺编号的带编号会话补上编号与显示名（不改槽位、模型与 Profile 引用）：
 * architect → 0 / Architect；`worker-N` 在编号未被占用时用 N；其余按 nextWorkerId 依次分配。显示名按自动命名规则。
 */
export function fillMissingIdentities(cfg: Pick<ProjectConfig, 'sessions' | 'nextWorkerId'>): { sessions: SessionConfig[]; nextWorkerId: number; changed: boolean } {
  const used = new Set(cfg.sessions.filter((s) => s.workerId !== undefined).map((s) => s.workerId as number))
  const names = cfg.sessions.flatMap((s) => (s.displayName ? [s.displayName] : []))
  let next = Math.max(cfg.nextWorkerId ?? 1, ...[...used].map((n) => n + 1), 1)
  let changed = cfg.nextWorkerId === undefined
  const sessions = cfg.sessions.map((s) => {
    if (!isNumbered(s) || (s.workerId !== undefined && s.displayName)) return s
    changed = true
    let id = s.workerId
    if (id === undefined) {
      if (s.role === 'architect' && !used.has(ARCHITECT_ID)) id = ARCHITECT_ID
      else {
        const m = /^worker-([1-9]\d*)$/.exec(s.role)
        const n = m ? Number(m[1]) : undefined
        id = n !== undefined && !used.has(n) ? n : next
      }
    }
    used.add(id)
    next = Math.max(next, id + 1)
    const displayName = s.displayName ?? (s.role === 'architect' && id === ARCHITECT_ID ? ARCHITECT_DISPLAY_NAME : autoDisplayName(s, names))
    names.push(displayName)
    return { ...s, workerId: id, displayName }
  })
  return { sessions, nextWorkerId: next, changed }
}

// ---------- 一次性迁移（D-56 第 3 条） ----------

/** 迁移映射：原角色 → 编号、显示名、槽位。 */
const FIXED: Record<string, { id: number; displayName: string; slot: string }> = {
  architect: { id: ARCHITECT_ID, displayName: ARCHITECT_DISPLAY_NAME, slot: 'plan' },
  'worker-1': { id: 1, displayName: 'W-H-1', slot: 'worker-high' },
  'worker-2': { id: 2, displayName: 'W-M-1', slot: 'worker-middle' },
  'worker-3': { id: 3, displayName: 'W-M-2', slot: 'worker-middle' },
  'worker-4': { id: 4, displayName: 'W-L-1', slot: 'worker-low' },
  'worker-5': { id: 5, displayName: 'W-L-2', slot: 'worker-low' }
}

/** 新建项目时各默认会话绑定的 Profile 槽位（TK-298，与迁移映射一致）：architect → plan，triage / task-manager → triage，reviewer → reviewer，worker-1 / 2·3 / 4·5 → worker-high / middle / low（worker-5 即 W-L-2，TK-367）。其他角色返回 undefined（不绑定）。 */
export function defaultSlotOfRole(role: string): ModelSlot | undefined {
  switch (role) {
    case 'architect': return 'plan'
    case 'triage':
    case 'task-manager': return 'triage'
    case 'reviewer': return 'reviewer'
    case 'worker-1': return 'worker-high'
    case 'worker-2':
    case 'worker-3': return 'worker-middle'
    case 'worker-4':
    case 'worker-5': return 'worker-low'
    default: return undefined
  }
}

/** 绑定这些槽位时档位由槽位决定，迁移时去掉旧的手动档位。 */
const TIER_SLOTS = new Set(['worker-high', 'worker-middle', 'worker-low'])

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export interface WorkerIdentityMigration {
  raw: Record<string, unknown>
  changed: boolean
  /** 写日志用的说明（每个会话的映射、Profile 引用变化等） */
  notes: string[]
}

/**
 * 编号迁移（project.json 原始对象，纯函数、幂等）：
 * - 已有 `nextWorkerId` = 已迁移过：只给缺编号的会话补号（兜底），不动槽位与 Profile；
 * - 否则按映射表分配编号、显示名、槽位：architect → W-0 / Architect / plan；worker-1..5 → W-H-1、W-M-1、W-M-2、W-L-1、W-L-2；
 *   没有 worker-4 时 `worker-ui` 当作 worker-4；`worker-N`（N≥5）保留编号 N；其他 worker 排在最大编号之后，按自动命名规则命名；
 * - 没引用 Profile 的项目改为引用 `Claude Official`（该 Profile 存在时；不存在则保持并在 notes 里说明）。
 */
export function migrateWorkerIdentity(raw: unknown, opts: { profileExists(name: string): boolean }): WorkerIdentityMigration {
  if (!isRecord(raw) || !Array.isArray(raw['sessions'])) return { raw: isRecord(raw) ? raw : {}, changed: false, notes: [] }
  const sessions = (raw['sessions'] as unknown[]).filter(isRecord) as unknown as SessionConfig[]
  if (typeof raw['nextWorkerId'] === 'number') {
    const filled = fillMissingIdentities({ sessions, nextWorkerId: raw['nextWorkerId'] })
    if (!filled.changed) return { raw, changed: false, notes: [] }
    const notes = filled.sessions.filter((s, i) => s !== sessions[i]).map((s) => `${s.role} → ${sessionLabel(s)}（补号）`)
    return { raw: { ...raw, sessions: filled.sessions, nextWorkerId: filled.nextWorkerId }, changed: true, notes }
  }

  const notes: string[] = []
  const roles = new Set(sessions.map((s) => s.role))
  // 迁移后项目是否引用 Profile：引用不到时不绑定槽位、不去掉手动档位（槽位没有 Profile 可解析，会悄悄改变档位）
  const hasProfile = typeof raw['modelProfile'] === 'string' && raw['modelProfile'].trim() !== ''
  const setDefaultProfile = !hasProfile && opts.profileExists(MIGRATION_DEFAULT_PROFILE)
  const bindSlots = hasProfile || setDefaultProfile
  const fixedOf = (s: SessionConfig): (typeof FIXED)[string] | undefined => {
    if (!isNumbered(s)) return undefined
    if (FIXED[s.role]) return FIXED[s.role]
    if (s.role === 'worker-ui' && !roles.has('worker-4')) return FIXED['worker-4']
    return undefined
  }
  // 第一轮：映射表里的会话与 worker-N（N≥5）占住编号与名字
  const out: SessionConfig[] = sessions.map((s) => {
    const f = fixedOf(s)
    if (!f) return s
    const next: SessionConfig = { ...s, workerId: f.id, displayName: f.displayName }
    if (!bindSlots) {
      notes.push(`${s.role} → ${sessionLabel(next)}（无 Profile，不绑定槽位）`)
      return next
    }
    next.profileSlot = f.slot as SessionConfig['profileSlot']
    if (TIER_SLOTS.has(f.slot)) delete next.tier
    notes.push(`${s.role} → ${sessionLabel(next)}，槽位 ${f.slot}${s.profileSlot && s.profileSlot !== f.slot ? `（原 ${s.profileSlot}）` : ''}${s.tier && TIER_SLOTS.has(f.slot) ? `，去掉手动档位 ${s.tier}（由槽位决定）` : ''}`)
    return next
  })
  const used = new Set(out.flatMap((s) => (s.workerId !== undefined ? [s.workerId] : [])))
  for (let i = 0; i < out.length; i++) {
    const s = out[i]
    const m = /^worker-([1-9]\d*)$/.exec(s.role)
    if (s.workerId !== undefined || !isNumbered(s) || !m || used.has(Number(m[1]))) continue
    out[i] = { ...s, workerId: Number(m[1]) }
    used.add(Number(m[1]))
  }
  // 第二轮：其余带编号的会话排在最大编号之后；没有显示名的按自动命名规则（有槽位按槽位，否则按模型）
  let next = Math.max(0, ...used) + 1
  const names = out.flatMap((s) => (s.displayName ? [s.displayName] : []))
  for (let i = 0; i < out.length; i++) {
    const s = out[i]
    if (!isNumbered(s) || s.displayName) continue
    const id = s.workerId ?? next++
    next = Math.max(next, id + 1)
    const displayName = autoDisplayName(s, names)
    names.push(displayName)
    out[i] = { ...s, workerId: id, displayName }
    notes.push(`${s.role} → ${sessionLabel(out[i])}${s.profileSlot ? `（按槽位 ${s.profileSlot} 命名）` : `（按模型 ${s.model} 命名）`}`)
  }

  const migrated: Record<string, unknown> = { ...raw, sessions: out, nextWorkerId: next }
  if (setDefaultProfile) {
    migrated['modelProfile'] = MIGRATION_DEFAULT_PROFILE
    notes.push(`项目原本没引用模型 Profile，改为引用 ${MIGRATION_DEFAULT_PROFILE}`)
  } else if (!hasProfile) notes.push(`项目没引用模型 Profile，且 ${MIGRATION_DEFAULT_PROFILE} 不存在：保持不引用，只分配编号与显示名（不绑定槽位、保留手动档位）`)
  return { raw: migrated, changed: true, notes }
}
