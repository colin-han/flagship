import type { Discussion, Phase, Task } from './types'
import { dependencyState, isHeldByPhase, readyToVerify, subtaskProgress, waitingStatus, isTaskUnstarted } from '@flagship/board-core'
import { conditionsOfTask, isConditionId } from './conditionResources'
import { isMutexId, mutexWaiterText, waiterKey, type MutexView } from './mutexResources'
import { grantOf, grantText } from './resourceGrants'
import {
  stoppedText,
  activeRequest,
  availabilityOf,
  currentWindow,
  effectiveClaims,
  expectedRelease,
  formatHM,
  isYieldReason,
  LOCAL_COMPUTE,
  mutexClaims,
  nextWindow,
  WINDOW_END_REASON,
  type ExclusiveRequest,
  type ResourceDef,
  type ResourceSnapshot
} from './resources'
import { formatWindow, inWindow, nextWindowStart } from './schedule'

/**
 * 任务在等什么（D-150，docs/requirements/dispatch.md §4.8）：列表、详情、资源、搜索、总览和「现在就做」都只用这里的判断。
 * 待派单 = 随时可以开始，只在排队等空闲的 worker；等待中 = 还有条件没满足。内部状态（todo / blocked）不变。
 */

/** 条件没满足的任务统一显示的状态。 */
export const WAITING_LABEL = '等待中'

export type WaitKind = 'subtasks' | 'dependency' | 'discussion' | 'reason' | 'time' | 'schedule' | 'phase' | 'exclusive' | 'mutex' | 'condition' | 'quota' | 'resume'

/**
 * 用户点「现在就做」时怎么处理：
 * direct 直接跳过；confirm 先提示、确认后跳过；never 不能跳过；auto 已经满足，马上自动继续，不用跳过。
 */
export type WaitSkip = 'direct' | 'confirm' | 'never' | 'auto'

export interface WaitItem {
  kind: WaitKind
  /** 同一件事的标识：确认「现在就做」时用来核对用户看过的是不是同一件 */
  key: string
  /** 在等什么，接在「等待中 · 」后面 */
  text: string
  skip: WaitSkip
  /** 要用户处理才能继续 */
  needsUser?: true
  /** 可以打开的对象：TK-n / D-n */
  ref?: string
  /** 补充说明（暂停时写的原因） */
  note?: string
}

export interface TaskWait {
  /** 全部在等的事，最关键的在前 */
  items: WaitItem[]
  /** 列表里的一句话：最关键的一件，多于一件时带总数 */
  text: string
  needsUser: boolean
  /** 「现在就做」：直接开始 / 先确认 / 有不能跳过的 / 不需要（都会自动继续） */
  startNow: 'direct' | 'confirm' | 'blocked' | 'none'
  /** 不能跳过的 */
  blockers: WaitItem[]
  /** 挂起时写的说明（不是在等的事） */
  note?: string
}

/** 派单引擎给出的原因：notReady 条件没满足、gate 资源门槛、quota 额度用完、queue 排队等 worker */
export type DispatchWaitKind = 'notReady' | 'gate' | 'quota' | 'queue'
export interface DispatchWait {
  text: string
  kind: DispatchWaitKind
}

type PhaseInfo = Pick<Phase, 'id' | 'status'>

export interface WaitContext {
  now: number
  /** 项目 slug：资源的占用与申请按它区分 */
  project: string | null
  tasks: readonly Task[]
  discussions: readonly Pick<Discussion, 'id' | 'status'>[]
  phases: readonly PhaseInfo[]
  /** 资源全貌；还没拿到时为 null */
  resources: ResourceSnapshot | null
  /** 派单引擎最近一轮给这个任务的原因 */
  dispatch?: DispatchWait
}

/** 时间的说法：今天 / 明天 18:00，今年其他日期 11-20 09:00，跨年带年份。 */
export function formatNotBefore(iso: string | undefined, now: Date = new Date()): string {
  const d = iso ? new Date(iso) : undefined
  if (!d || Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  const dayStart = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((dayStart(d) - dayStart(now)) / 86_400_000)
  if (days === 0) return `今天 ${hm}`
  if (days === 1) return `明天 ${hm}`
  if (d.getFullYear() !== now.getFullYear()) return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
}

const whenOf = (ms: number, now: number): string => formatNotBefore(new Date(ms).toISOString(), new Date(now))

// ---------- 任务本身的条件（派单规则也用） ----------

function dependencyItems(t: Pick<Task, 'dependsOn' | 'parentId'>, all: readonly Task[], suffix = ''): WaitItem[] {
  const dep = dependencyState(t, all)
  const item = (id: string, text: string): WaitItem => ({ kind: 'dependency', key: `dependency:${id}`, text: `${text}${suffix}`, skip: 'never', ref: id })
  return [
    ...dep.unmet.map((id) => item(id, all.some((x) => x.id === id) ? `等 ${id} 合并` : `${id} 不存在，等 Architect 处理`)),
    ...dep.cancelled.map((id) => item(id, `依赖的 ${id} 已取消，等 Architect 处理`))
  ]
}

/** 子任务、依赖、时间、时段、阶段：不看资源和 worker。 */
export function readinessItems(t: Task, all: readonly Task[], now: number, phases?: readonly PhaseInfo[]): WaitItem[] {
  const out: WaitItem[] = []
  if (t.main && !readyToVerify(t.id, all)) {
    const { finished, total } = subtaskProgress(t.id, all)
    out.push({ kind: 'subtasks', key: 'subtasks', text: total === 0 ? '还没有子任务，等 Architect 拆分' : `等子任务完成（${finished}/${total}）`, skip: 'never' })
  }
  const parent = t.parentId === undefined ? undefined : all.find((x) => x.id === t.parentId)
  if (parent) out.push(...dependencyItems(parent, all, `（父任务 ${parent.id} 的依赖）`))
  out.push(...dependencyItems(t, all))
  const until = t.notBefore === undefined ? NaN : Date.parse(t.notBefore)
  if (until > now) out.push({ kind: 'time', key: 'time', text: `到${whenOf(until, now)}`, skip: 'direct', ...(t.pausedReason ? { note: t.pausedReason } : {}) })
  if (t.schedule && !inWindow(t.schedule, now)) {
    const next = nextWindowStart(t.schedule, now)
    const name = `每天时段 ${formatWindow(t.schedule)}`
    out.push({ kind: 'schedule', key: 'schedule', text: next === undefined ? `等${name}` : `到${whenOf(next, now)}（${name}）`, skip: 'direct' })
  }
  if (t.phase && isHeldByPhase(t, phases)) out.push({ kind: 'phase', key: `phase:${t.phase}`, text: `等阶段 ${t.phase} 开始`, skip: 'direct' })
  return out
}

// ---------- 资源 ----------

const formatMD = (ms: number): string => `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()} ${formatHM(ms)}`

/** 排队中的申请什么时候能开始（from = 现在与 notBefore 中较晚的） */
function exclusiveStartText(def: ResourceDef | undefined, from: number, now: number): string {
  if (!def) return '等可独占期'
  const mode = availabilityOf(def)
  if (mode === 'never') return '已禁止独占，等解除'
  if (mode === 'always') return from === now ? '即将开始' : `等 ${formatMD(from)} 起`
  const win = currentWindow(def.exclusiveWindows, from)
  const start = win ? from : nextWindow(def.exclusiveWindows, from)?.start
  if (start === undefined) return '等可独占期'
  return win && from === now ? '可独占期内，即将开始' : `等 ${formatMD(start)} 起的可独占期`
}

/** 排队中的独占申请此刻在等什么：协调者的决定优先，否则是独占时段。资源面板与任务列表、详情共用。 */
export function queuedRequestText(r: ExclusiveRequest, snap: ResourceSnapshot, now: number): string {
  const stopped = stoppedText(snap, r.project)
  if (stopped) return stopped
  const from = Math.max(now, r.notBefore ? Date.parse(r.notBefore) : 0)
  const entry = grantOf(snap.grants, r.id)
  // 联合申请的「先不给」在交给询问记录之前写在申请上
  const carried = !entry && snap.grants?.active && r.joint?.deferred ? grantText({ phase: 'deferred', deferred: r.joint.deferred }) : undefined
  return grantText(entry) ?? carried ?? exclusiveStartText(snap.resources.find((d) => d.id === r.resource), from, now)
}

/** 互斥资源的名称；查不到写编号 */
export const mutexNames = (ids: readonly string[], snap: ResourceSnapshot | null): string => ids.map((id) => snap?.mutexes?.find((v) => v.id === id)?.name ?? id).join('、')

/** 联合申请要的东西；不是联合申请返回 undefined */
export const jointLabel = (r: ExclusiveRequest, snap: ResourceSnapshot): string | undefined => (r.joint ? `本机独占和${mutexNames(r.joint.mutexes, snap)}（一起给）` : undefined)

const XR_RE = /XR-\d+/g

/** 挂起任务在等的独占申请号：结构化的 blockedOn.resources 优先；没有时从自由文本原因里找 XR-n（旧任务）。 */
export function waitedRequestIds(task: Pick<Task, 'status' | 'blockedOn'>): string[] {
  if (task.status !== 'blocked') return []
  const ids = task.blockedOn?.resources?.length ? task.blockedOn.resources : (task.blockedOn?.reason?.match(XR_RE) ?? [])
  return [...new Set(ids)].filter((id) => id.startsWith('XR-'))
}

/** 某条独占申请此刻在等什么；已经拿到独占返回 undefined。 */
function requestItem(r: ExclusiveRequest, snap: ResourceSnapshot, now: number): WaitItem | undefined {
  const item = (text: string, needsUser = false): WaitItem => ({ kind: 'exclusive', key: `exclusive:${r.id}`, text, skip: 'never', ...(needsUser ? { needsUser: true } : {}) })
  switch (r.status) {
    case 'pending':
      return item(`等你批准独占（${r.id}）`, true)
    case 'approved':
    case 'suspended':
      if (r.joint) return item(`等${jointLabel(r, snap)}（${r.id}，${queuedRequestText(r, snap, now)}）`)
      return item(`等本机独占（${r.id} ${r.status === 'approved' ? '已批准' : '已中断，回到队列'}，${queuedRequestText(r, snap, now)}）`)
    case 'running':
      return r.handback && r.joint ? item(`正在释放本机独占，之后申请${jointLabel(r, snap)}（${r.id}）`) : undefined
    case 'rejected':
      return item(`独占申请 ${r.id} 已被拒绝，等 Architect 处理`)
    case 'done':
    case 'cancelled':
      return item(`独占申请 ${r.id} 已${r.status === 'done' ? '完成' : '撤销'}，等 Architect 处理`)
  }
}

const FINISHED_REQUEST: ReadonlySet<ExclusiveRequest['status']> = new Set(['rejected', 'done', 'cancelled'])

function computeItems(t: Task, project: string, snap: ResourceSnapshot, now: number): WaitItem[] {
  const waited = waitedRequestIds(t)
  if (waited.length > 0) {
    // 同时写着几个申请时拿到任意一个有效的即可，已经结束的不再列
    const found = waited.map((id) => snap.requests.find((r) => r.id === id) ?? id)
    const live = found.filter((r) => typeof r !== 'string' && !FINISHED_REQUEST.has(r.status))
    return (live.length > 0 ? live : found.slice(-1)).flatMap((r): WaitItem[] => {
      if (typeof r === 'string') return [{ kind: 'exclusive', key: `exclusive:${r}`, text: `独占申请 ${r} 已不存在，等 Architect 处理`, skip: 'never' }]
      const item = requestItem(r, snap, now)
      return item ? [item] : []
    })
  }
  if (effectiveClaims(t.resources).some((c) => c.resource === LOCAL_COMPUTE && c.mode === 'exclusive')) {
    const r = activeRequest(snap.requests, project, t.id)
    if (!r || r.status === 'done' || r.status === 'cancelled') return [{ kind: 'exclusive', key: 'exclusive', text: '独占申请还没提交，等 Architect 处理', skip: 'never' }]
    return [requestItem(r, snap, now) ?? []].flat()
  }
  const state = snap.states.find((s) => s.resource === LOCAL_COMPUTE)
  if (!state || state.phase === 'shared') return []
  const by = snap.requests.find((r) => r.id === state.request)
  const release = expectedRelease(state)
  const who = by ? (by.project === project ? by.task : `${by.project} ${by.task}`) : undefined
  const detail = [...(who ? [`${who} ${state.phase === 'exclusive' ? '正在用' : '即将使用'}`] : []), ...(release === null ? [] : [`预计${whenOf(release, now)} 结束`])].join('，')
  return [{ kind: 'exclusive', key: 'exclusive:shared', text: `等本机独占结束${detail ? `（${detail}）` : ''}`, skip: 'never' }]
}

function mutexItem(id: string, v: MutexView | undefined, t: Task, project: string, asking: string | undefined): WaitItem | undefined {
  const item = (text: string, skip: WaitSkip = 'never'): WaitItem => ({ kind: 'mutex', key: `mutex:${id}`, text, skip })
  if (!v) return item(`声明的互斥资源 ${id} 不存在，等 Architect 处理`)
  if (v.holder?.project === project && v.holder.task === t.id) return undefined
  const at = v.queue.findIndex((w) => w.project === project && w.task === t.id)
  const free = !v.holder && at <= 0 && (at === 0 || v.queue.length === 0) && (v.lastCheck === undefined || v.lastCheck.status === 'idle')
  // 协调者还没决定时，空闲也要等
  if (asking !== undefined) return item(`${mutexWaiterText(v, project, t.id)}；${asking}`)
  // 空闲时待派单的任务只差一个空闲 worker；挂起的由 app 授予后自动继续
  if (free && t.status === 'todo') return undefined
  if (at < 0 && !v.holder && v.queue.length > 0) return item(`等${v.name}：前面还有 ${v.queue.length} 个`)
  return item(mutexWaiterText(v, project, t.id), free ? 'auto' : 'never')
}

function conditionItem(id: string, snap: ResourceSnapshot): WaitItem | undefined {
  const v = snap.conditions?.find((x) => x.id === id)
  const item = (text: string, needsUser = false): WaitItem => ({ kind: 'condition', key: `condition:${id}`, text, skip: 'never', ...(needsUser ? { needsUser: true } : {}) })
  if (!v) return item(`声明的条件资源 ${id} 不存在，等 Architect 处理`)
  if (v.script === undefined) return item(`等你批准「${v.name}」的检查脚本`, true)
  if (v.status === 'available') return undefined
  return item(v.status === 'unknown' ? `正在检查「${v.name}」` : `等${v.name}恢复${v.detail ? `（检查脚本输出：${v.detail}）` : ''}`)
}

function resourceItems(t: Task, ctx: WaitContext): WaitItem[] {
  const waited = t.status === 'blocked' ? (t.blockedOn?.resources ?? []) : []
  const { project, resources: snap } = ctx
  if (project === null || snap === null) return waited.map((id) => ({ kind: isMutexId(id) ? 'mutex' : isConditionId(id) ? 'condition' : 'exclusive', key: `resource:${id}`, text: `等资源 ${id}`, skip: 'never' }))
  const queued = (snap.mutexes ?? []).filter((v) => v.queue.some((w) => w.project === project && w.task === t.id)).map((v) => v.id)
  // 联合申请里的互斥资源由独占那一条说明
  const own = activeRequest(snap.requests, project, t.id)
  const joint = new Set(own?.joint && (own.status !== 'running' || own.handback) ? own.joint.mutexes : [])
  const mutexes = [...new Set([...mutexClaims(t.resources), ...waited.filter(isMutexId), ...queued])].filter((id) => !joint.has(id))
  return [
    ...computeItems(t, project, snap, ctx.now),
    ...mutexes.flatMap((id) => mutexItem(id, snap.mutexes?.find((v) => v.id === id), t, project, grantText(grantOf(snap.grants, waiterKey({ project, task: t.id })))) ?? []),
    ...conditionsOfTask(t).flatMap((id) => conditionItem(id, snap) ?? [])
  ]
}

// ---------- 话题与写明的原因 ----------

/** app 因资源挂起时写的原因：由资源状态说明，不算「还要等的事」。 */
export const isResourceReason = (reason: string): boolean => isYieldReason(reason) || reason.startsWith(WINDOW_END_REASON)

function blockedItems(t: Task, ctx: WaitContext): WaitItem[] {
  if (t.status !== 'blocked') return []
  const status = new Map(ctx.discussions.map((d) => [d.id, d.status]))
  const discussions = waitingStatus(t, ctx.tasks, ctx.discussions).pendingDiscussions.map((id): WaitItem => {
    const s = status.get(id)
    const text = s === 'needs-user' ? `等你回答 ${id}` : s === 'closed' ? `${id} 已关闭，等 Architect 处理` : `等 ${id} 定论`
    return { kind: 'discussion', key: `discussion:${id}`, text, skip: 'confirm', ref: id, ...(s === 'needs-user' ? { needsUser: true } : {}) }
  })
  const reason = t.blockedOn?.reason
  const own = reason !== undefined && !isResourceReason(reason) && (t.blockedOn?.resources?.length || waitedRequestIds(t).length === 0)
  return [...discussions, ...(own ? [{ kind: 'reason' as const, key: `reason:${reason}`, text: reason.startsWith('等') ? reason : `等：${reason}`, skip: 'confirm' as const }] : [])]
}

// ---------- 汇总 ----------

const SKIP_RANK: Record<WaitSkip, number> = { never: 1, confirm: 2, direct: 3, auto: 4 }
const rankOf = (i: WaitItem): number => (i.needsUser ? 0 : SKIP_RANK[i.skip])

/** 任务的等待状态；不在等任何条件（待派单，或已经开工 / 收尾）返回 undefined。 */
export function taskWaitOf(t: Task, ctx: WaitContext): TaskWait | undefined {
  if (!isTaskUnstarted(t)) return undefined
  const items = [...readinessItems(t, ctx.tasks, ctx.now, ctx.phases), ...resourceItems(t, ctx), ...blockedItems(t, ctx)]
  if (t.status === 'todo' && ctx.dispatch?.kind === 'quota') items.push({ kind: 'quota', key: 'quota', text: ctx.dispatch.text.replace(/^限额中/, '额度用完'), skip: 'never' })
  if (items.length === 0) {
    if (t.status === 'todo') return undefined
    items.push({ kind: 'resume', key: 'resume', text: '条件已满足，马上恢复', skip: 'auto' })
  }
  items.sort((a, b) => rankOf(a) - rankOf(b))
  const blockers = items.filter((i) => i.skip === 'never')
  return {
    items,
    text: `${items[0].text}${items.length > 1 ? `（共 ${items.length} 件）` : ''}`,
    needsUser: items.some((i) => i.needsUser),
    startNow: blockers.length > 0 ? 'blocked' : items.some((i) => i.skip === 'confirm') ? 'confirm' : items.some((i) => i.skip === 'direct') ? 'direct' : 'none',
    blockers,
    ...(t.status === 'blocked' && t.blockedOn?.note ? { note: t.blockedOn.note } : {})
  }
}

/** 整个看板共用的条件；dispatches 为派单引擎推送的 任务号 → 原因。 */
export interface BoardWaitContext extends Omit<WaitContext, 'dispatch'> {
  dispatches?: Readonly<Record<string, DispatchWait>>
}

/** 按同一份看板与资源状态查任意任务的等待。 */
export const waitLookup =
  ({ dispatches, ...ctx }: BoardWaitContext) =>
  (t: Task): TaskWait | undefined =>
    taskWaitOf(t, { ...ctx, ...(dispatches?.[t.id] ? { dispatch: dispatches[t.id] } : {}) })

/** 待派单任务在排什么队；不是 todo 返回 undefined。条件没满足的先用 {@link taskWaitOf} 判断。 */
export function queueTextOf(t: Pick<Task, 'status'>, dispatch: DispatchWait | undefined): string | undefined {
  if (t.status !== 'todo') return undefined
  return dispatch && (dispatch.kind === 'queue' || dispatch.kind === 'gate') ? dispatch.text : '等待派单'
}
