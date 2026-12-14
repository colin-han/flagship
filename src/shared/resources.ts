/**
 * 资源与独占锁（docs/requirements/resources.md，D-105 / D-106，TK-492）：数据模型与纯函数。
 *
 * - 资源属于某个 host；本期只有本机计算资源 `local:compute`。
 * - 共享访问（S 锁）可多个持有者并存；独占访问（X 锁）只能在资源的可独占期内授权，同一时刻最多一个。
 * - 锁状态机：共享 → 让出中（不再授权新的 S 锁，等共享持有者停下或宽限到期）→ 独占中 → 共享。
 *
 * 这里只放纯函数（时间一律由调用方注入，按本地时间解释 HH:MM），持久化与定时推进在主进程的锁管理器里。
 */

export const LOCAL_HOST = 'local'
export const LOCAL_COMPUTE = 'local:compute'

export type ResourceMode = 'shared' | 'exclusive'

export interface ExclusiveWindow {
  /** 本地时间 HH:MM */
  start: string
  /** 本地时间 HH:MM；不大于 start 表示跨零点（如 20:00–08:00） */
  end: string
}

export interface ResourceDef {
  id: string
  host: string
  kind: 'compute'
  name: string
  exclusiveWindows: ExclusiveWindow[]
  /** 让出宽限（分钟）：进入让出中之后最多等这么久，仍没停下的会话中断当前一轮 */
  preemptGraceMin: number
  /** 到期提醒（分钟）：可独占期结束前这么久提醒持锁 worker 收尾 */
  expiryWarnMin: number
}

/** 任务上的资源声明；不写等于 [{ resource: 'local:compute', mode: 'shared' }] */
export interface TaskResourceClaim {
  resource: string
  mode: ResourceMode
}

export type ExclusiveRequestStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'suspended' | 'done' | 'cancelled'

export interface ExclusiveRequest {
  /** XR-n（本机唯一） */
  id: string
  resource: string
  /** 项目 slug */
  project: string
  /** TK-n */
  task: string
  /** 同一项目、同一批申请内的顺序（从 0 开始） */
  order: number
  /** 同一批申请的编号（一次 resource_request 提交的多个任务共用） */
  batch: string
  reason: string
  status: ExclusiveRequestStatus
  requestedAt: string
  decidedAt?: string
  startedAt?: string
  endedAt?: string
  /** 「允许，但从明晚开始」：此时间之前不进入可独占期调度（ISO） */
  notBefore?: string
  /** 结束 / 挂起的原因（如「可独占期结束」「申请方撤回」） */
  note?: string
}

export type LockPhase = 'shared' | 'yielding' | 'exclusive'

/** 某个资源当前的锁状态（持久化在 resource-locks.json，app 重启后恢复） */
export interface ResourceLockState {
  resource: string
  phase: LockPhase
  /** 让出中 / 独占中：为哪条申请让出 / 谁持有 X 锁 */
  request?: string
  /** 进入让出中的时间（ISO） */
  yieldStartedAt?: string
  /** 当前可独占期的结束时间（ISO）：让出中 / 独占中有效 */
  windowEnd?: string
  /** 本次持锁已发过到期提醒 */
  warned?: boolean
  /** 最近一次通知过「申请未批准、已顺延」的可独占期结束时间（ISO），避免重复通知 */
  missedNotifiedAt?: string
}

/** 最近的锁历史（设置页显示最近 30 条） */
export interface ResourceHistoryEntry {
  at: string
  resource: string
  text: string
  request?: string
}

export interface ResourceLocksFile {
  version: 1
  nextRequestId: number
  requests: ExclusiveRequest[]
  states: ResourceLockState[]
  history: ResourceHistoryEntry[]
}

export const HISTORY_MAX = 30

/** 资源锁全貌（IPC 推送给界面） */
export interface ResourceSnapshot {
  resources: ResourceDef[]
  states: ResourceLockState[]
  requests: ExclusiveRequest[]
  history: ResourceHistoryEntry[]
  /** 各资源此刻仍未停下的共享持有者数（状态条「等待 N 个任务停下」用；锁管理器每次推进时更新） */
  holders?: Record<string, number>
}

/** 待确认的独占申请（确认卡）：同一批申请 + 会受影响的项目与各自正在执行的任务数 */
export interface ResourcePendingCard {
  requests: ExclusiveRequest[]
  impact: { project: string; running: number }[]
}

/** 用户在确认卡上的选择 */
export type ExclusiveDecision = 'approve' | 'reject' | 'approveFromNextNight'

export const DEFAULT_LOCAL_COMPUTE: ResourceDef = {
  id: LOCAL_COMPUTE,
  host: LOCAL_HOST,
  kind: 'compute',
  name: '本机计算资源',
  exclusiveWindows: [{ start: '20:00', end: '08:00' }],
  preemptGraceMin: 15,
  expiryWarnMin: 30
}

export function defaultResources(): ResourceDef[] {
  return [structuredClone(DEFAULT_LOCAL_COMPUTE)]
}

export function emptyLocks(): ResourceLocksFile {
  return { version: 1, nextRequestId: 1, requests: [], states: [], history: [] }
}

export function sharedState(resource: string): ResourceLockState {
  return { resource, phase: 'shared' }
}

/** 任务的有效资源声明：没写就是本机计算资源的共享访问 */
export function effectiveClaims(claims: readonly TaskResourceClaim[] | undefined): TaskResourceClaim[] {
  return claims && claims.length > 0 ? claims.map((c) => ({ ...c })) : [{ resource: LOCAL_COMPUTE, mode: 'shared' }]
}

/** 规范化资源声明：校验资源与方式、同一资源去重（后者覆盖前者）；全是默认（本机计算资源共享）时返回空数组 */
export function normalizeClaims(claims: readonly TaskResourceClaim[]): TaskResourceClaim[] {
  const byRes = new Map<string, TaskResourceClaim>()
  for (const c of claims) {
    if (c.resource !== LOCAL_COMPUTE) throw new Error(`未知资源：${c.resource}（本期只有 ${LOCAL_COMPUTE}）`)
    if (c.mode !== 'shared' && c.mode !== 'exclusive') throw new Error(`资源访问方式只能是 shared / exclusive：${String(c.mode)}`)
    byRes.set(c.resource, { resource: c.resource, mode: c.mode })
  }
  const out = [...byRes.values()]
  return out.every((c) => c.resource === LOCAL_COMPUTE && c.mode === 'shared') ? [] : out
}

export function exclusiveClaim(claims: readonly TaskResourceClaim[] | undefined, resource = LOCAL_COMPUTE): boolean {
  return effectiveClaims(claims).some((c) => c.resource === resource && c.mode === 'exclusive')
}

/** S 与 S 兼容，S 与 X、X 与 X 互斥 */
export function compatible(a: ResourceMode, b: ResourceMode): boolean {
  return a === 'shared' && b === 'shared'
}

// ---------- 时间窗口（本地时间，可跨零点） ----------

const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function isHM(s: string): boolean {
  return HM_RE.test(s)
}

function hm(s: string): { h: number; m: number } {
  const r = HM_RE.exec(s)
  if (!r) throw new Error(`时间格式应为 HH:MM：${s}`)
  return { h: Number(r[1]), m: Number(r[2]) }
}

/** 某一天（以 day 所在本地日期为准）的 HH:MM 时刻 */
function at(day: Date, s: string, addDays = 0): number {
  const { h, m } = hm(s)
  const d = new Date(day.getFullYear(), day.getMonth(), day.getDate() + addDays, h, m, 0, 0)
  return d.getTime()
}

export interface WindowSpan {
  start: number
  end: number
}

/** 从 day 那天开始的窗口（跨零点的结束在次日） */
function spanOn(w: ExclusiveWindow, day: Date): WindowSpan {
  const start = at(day, w.start)
  const crosses = hm(w.end).h * 60 + hm(w.end).m <= hm(w.start).h * 60 + hm(w.start).m
  return { start, end: at(day, w.end, crosses ? 1 : 0) }
}

/** now 所在的可独占期（没有则 null）；跨零点的窗口从前一天开始也算 */
export function currentWindow(windows: readonly ExclusiveWindow[], now: number): WindowSpan | null {
  const today = new Date(now)
  for (const w of windows) {
    for (const off of [-1, 0]) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + off)
      const s = spanOn(w, day)
      if (s.start <= now && now < s.end) return s
    }
  }
  return null
}

/** now 之后（含正在进行的窗口之后）最早开始的可独占期 */
export function nextWindow(windows: readonly ExclusiveWindow[], now: number): WindowSpan | null {
  const today = new Date(now)
  let best: WindowSpan | null = null
  for (const w of windows) {
    for (const off of [0, 1, 2]) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + off)
      const s = spanOn(w, day)
      if (s.start > now && (!best || s.start < best.start)) best = s
    }
  }
  return best
}

/** now 之前最近结束的可独占期的结束时间（用于判断「这一晚已经过去」） */
export function lastWindowEnd(windows: readonly ExclusiveWindow[], now: number): number | null {
  const today = new Date(now)
  let best: number | null = null
  for (const w of windows) {
    for (const off of [-2, -1, 0]) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + off)
      const s = spanOn(w, day)
      if (s.end <= now && (best === null || s.end > best)) best = s.end
    }
  }
  return best
}

/** 「允许，但从明晚开始」：今晚（正在进行或今天稍后）的窗口跳过，从下一个窗口开始 */
export function startFromNextNight(windows: readonly ExclusiveWindow[], now: number): number | null {
  const cur = currentWindow(windows, now)
  const after = cur ? cur.end : (nextWindow(windows, now)?.end ?? now)
  return nextWindow(windows, after)?.start ?? null
}

export function formatHM(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ---------- 队列 ----------

const QUEUED: ReadonlySet<ExclusiveRequestStatus> = new Set(['approved', 'suspended'])

/** 独占队列：已批准（含被挂起回队列的）申请，按批准时间排，同一批内按 order */
export function queueOf(requests: readonly ExclusiveRequest[], resource: string): ExclusiveRequest[] {
  return requests
    .filter((r) => r.resource === resource && QUEUED.has(r.status))
    .sort((a, b) => (a.decidedAt ?? '').localeCompare(b.decidedAt ?? '') || (a.batch === b.batch ? a.order - b.order : a.batch.localeCompare(b.batch)) || a.id.localeCompare(b.id))
}

/** 队首中此刻可以开始的申请（notBefore 已到） */
export function queueHead(requests: readonly ExclusiveRequest[], resource: string, now: number): ExclusiveRequest | undefined {
  return queueOf(requests, resource).find((r) => !r.notBefore || Date.parse(r.notBefore) <= now)
}

// ---------- 锁获取 ----------

/**
 * 能否取得某资源的锁：
 * - S 锁只在共享状态下授权（让出中、独占中都不给新的 S 锁）；
 * - X 锁只给当前持有它的那条申请对应的任务。
 */
export function canAcquire(state: ResourceLockState | undefined, mode: ResourceMode, holder?: { project: string; task: string }, requests: readonly ExclusiveRequest[] = []): boolean {
  const phase = state?.phase ?? 'shared'
  if (mode === 'shared') return phase === 'shared'
  if (phase !== 'exclusive' || !state?.request || !holder) return false
  const r = requests.find((x) => x.id === state.request)
  return !!r && r.project === holder.project && r.task === holder.task
}

// ---------- 状态机 ----------

export type LockEffect =
  /** 进入让出中：挂起正在执行的共享任务、通知负责人在安全点停下 */
  | { kind: 'yieldStart'; resource: string; request: ExclusiveRequest; graceEnd: number }
  /** 宽限到期：中断仍在运行的共享会话的当前一轮 */
  | { kind: 'interruptShared'; resource: string; request: ExclusiveRequest }
  /** 授权 X 锁给这条申请（任务由申请项目按普通规则派单） */
  | { kind: 'grant'; resource: string; request: ExclusiveRequest; windowEnd: number }
  /** 到期前提醒持锁 worker 收尾 */
  | { kind: 'expiryWarn'; resource: string; request: ExclusiveRequest; windowEnd: number }
  /** 可独占期结束：未完成的独占任务挂起、申请回队列；仍在运行的会话中断当前一轮 */
  | { kind: 'windowEnd'; resource: string; request: ExclusiveRequest }
  /** 回到共享状态：因让出而挂起的任务恢复、暂缓的合并 / 跳过的压力段补跑恢复 */
  | { kind: 'release'; resource: string }
  /** 可独占期结束时仍未批准的申请：顺延，通知申请方 architect */
  | { kind: 'pendingMissed'; resource: string; requests: ExclusiveRequest[] }

export interface StepInput {
  def: ResourceDef
  state: ResourceLockState
  requests: ExclusiveRequest[]
  now: number
  /** 仍未停下的共享持有者数（worker 会话仍在运行被让出的任务、reviewer 正在合并等） */
  sharedHolders: number
}

export interface StepOutput {
  state: ResourceLockState
  requests: ExclusiveRequest[]
  effects: LockEffect[]
}

const iso = (ms: number): string => new Date(ms).toISOString()

function setRequest(requests: ExclusiveRequest[], id: string, patch: Partial<ExclusiveRequest>): ExclusiveRequest[] {
  return requests.map((r) => (r.id === id ? { ...r, ...patch } : r))
}

/**
 * 推进一个资源的锁状态机，返回新状态、更新后的申请与要执行的副作用。
 * 同一输入重复调用结果稳定（幂等）：副作用只在状态迁移时产生一次。
 */
export function stepLock(input: StepInput): StepOutput {
  const { def, now, sharedHolders } = input
  let state: ResourceLockState = { ...input.state }
  let requests = input.requests
  const effects: LockEffect[] = []
  const resource = def.id
  const win = currentWindow(def.exclusiveWindows, now)

  // 可独占期结束时仍未批准的申请：顺延并通知（每个可独占期只通知一次）
  const lastEnd = lastWindowEnd(def.exclusiveWindows, now)
  if (lastEnd !== null && (!state.missedNotifiedAt || Date.parse(state.missedNotifiedAt) < lastEnd)) {
    const missed = requests.filter((r) => r.resource === resource && r.status === 'pending' && Date.parse(r.requestedAt) < lastEnd)
    if (missed.length > 0) effects.push({ kind: 'pendingMissed', resource, requests: missed })
    state.missedNotifiedAt = iso(lastEnd)
  }

  const toShared = (): void => {
    state = { resource, phase: 'shared', ...(state.missedNotifiedAt ? { missedNotifiedAt: state.missedNotifiedAt } : {}) }
    effects.push({ kind: 'release', resource })
  }

  const grant = (req: ExclusiveRequest, windowEnd: number): void => {
    requests = setRequest(requests, req.id, { status: 'running', startedAt: iso(now) })
    const running = requests.find((r) => r.id === req.id) ?? req
    state = { ...state, phase: 'exclusive', request: req.id, windowEnd: iso(windowEnd), warned: false }
    delete state.yieldStartedAt
    effects.push({ kind: 'grant', resource, request: running, windowEnd })
  }

  if (state.phase === 'shared') {
    const head = win ? queueHead(requests, resource, now) : undefined
    if (win && head) {
      // 可独占期内且队列非空：进入让出中。挂起共享任务后由调用方再推进一次，持有者都已停下就立即授权
      state = { ...state, phase: 'yielding', request: head.id, yieldStartedAt: iso(now), windowEnd: iso(win.end) }
      effects.push({ kind: 'yieldStart', resource, request: head, graceEnd: now + def.preemptGraceMin * 60_000 })
    }
    return { state, requests, effects }
  }

  if (state.phase === 'yielding') {
    const target = requests.find((r) => r.id === state.request)
    if (!win || !target || !QUEUED.has(target.status)) {
      // 可独占期已过 / 申请被撤回：回到共享
      toShared()
      return { state, requests, effects }
    }
    const graceEnd = Date.parse(state.yieldStartedAt ?? iso(now)) + def.preemptGraceMin * 60_000
    if (sharedHolders === 0) grant(target, win.end)
    else if (now >= graceEnd) {
      effects.push({ kind: 'interruptShared', resource, request: target })
      grant(target, win.end)
    }
    return { state, requests, effects }
  }

  // exclusive
  const holder = requests.find((r) => r.id === state.request)
  const windowEnd = state.windowEnd ? Date.parse(state.windowEnd) : (win?.end ?? now)
  if (holder && holder.status === 'running' && now >= windowEnd) {
    requests = setRequest(requests, holder.id, { status: 'suspended', note: '可独占期结束' })
    effects.push({ kind: 'windowEnd', resource, request: requests.find((r) => r.id === holder.id) ?? holder })
    toShared()
    return { state, requests, effects }
  }
  if (!holder || holder.status !== 'running') {
    // 持锁任务已结束（done / cancelled）：交给下一个，队列空了（或已出可独占期）就释放
    const next = win ? queueHead(requests, resource, now) : undefined
    if (next && win) grant(next, win.end)
    else toShared()
    return { state, requests, effects }
  }
  if (!state.warned && now >= windowEnd - def.expiryWarnMin * 60_000) {
    state = { ...state, warned: true }
    effects.push({ kind: 'expiryWarn', resource, request: holder, windowEnd })
  }
  return { state, requests, effects }
}

/** 下一次需要推进状态机的时刻（定时器用）；null = 没有确定时刻（等事件触发） */
export function nextWake(def: ResourceDef, state: ResourceLockState, requests: readonly ExclusiveRequest[], now: number): number | null {
  const cands: number[] = []
  const win = currentWindow(def.exclusiveWindows, now)
  if (win) cands.push(win.end)
  const nw = nextWindow(def.exclusiveWindows, now)
  if (nw) cands.push(nw.start, nw.end)
  if (state.phase === 'yielding' && state.yieldStartedAt) cands.push(Date.parse(state.yieldStartedAt) + def.preemptGraceMin * 60_000)
  if (state.phase === 'exclusive' && state.windowEnd) {
    const end = Date.parse(state.windowEnd)
    cands.push(end)
    if (!state.warned) cands.push(end - def.expiryWarnMin * 60_000)
  }
  for (const r of requests) if (r.notBefore && QUEUED.has(r.status)) cands.push(Date.parse(r.notBefore))
  const future = cands.filter((t) => Number.isFinite(t) && t > now)
  return future.length > 0 ? Math.min(...future) : null
}

// ---------- 校验与展示 ----------

export function validateResourceDef(d: ResourceDef): void {
  if (d.exclusiveWindows.length === 0) throw new Error('至少需要一个可独占期')
  for (const w of d.exclusiveWindows) {
    if (!isHM(w.start) || !isHM(w.end)) throw new Error(`可独占期时间格式应为 HH:MM：${w.start}–${w.end}`)
    if (w.start === w.end) throw new Error('可独占期的开始与结束不能相同')
  }
  if (!Number.isInteger(d.preemptGraceMin) || d.preemptGraceMin < 0 || d.preemptGraceMin > 240) throw new Error('让出宽限应为 0–240 分钟的整数')
  if (!Number.isInteger(d.expiryWarnMin) || d.expiryWarnMin < 0 || d.expiryWarnMin > 240) throw new Error('到期提醒应为 0–240 分钟的整数')
}

/** 挂起原因前缀：因资源让出 / 可独占期结束而挂起的任务，释放后自动恢复 */
export const YIELD_REASON_PREFIX = '资源让出：'
export const WINDOW_END_REASON = '可独占期结束'

export function yieldReason(def: Pick<ResourceDef, 'name'>, req: Pick<ExclusiveRequest, 'project' | 'task'>): string {
  return `${YIELD_REASON_PREFIX}${def.name}将被独占（${req.project} ${req.task}）`
}

export function isYieldReason(reason: string | undefined): boolean {
  return !!reason && reason.startsWith(YIELD_REASON_PREFIX)
}

/** 状态条文字，如「本机计算资源：独占中（demo TK-3）· 至 08:00」 */
export function lockStatusText(def: ResourceDef, state: ResourceLockState | undefined, requests: readonly ExclusiveRequest[], now: number, holders = 0): string | null {
  if (!state || state.phase === 'shared') return null
  const req = requests.find((r) => r.id === state.request)
  const who = req ? `（${req.project} ${req.task}）` : ''
  if (state.phase === 'exclusive') return `${def.name}：独占中${who}${state.windowEnd ? ` · 至 ${formatHM(Date.parse(state.windowEnd))}` : ''}`
  const graceEnd = Date.parse(state.yieldStartedAt ?? new Date(now).toISOString()) + def.preemptGraceMin * 60_000
  const left = Math.max(0, Math.ceil((graceEnd - now) / 60_000))
  return `${def.name}：让出中${who} · 等待 ${holders} 个任务停下 · 剩 ${left} 分钟`
}

/** 资源预计恢复共享的时间（让出中 / 独占中为当前可独占期结束；null = 已是共享） */
export function expectedRelease(state: ResourceLockState | undefined): number | null {
  if (!state || state.phase === 'shared' || !state.windowEnd) return null
  return Date.parse(state.windowEnd)
}
