import {
  availabilityOf,
  currentWindow,
  effectiveClaims,
  expectedRelease,
  formatHM,
  isHM,
  isYieldReason,
  LOCAL_COMPUTE,
  lockStatusText,
  nextWindow,
  queueOf,
  type Availability,
  type ExclusiveDecision,
  type ExclusiveRequest,
  type ExclusiveRequestStatus,
  type ExclusiveWindow,
  type ResourceDef,
  type ResourcePendingCard,
  type ResourceSnapshot
} from '@shared/resources'
import type { Task } from '@shared/types'

/** 资源与独占锁界面（TK-493）的纯逻辑：状态条、队列提示、任务详情、确认卡与设置页表单。不含 IPC 与渲染。 */

export type StatusBarKind = 'yielding' | 'exclusive' | 'expiring'

export interface StatusBarView {
  kind: StatusBarKind
  text: string
}

const MIN = 60_000

/**
 * 顶部状态条：资源不在共享状态时显示（所有项目窗口）。
 * - 让出中：「本机计算资源：让出中（项目 TK-n）· 等待 N 个任务停下 · 剩 X 分钟」；
 * - 独占中：「本机计算资源：独占中（项目 TK-n）· 至 08:00」；
 * - 到期提醒：独占中且距可独占期结束不足 expiryWarnMin，文字后追加「· 即将到期，N 分钟后结束」。
 * 共享状态（含「队列非空但不在可独占期」）不显示，返回 null；队列提示见 queueHint。
 */
export function statusBarView(snap: ResourceSnapshot | null, now: number, resource = LOCAL_COMPUTE): StatusBarView | null {
  if (!snap) return null
  const def = snap.resources.find((d) => d.id === resource)
  const state = snap.states.find((s) => s.resource === resource)
  if (!def || !state || state.phase === 'shared') return null
  const base = lockStatusText(def, state, snap.requests, now, snap.holders?.[resource] ?? 0)
  if (!base) return null
  if (state.phase === 'yielding') return { kind: 'yielding', text: base }
  const end = state.windowEnd ? Date.parse(state.windowEnd) : null
  if (end !== null && end - now <= def.expiryWarnMin * MIN) {
    const left = Math.max(0, Math.ceil((end - now) / MIN))
    return { kind: 'expiring', text: `${base} · 即将到期，${left} 分钟后结束` }
  }
  return { kind: 'exclusive', text: base }
}

/** 队列非空但资源仍是共享状态（还没进入可独占期 / 申请被顺延）时的提示；队列空或已在让出 / 独占返回 null。 */
export function queueHint(snap: ResourceSnapshot | null, now: number, resource = LOCAL_COMPUTE): string | null {
  if (!snap) return null
  const def = snap.resources.find((d) => d.id === resource)
  const state = snap.states.find((s) => s.resource === resource)
  if (!def || (state && state.phase !== 'shared')) return null
  const queue = queueOf(snap.requests, resource)
  if (queue.length === 0) return null
  const head = `队列中有 ${queue.length} 条申请`
  const mode = availabilityOf(def)
  if (mode === 'never') return `${head}，已禁止独占，等解除`
  // 队首中最早能开始的时刻（notBefore 已到视为现在）
  const earliest = Math.max(now, Math.min(...queue.map((r) => (r.notBefore ? Date.parse(r.notBefore) : 0))))
  if (mode === 'always') return earliest === now ? `${head}，即将开始让出` : `${head}，将于 ${formatMD(earliest)} 开始`
  const win = currentWindow(def.exclusiveWindows, earliest)
  if (win && earliest === now) return `${head}，即将开始让出`
  const start = win ? earliest : nextWindow(def.exclusiveWindows, earliest)?.start
  if (start === undefined) return `${head}，不在可独占期`
  return `${head}，不在可独占期，将于 ${formatMD(start)} 开始`
}

function formatMD(ms: number): string {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} ${formatHM(ms)}`
}

export const REQUEST_STATUS_LABEL: Record<ExclusiveRequestStatus, string> = {
  pending: '待批准',
  approved: '已批准，排队中',
  rejected: '已拒绝',
  running: '独占执行中',
  suspended: '已挂起，回到队列',
  done: '已完成',
  cancelled: '已撤销'
}

export interface TaskResourceView {
  claim: string
  /** 独占申请的状态文字（没有申请时为空） */
  request?: string
  /** 因资源让出 / 可独占期结束而挂起时的原因与预计恢复时间 */
  suspended?: { reason: string; resumeAt: string | null }
  /** 挂起在等独占申请时的等待原因（TK-509）：按申请的实时状态生成，不用挂起时写下的过期文本 */
  waiting?: string
}

const XR_RE = /XR-\d+/g

/** 挂起任务在等的独占申请号：结构化的 blockedOn.resources 优先；没有时从自由文本原因里找 XR-n（旧任务）。 */
export function waitedRequestIds(task: Pick<Task, 'status' | 'blockedOn'>): string[] {
  if (task.status !== 'blocked') return []
  const ids = task.blockedOn?.resources?.length ? task.blockedOn.resources : (task.blockedOn?.reason?.match(XR_RE) ?? [])
  return [...new Set(ids)].filter((id) => id.startsWith('XR-'))
}

/** 按申请的实时状态生成「等资源」文案，如「等本机独占 XR-2（已批准，等 20:00 起的可独占期）」 */
export function waitingResourceText(req: ExclusiveRequest | undefined, id: string, snap: ResourceSnapshot | null, now: number): string {
  if (!req) return `等本机独占 ${id}（申请已不存在，请重新申请或解除挂起）`
  const def = snap?.resources.find((d) => d.id === req.resource)
  switch (req.status) {
    case 'pending':
      return `等用户批准 ${id}`
    case 'approved':
    case 'suspended': {
      const from = Math.max(now, req.notBefore ? Date.parse(req.notBefore) : 0)
      return `等本机独占 ${id}（${req.status === 'approved' ? '已批准' : '已挂起回队列'}，${whenText(def, from, now)}）`
    }
    case 'running':
      return `${id} 独占执行中（任务应已解除挂起，等待派单）`
    case 'rejected':
      return `${id} 已被拒绝，请重新申请或解除挂起`
    case 'done':
    case 'cancelled':
      return `${id} 已${req.status === 'done' ? '完成' : '撤销'}，请重新申请或解除挂起`
  }
}

/** 排队中的申请什么时候能开始（from = 现在与 notBefore 中较晚的） */
function whenText(def: ResourceDef | undefined, from: number, now: number): string {
  if (!def) return '等可独占期'
  const mode = availabilityOf(def)
  if (mode === 'never') return '已禁止独占，等解除'
  if (mode === 'always') return from === now ? '即将开始' : `等 ${formatMD(from)} 起`
  const win = currentWindow(def.exclusiveWindows, from)
  const start = win ? from : nextWindow(def.exclusiveWindows, from)?.start
  if (start === undefined) return '等可独占期'
  return win && from === now ? '可独占期内，即将开始' : `等 ${formatMD(start)} 起的可独占期`
}

/**
 * 任务详情里的资源信息：没有独占声明、没有申请、也不是因资源挂起时返回 null（界面与以前一致）。
 * 预计恢复时间 = 当前可独占期结束（让出中 / 独占中）；资源已回到共享、等派单时为 null。
 */
export function taskResourceView(task: Pick<Task, 'id' | 'status' | 'resources' | 'blockedOn'>, project: string | null, snap: ResourceSnapshot | null, now: number = Date.now()): TaskResourceView | null {
  const claims = effectiveClaims(task.resources).filter((c) => c.resource === LOCAL_COMPUTE) // 互斥资源（MX-n）另行显示，不混进本机独占
  const exclusive = claims.some((c) => c.mode === 'exclusive')
  const req = project ? activeRequest(snap?.requests ?? [], project, task.id) : undefined
  const reason = task.status === 'blocked' ? task.blockedOn?.reason : undefined
  const yielded = isYieldReason(reason) || reason === '可独占期结束'
  const waited = waitedRequestIds(task)
  if (!exclusive && !req && !yielded && waited.length === 0) return null
  const resource = claims[0]?.resource ?? LOCAL_COMPUTE
  const name = snap?.resources.find((d) => d.id === resource)?.name ?? '本机计算资源'
  const out: TaskResourceView = { claim: `${name}：${exclusive ? '独占' : '共享'}` }
  if (req) out.request = `${req.id} · ${REQUEST_STATUS_LABEL[req.status]}${req.notBefore && req.status === 'approved' ? `（${formatMD(Date.parse(req.notBefore))} 起）` : ''}`
  if (yielded && reason) {
    const release = expectedRelease(snap?.states.find((s) => s.resource === resource))
    out.suspended = { reason, resumeAt: release === null ? null : formatHM(release) }
  }
  if (waited.length > 0) out.waiting = waited.map((id) => waitingResourceText(snap?.requests.find((r) => r.id === id), id, snap, now)).join('；')
  return out
}

const ACTIVE_STATUS: ReadonlySet<ExclusiveRequestStatus> = new Set(['pending', 'approved', 'running', 'suspended'])

/** 某项目某任务当前活跃的独占申请（没有活跃的取最近一条） */
export function activeRequest(requests: readonly ExclusiveRequest[], project: string, task: string): ExclusiveRequest | undefined {
  const mine = requests.filter((r) => r.project === project && r.task === task)
  return mine.find((r) => ACTIVE_STATUS.has(r.status)) ?? mine[mine.length - 1]
}

// ---------- 确认卡 ----------

export interface ConfirmCardView {
  batch: string
  project: string
  /** 任务列表（按顺序） */
  tasks: string[]
  reason: string
  /** 会受影响的项目（有正在执行的任务） */
  affected: { project: string; running: number }[]
  /** 受影响的执行中任务总数 */
  runningTotal: number
}

export function confirmCardView(card: ResourcePendingCard): ConfirmCardView | null {
  const first = card.requests[0]
  if (!first) return null
  const tasks = [...card.requests].sort((a, b) => a.order - b.order).map((r) => r.task)
  const affected = card.impact.filter((i) => i.running > 0)
  return { batch: first.batch, project: first.project, tasks, reason: first.reason, affected, runningTotal: affected.reduce((n, i) => n + i.running, 0) }
}

export const DECISION_LABEL: Record<ExclusiveDecision, string> = { approve: '允许', reject: '拒绝', approveFromNextNight: '允许，但从明晚开始' }

/** 确认卡开头的说明：独占期间影响什么、什么时候开始 */
export function confirmLead(mode: Availability, windows: string): string {
  const when = mode === 'always' ? '当前独占时段为「随时」，批准后立即按队列顺序执行。' : mode === 'never' ? '当前已禁止独占，批准后要等解除才会执行。' : `可独占期为 ${windows}。`
  return `独占期间，本机所有项目的派单、合并、e2e / 压力段都会暂停（Monitor 与计划任务的触发不受影响）。${when}`
}

// ---------- 设置页表单 ----------

export interface ResourceForm {
  windows: ExclusiveWindow[]
  preemptGraceMin: string
  expiryWarnMin: string
}

export function formOfDef(def: ResourceDef): ResourceForm {
  return { windows: def.exclusiveWindows.map((w) => ({ ...w })), preemptGraceMin: String(def.preemptGraceMin), expiryWarnMin: String(def.expiryWarnMin) }
}

export interface FormPatch {
  exclusiveWindows?: ExclusiveWindow[]
  preemptGraceMin?: number
  expiryWarnMin?: number
}

const MINUTES_RE = /^\d{1,3}$/

/** 校验表单并生成补丁（只含有变化的字段）；返回错误文字或补丁（空对象 = 没有修改）。 */
export function buildResourcePatch(def: ResourceDef, form: ResourceForm): { error: string } | { patch: FormPatch } {
  if (form.windows.length === 0) return { error: '至少需要一个可独占期' }
  for (const w of form.windows) {
    if (!isHM(w.start) || !isHM(w.end)) return { error: '可独占期的时间格式应为 HH:MM' }
    if (w.start === w.end) return { error: '可独占期的开始与结束不能相同' }
  }
  for (const [label, v] of [['让出宽限', form.preemptGraceMin], ['到期提醒', form.expiryWarnMin]] as const) {
    if (!MINUTES_RE.test(v.trim()) || Number(v) > 240) return { error: `${label}应为 0–240 分钟的整数` }
  }
  const patch: FormPatch = {}
  if (JSON.stringify(form.windows) !== JSON.stringify(def.exclusiveWindows)) patch.exclusiveWindows = form.windows.map((w) => ({ ...w }))
  if (Number(form.preemptGraceMin) !== def.preemptGraceMin) patch.preemptGraceMin = Number(form.preemptGraceMin)
  if (Number(form.expiryWarnMin) !== def.expiryWarnMin) patch.expiryWarnMin = Number(form.expiryWarnMin)
  return { patch }
}

/** 可独占期的展示文字，跨零点的标注「次日」：20:00–次日 08:00 */
export function windowText(w: ExclusiveWindow): string {
  return `${w.start}–${w.end <= w.start ? '次日 ' : ''}${w.end}`
}

/** 队列上移 / 下移一位后的新顺序（越界不动） */
export function moveInQueue(ids: readonly string[], id: string, delta: -1 | 1): string[] {
  const i = ids.indexOf(id)
  const j = i + delta
  if (i < 0 || j < 0 || j >= ids.length) return [...ids]
  const out = [...ids]
  ;[out[i], out[j]] = [out[j], out[i]]
  return out
}
