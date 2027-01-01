/**
 * 资源与独占锁（docs/requirements/resources.md，D-105 / D-106，TK-492）：数据模型与纯函数。
 *
 * - 资源属于某个 host；本期只有本机计算资源 `local:compute`。
 * - 共享访问（S 锁）可多个持有者并存；独占访问（X 锁）只能在资源的可独占期内授权，同一时刻最多一个。
 * - 锁状态机：共享 → 让出中（不再授权新的 S 锁，等共享持有者停下或宽限到期）→ 独占中 → 共享。
 *
 * 这里只放纯函数（时间一律由调用方注入，按本地时间解释 HH:MM），持久化与定时推进在主进程的锁管理器里。
 */

import { isMutexId, type MutexLocks, type MutexView } from './mutexResources'
import { isConditionId, type ConditionLocks, type ConditionView } from './conditionResources'
import type { GrantDeferral, GrantsView } from './resourceGrants'

export const LOCAL_HOST = 'local'
export const LOCAL_COMPUTE = 'local:compute'

export type ResourceMode = 'shared' | 'exclusive'

export interface ExclusiveWindow {
  /** 本地时间 HH:MM */
  start: string
  /** 本地时间 HH:MM；不大于 start 表示跨零点（如 20:00–08:00） */
  end: string
}

/** 独占时段模式（TK-583）：随时 / 禁止 / 固定时段（按 exclusiveWindows） */
export type Availability = 'always' | 'never' | 'window'
export const AVAILABILITIES: readonly Availability[] = ['always', 'never', 'window']
export const AVAILABILITY_LABEL: Record<Availability, string> = { always: '随时', never: '禁止', window: '固定时段' }
export const availabilityOf = (def: { availability?: Availability }): Availability => def.availability ?? 'window'

export interface ResourceDef {
  id: string
  host: string
  kind: 'compute'
  name: string
  exclusiveWindows: ExclusiveWindow[]
  /** 缺省 = 固定时段（旧数据） */
  availability?: Availability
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
  /**
   * 联合申请（D-147）：和这些互斥资源要么一起给、要么都不给。取得互斥资源后去掉。
   * deferred = 协调者的「先不给」，交给询问方后以那边为准，开始发放时去掉
   */
  joint?: { mutexes: string[]; deferred?: GrantDeferral }
  /** 正在交回独占：等 worker 收尾，最晚到 until（ISO）；没有 worker 时立即交回 */
  handback?: { worker?: string; at: string; until: string }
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
  /** 本次独占的结束时间（ISO）：让出中 / 独占中有效；没有 = 没有结束时间（任务做完才释放） */
  windowEnd?: string
  /** 已按哪种独占时段模式处理过（缺省 = 固定时段），用来发现模式切换 */
  availability?: Availability
  /** 本次持锁已发过到期提醒 */
  warned?: boolean
  /** 最近一次通知过「申请未批准、已顺延」的可独占期结束时间（ISO），避免重复通知 */
  missedNotifiedAt?: string
  /** 申请对应的任务不可执行而被跳过时已通知过的可独占期（申请号 → 该可独占期结束时间 ISO），每个可独占期只通知一次（TK-509）；「随时」下记为 'always'，能执行后清掉 */
  skipNotified?: Record<string, string>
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
  /** 互斥资源的占用与队列（TK-544）；旧文件没有 */
  mutex?: MutexLocks
  /** 条件资源的编号与状态（D-136）；旧文件没有 */
  condition?: ConditionLocks
}

/** 每个资源保留的历史条数 */
export const HISTORY_MAX = 30

/** 资源锁全貌（IPC 推送给界面） */
/** 该项目没有运行时，它在等的申请、排队项要写的说明；运行中返回 undefined（TK-745） */
export const stoppedText = (snap: Pick<ResourceSnapshot, 'stopped'>, project: string): string | undefined => (snap.stopped?.includes(project) ? NOT_RUNNING_QUEUE_TEXT : undefined)

export interface ResourceSnapshot {
  /** 有申请或排队、但没有运行的项目（TK-745）：它们打开后继续排队 */
  stopped?: string[]
  resources: ResourceDef[]
  states: ResourceLockState[]
  requests: ExclusiveRequest[]
  history: ResourceHistoryEntry[]
  /** 各资源此刻仍未停下的共享持有者数（状态条「等待 N 个任务停下」用；锁管理器每次推进时更新） */
  holders?: Record<string, number>
  /** 互斥资源（TK-544）：定义 + 当前使用者 + 等待队列；最近记录在 history 里按 resource 取。独立于 resources，后者只有本机计算资源 */
  mutexes?: MutexView[]
  /** 条件资源（D-136） */
  conditions?: ConditionView[]
  /** 发放前询问协调者（D-147）：没用过时没有 */
  grants?: GrantsView
}

/** 待确认的独占申请（确认卡）：同一批申请 + 会受影响的项目与各自正在执行的任务数 */
export interface ResourcePendingCard {
  requests: ExclusiveRequest[]
  impact: { project: string; running: number }[]
}

/** 切到「随时」前的预览：会立刻开始的队首申请与会被挂起的任务数 */
export interface AlwaysPreview {
  head: { id: string; project: string; task: string } | null
  suspended: number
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

/** 任务的有效资源声明：没声明本机计算资源（含只声明了互斥资源）就是它的共享访问 */
export function effectiveClaims(claims: readonly TaskResourceClaim[] | undefined): TaskResourceClaim[] {
  const own = (claims ?? []).map((c) => ({ ...c }))
  return own.some((c) => c.resource === LOCAL_COMPUTE) ? own : [{ resource: LOCAL_COMPUTE, mode: 'shared' }, ...own]
}

/** 规范化资源声明：校验资源与方式、同一资源去重（后者覆盖前者）；默认的本机计算资源共享不写出来。互斥资源（MX-n）只有独占一种方式 */
export function normalizeClaims(claims: readonly TaskResourceClaim[]): TaskResourceClaim[] {
  const byRes = new Map<string, TaskResourceClaim>()
  for (const c of claims) {
    if (isMutexId(c.resource)) {
      byRes.set(c.resource, { resource: c.resource, mode: 'exclusive' })
      continue
    }
    if (isConditionId(c.resource)) {
      byRes.set(c.resource, { resource: c.resource, mode: 'shared' })
      continue
    }
    if (c.resource !== LOCAL_COMPUTE) throw new Error(`未知资源：${c.resource}（应为 ${LOCAL_COMPUTE}、互斥资源编号 MX-n 或条件资源编号 CD-n）`)
    if (c.mode !== 'shared' && c.mode !== 'exclusive') throw new Error(`资源访问方式只能是 shared / exclusive：${String(c.mode)}`)
    byRes.set(c.resource, { resource: c.resource, mode: c.mode })
  }
  return [...byRes.values()].filter((c) => c.mode !== 'shared' || isConditionId(c.resource))
}

/** 任务声明了「开工前就要」的互斥资源编号 */
export const mutexClaims = (claims: readonly TaskResourceClaim[] | undefined): string[] => (claims ?? []).filter((c) => isMutexId(c.resource)).map((c) => c.resource)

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

const ACTIVE_REQUEST: ReadonlySet<ExclusiveRequestStatus> = new Set(['pending', 'approved', 'running', 'suspended'])

/** 某项目某任务当前活跃的独占申请（没有活跃的取最近一条） */
export function activeRequest(requests: readonly ExclusiveRequest[], project: string, task: string): ExclusiveRequest | undefined {
  const mine = requests.filter((r) => r.project === project && r.task === task)
  return mine.find((r) => ACTIVE_REQUEST.has(r.status)) ?? mine[mine.length - 1]
}

/** 队首中此刻可以开始的申请（notBefore 已到） */
export function queueHead(requests: readonly ExclusiveRequest[], resource: string, now: number): ExclusiveRequest | undefined {
  return queueOf(requests, resource).find((r) => !r.notBefore || Date.parse(r.notBefore) <= now)
}

/**
 * 申请对应任务此刻能否执行（TK-509，调用方从各项目的任务板读出后传入）：
 * - ok：todo / in_progress / rejected / review，或挂起但只是在等这个申请（授锁时自动解除）；
 * - blocked：因别的原因挂起（detail = 挂起原因摘要）——授锁也不会运行，跳过这条申请；
 * - ended：任务已结束（done / cancelled / merged / released）——申请收尾，不让出；
 * 没有给出的申请（项目没打开、任务读不到）按 ok 处理，保持原有行为。
 */
export type RequestTaskState = { state: 'ok' } | { state: 'blocked'; detail: string; /** 只差互斥资源的占用检查还没出结果（或项目还没恢复完）：保持现状 */ checking?: true; /** 项目没有运行（TK-745） */ stopped?: true } | { state: 'ended'; taskStatus: string }

export type RequestTaskStates = Readonly<Record<string, RequestTaskState>>

/**
 * 挂起的任务是否「只在等这个资源」：结构化的 waitFor.resources 含独占申请，或没有话题 / 依赖未满足、自由文本原因里引用了该 XR 编号（旧任务）。
 * 本机计算资源只有一个，所以任务同时写着几个 XR-n 时拿到任意一个有效申请即可（已结束 / 撤回的不再挡住任务，TK-592）。
 * 同时在等的条件资源、互斥资源由调用方判断此刻是否满足 / 可取得。
 */
export function onlyWaitsForRequest(t: { blockedOn?: { discussions?: readonly string[]; resources?: readonly string[]; reason?: string } }, requestId: string, depsSatisfied: boolean, conditionsSatisfied = false, mutexesObtainable = false): boolean {
  const b = t.blockedOn
  if (!b || !depsSatisfied) return false
  // 同时在等条件资源（D-136）：条件此刻不满足就还不能执行
  if ((b.discussions?.length ?? 0) > 0 || (!conditionsSatisfied && b.resources?.some(isConditionId))) return false
  if (!mutexesObtainable && b.resources?.some(isMutexId)) return false
  const named = !!b.reason && new RegExp(`\\b${requestId}\\b`).test(b.reason)
  // 还写着别的要等的事（原因里没提这个申请）：不能自动开工，等 Architect 核对（D-150）
  if (b.resources?.some((r) => r === requestId || r.startsWith('XR-'))) return !b.reason || named
  return named
}

/** 队首中此刻可以开始、任务也能执行的申请；同时返回要收尾的（任务已结束）与被跳过的（任务因别的原因挂起） */
export function pickHead(requests: readonly ExclusiveRequest[], resource: string, now: number, states: RequestTaskStates = {}): { head?: ExclusiveRequest; ended: { request: ExclusiveRequest; taskStatus: string }[]; skipped: { request: ExclusiveRequest; detail: string; stopped?: true }[] } {
  const ended: { request: ExclusiveRequest; taskStatus: string }[] = []
  const skipped: { request: ExclusiveRequest; detail: string; stopped?: true }[] = []
  let head: ExclusiveRequest | undefined
  for (const r of queueOf(requests, resource)) {
    if (r.notBefore && Date.parse(r.notBefore) > now) continue
    const st = states[r.id]
    if (st?.state === 'ended') ended.push({ request: r, taskStatus: st.taskStatus })
    else if (st?.state === 'blocked') skipped.push({ request: r, detail: st.detail, ...(st.stopped ? { stopped: true as const } : {}) })
    else if (!head) head = r
  }
  return { ...(head ? { head } : {}), ended, skipped }
}

/** 此刻能否新授权独占（只看独占时段模式）；end = null 表示没有结束时间 */
export function openAt(def: ResourceDef, now: number): { end: number | null } | null {
  const mode = availabilityOf(def)
  if (mode === 'always') return { end: null }
  const win = mode === 'window' ? currentWindow(def.exclusiveWindows, now) : null
  return win && { end: win.end }
}

/** 没有让出中的，也没有正在独占的任务（含前一个独占任务刚结束） */
export function exclusiveFree(state: ResourceLockState, requests: readonly ExclusiveRequest[]): boolean {
  return state.phase === 'shared' || (state.phase === 'exclusive' && requests.find((r) => r.id === state.request)?.status !== 'running')
}

/** 满足全部硬条件、此刻可以授锁的申请（按队列先后）；checking = 只差占用检查结果 */
export function grantable(i: Pick<StepInput, 'def' | 'state' | 'requests' | 'now' | 'taskStates'>): { ready: ExclusiveRequest[]; checking: ExclusiveRequest[] } {
  if (!openAt(i.def, i.now) || !exclusiveFree(i.state, i.requests)) return { ready: [], checking: [] }
  const q = queueOf(i.requests, i.def.id).filter((r) => !r.notBefore || Date.parse(r.notBefore) <= i.now)
  const st = (r: ExclusiveRequest): RequestTaskState => i.taskStates?.[r.id] ?? { state: 'ok' }
  return {
    ready: q.filter((r) => st(r).state === 'ok'),
    checking: q.filter((r) => {
      const s = st(r)
      return s.state === 'blocked' && s.checking === true
    })
  }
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
  | { kind: 'grant'; resource: string; request: ExclusiveRequest; windowEnd: number | null }
  /** 到期前提醒持锁 worker 收尾 */
  | { kind: 'expiryWarn'; resource: string; request: ExclusiveRequest; windowEnd: number }
  /** 联合申请：独占已交回，申请回队列；forced = 宽限到了 worker 还没停 */
  | { kind: 'handedBack'; resource: string; request: ExclusiveRequest; worker?: string; forced: boolean }
  /** 可独占期结束：未完成的独占任务挂起、申请回队列；仍在运行的会话中断当前一轮 */
  | { kind: 'windowEnd'; resource: string; request: ExclusiveRequest }
  /** 回到共享状态：因让出而挂起的任务恢复、暂缓的合并 / 停下的全量测试重新跑 */
  | { kind: 'release'; resource: string }
  /** 可独占期结束时仍未批准的申请：顺延，通知申请方 Architect */
  | { kind: 'pendingMissed'; resource: string; requests: ExclusiveRequest[] }
  /** 申请对应的任务因别的原因挂起：本可独占期不为它让出机器，通知申请方 Architect（每个可独占期一次，TK-509） */
  | { kind: 'taskSkipped'; resource: string; request: ExclusiveRequest; detail: string; windowEnd: number | null }
  /** 申请对应的任务已结束：申请收尾（done / cancelled），不让出（TK-509） */
  | { kind: 'requestEnded'; resource: string; request: ExclusiveRequest; taskStatus: string }

export interface StepInput {
  def: ResourceDef
  state: ResourceLockState
  requests: ExclusiveRequest[]
  now: number
  /** 仍未停下的共享持有者数（worker 会话仍在运行被让出的任务、reviewer 正在合并等） */
  sharedHolders: number
  /** 各申请对应任务此刻能否执行（TK-509）；缺省 = 都能执行 */
  taskStates?: RequestTaskStates
  /** 发放前要先询问（D-147）：只授给 allowed 里的申请，按其中的先后；waiting = 前一个独占刚结束、下一个正在等答复，先不恢复共享 */
  approval?: { allowed: readonly string[]; waiting: boolean }
  /** 正在交回独占的任务已经停下 */
  handbackDone?: boolean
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

/** 开始发放：之前的「先不给」不再有效 */
function dropDeferral(requests: ExclusiveRequest[], id: string): ExclusiveRequest[] {
  return requests.map((r) => (r.id === id && r.joint?.deferred ? { ...r, joint: { mutexes: r.joint.mutexes } } : r))
}

/** 持锁的申请退回队列 */
export function suspendRequest(r: ExclusiveRequest, note: string): ExclusiveRequest {
  const { handback, ...rest } = r
  void handback
  return { ...rest, status: 'suspended', note }
}

/**
 * 推进一个资源的锁状态机，返回新状态、更新后的申请与要执行的副作用。
 * 同一输入重复调用结果稳定（幂等）：副作用只在状态迁移时产生一次。
 */
export function stepLock(input: StepInput): StepOutput {
  const { def, now, sharedHolders } = input
  const mode = availabilityOf(def)
  let state: ResourceLockState = { ...input.state }
  let requests = input.requests
  const effects: LockEffect[] = []
  const resource = def.id
  const open = openAt(def, now)

  const setEnd = (end: number | null): void => {
    if (end === null) delete state.windowEnd
    else state.windowEnd = iso(end)
  }

  // 模式切换：不打断正在独占的任务。随时 = 去掉结束时间；固定时段 = 时段内到本时段结束，时段外做完为止；禁止 = 不变
  if (state.phase === 'exclusive' && mode !== (state.availability ?? 'window') && mode !== 'never') {
    setEnd(open?.end ?? null)
    state.warned = false
  }
  if (mode === 'window') delete state.availability
  else state.availability = mode

  // 可独占期结束时仍未批准的申请：顺延并通知（每个可独占期只通知一次）；随时 / 禁止下只记账不通知
  const lastEnd = lastWindowEnd(def.exclusiveWindows, now)
  if (lastEnd !== null && (!state.missedNotifiedAt || Date.parse(state.missedNotifiedAt) < lastEnd)) {
    const missed = requests.filter((r) => r.resource === resource && r.status === 'pending' && Date.parse(r.requestedAt) < lastEnd)
    if (mode === 'window' && missed.length > 0) effects.push({ kind: 'pendingMissed', resource, requests: missed })
    state.missedNotifiedAt = iso(lastEnd)
  }

  const toShared = (): void => {
    state = {
      resource,
      phase: 'shared',
      ...(state.availability ? { availability: state.availability } : {}),
      ...(state.missedNotifiedAt ? { missedNotifiedAt: state.missedNotifiedAt } : {}),
      ...(state.skipNotified ? { skipNotified: state.skipNotified } : {})
    }
    effects.push({ kind: 'release', resource })
  }

  /**
   * 选队首（TK-509）：任务已结束的申请收尾、任务因别的原因挂起的申请跳过（固定时段每个可独占期通知一次，
   * 随时只通知一次直到它能执行；禁止下不通知），返回第一个任务可以执行的申请。
   */
  const pick = (): ExclusiveRequest | undefined => {
    const p = pickHead(requests, resource, now, input.taskStates)
    for (const { request, taskStatus } of p.ended) {
      requests = setRequest(requests, request.id, { status: taskStatus === 'cancelled' ? 'cancelled' : 'done', endedAt: iso(now), note: `任务 ${taskStatus}，授锁前收尾` })
      effects.push({ kind: 'requestEnded', resource, request: requests.find((r) => r.id === request.id) ?? request, taskStatus })
    }
    if (mode === 'always' && state.skipNotified) {
      const skipped = new Set(p.skipped.map((x) => x.request.id))
      state.skipNotified = Object.fromEntries(Object.entries(state.skipNotified).filter(([id]) => skipped.has(id)))
    }
    if (open) {
      const key = open.end === null ? 'always' : iso(open.end)
      for (const { request, detail, stopped } of p.skipped) {
        // 联合申请等互斥资源空出来、项目没有运行都是正常的，不用申请方处理
        if (stopped || request.joint || state.skipNotified?.[request.id] === key) continue
        state = { ...state, skipNotified: { ...state.skipNotified, [request.id]: key } }
        effects.push({ kind: 'taskSkipped', resource, request, detail, windowEnd: open.end })
      }
    }
    if (!input.approval) return p.head
    const ready = grantable({ ...input, state, requests }).ready
    return input.approval.allowed.map((id) => ready.find((r) => r.id === id)).find((r) => r !== undefined)
  }

  const grant = (req: ExclusiveRequest, end: number | null): void => {
    requests = setRequest(dropDeferral(requests, req.id), req.id, { status: 'running', startedAt: iso(now) })
    const running = requests.find((r) => r.id === req.id) ?? req
    state = { ...state, phase: 'exclusive', request: req.id, warned: false }
    setEnd(end)
    delete state.yieldStartedAt
    effects.push({ kind: 'grant', resource, request: running, windowEnd: end })
  }

  if (state.phase === 'shared') {
    const head = pick()
    if (open && head) {
      // 可授权且队列非空：进入让出中。挂起共享任务后由调用方再推进一次，持有者都已停下就立即授权
      state = { ...state, phase: 'yielding', request: head.id, yieldStartedAt: iso(now) }
      setEnd(open.end)
      requests = dropDeferral(requests, head.id)
      effects.push({ kind: 'yieldStart', resource, request: head, graceEnd: now + def.preemptGraceMin * 60_000 })
    }
    return { state, requests, effects }
  }

  if (state.phase === 'yielding') {
    const target = requests.find((r) => r.id === state.request)
    const targetState = input.taskStates?.[state.request ?? '']
    if (!open || !target || !QUEUED.has(target.status) || (targetState?.state === 'blocked' && targetState.stopped)) {
      // 不再能授权（时段已过 / 已禁止）、申请被撤回或它的项目停了：回到共享
      toShared()
      return { state, requests, effects }
    }
    setEnd(open.end)
    const graceEnd = Date.parse(state.yieldStartedAt ?? iso(now)) + def.preemptGraceMin * 60_000
    if (sharedHolders === 0) grant(target, open.end)
    else if (now >= graceEnd) {
      effects.push({ kind: 'interruptShared', resource, request: target })
      grant(target, open.end)
    }
    return { state, requests, effects }
  }

  // exclusive
  const holder = requests.find((r) => r.id === state.request)
  const windowEnd = state.windowEnd ? Date.parse(state.windowEnd) : null
  if (holder && holder.status === 'running' && windowEnd !== null && now >= windowEnd) {
    requests = requests.map((r) => (r.id === holder.id ? suspendRequest(r, '可独占期结束') : r))
    effects.push({ kind: 'windowEnd', resource, request: requests.find((r) => r.id === holder.id) ?? holder })
    toShared()
    return { state, requests, effects }
  }
  if (holder?.status === 'running' && holder.handback) {
    const { worker, until } = holder.handback
    if (!input.handbackDone && now < Date.parse(until)) return { state, requests, effects }
    // 只退回队列，锁留给下一轮按「前一个独占刚结束」处理：给下一个申请，或恢复共享
    requests = requests.map((r) => (r.id === holder.id ? suspendRequest(r, '协调者先不给互斥资源，改为一起等') : r))
    effects.push({ kind: 'handedBack', resource, request: requests.find((r) => r.id === holder.id) ?? holder, ...(worker === undefined ? {} : { worker }), forced: !input.handbackDone })
    return { state, requests, effects }
  }
  if (!holder || holder.status !== 'running') {
    // 持锁任务已结束（done / cancelled）：交给下一个，队列空了（或此刻不能授权）就释放
    const next = pick()
    if (next && open) grant(next, open.end)
    else if (!open || !input.approval?.waiting) toShared()
    return { state, requests, effects }
  }
  if (windowEnd !== null && !state.warned && now >= windowEnd - def.expiryWarnMin * 60_000) {
    state = { ...state, warned: true }
    effects.push({ kind: 'expiryWarn', resource, request: holder, windowEnd })
  }
  return { state, requests, effects }
}

/** 下一次需要推进状态机的时刻（定时器用）；null = 没有确定时刻（等事件触发） */
export function nextWake(def: ResourceDef, state: ResourceLockState, requests: readonly ExclusiveRequest[], now: number): number | null {
  const cands: number[] = []
  if (availabilityOf(def) === 'window') {
    const win = currentWindow(def.exclusiveWindows, now)
    if (win) cands.push(win.end)
    const nw = nextWindow(def.exclusiveWindows, now)
    if (nw) cands.push(nw.start, nw.end)
  }
  if (state.phase === 'yielding' && state.yieldStartedAt) cands.push(Date.parse(state.yieldStartedAt) + def.preemptGraceMin * 60_000)
  if (state.phase === 'exclusive' && state.windowEnd) {
    const end = Date.parse(state.windowEnd)
    cands.push(end)
    if (!state.warned) cands.push(end - def.expiryWarnMin * 60_000)
  }
  for (const r of requests) if (r.status === 'running' && r.handback) cands.push(Date.parse(r.handback.until))
  for (const r of requests) if (r.notBefore && QUEUED.has(r.status)) cands.push(Date.parse(r.notBefore))
  const future = cands.filter((t) => Number.isFinite(t) && t > now)
  return future.length > 0 ? Math.min(...future) : null
}

// ---------- 校验与展示 ----------

export function validateResourceDef(d: ResourceDef): void {
  if (d.availability !== undefined && !AVAILABILITIES.includes(d.availability)) throw new Error(`独占时段只能是 ${AVAILABILITIES.join(' / ')}：${String(d.availability)}`)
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
/** 停止项目时交回独占的任务的挂起原因（TK-745）：和可独占期结束一样，下次授锁时自动解除 */
export const PROJECT_STOPPED_REASON = '项目没有运行'
export const NOT_RUNNING_QUEUE_TEXT = '项目没有运行，打开后继续排队'
/** 因失去独占锁而挂起，再次授锁时自动解除 */
export const isLockLostReason = (reason: string | undefined): boolean => reason?.startsWith(WINDOW_END_REASON) === true || reason?.startsWith(PROJECT_STOPPED_REASON) === true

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
  if (state.phase === 'exclusive' && req?.handback) return `${def.name}：释放中${who} · 等它保存进度`
  if (state.phase === 'exclusive') return `${def.name}：独占中${who}${state.windowEnd ? ` · 至 ${formatHM(Date.parse(state.windowEnd))}` : ''}`
  const graceEnd = Date.parse(state.yieldStartedAt ?? new Date(now).toISOString()) + def.preemptGraceMin * 60_000
  const left = Math.max(0, Math.ceil((graceEnd - now) / 60_000))
  return `${def.name}：让出中${who} · 等待 ${holders} 个任务停下 · 剩 ${left} 分钟`
}

/** 资源预计恢复共享的时间（本次独占的结束时间；null = 已是共享，或没有结束时间） */
export function expectedRelease(state: ResourceLockState | undefined): number | null {
  if (!state || state.phase === 'shared' || !state.windowEnd) return null
  return Date.parse(state.windowEnd)
}
