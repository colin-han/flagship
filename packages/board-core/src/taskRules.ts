import type { BoardTask as Task, Discussion, TaskStatus } from './types'
import type { DepInfo } from './dependencies'
import { hasWaitCondition, waitingFor, waitingStatus } from './blocked'

// 任务的状态迁移与字段校验规则（D-108 M0，自 Flagship 的 BoardStore 抽出）。

/** 状态迁移表：key 为当前状态，值为允许迁往的状态。merged → released 只由宿主根据 git 事实触发，task_update 不接受 released。 */
export const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  todo: ['blocked', 'cancelled'],
  in_progress: ['review', 'done', 'cancelled', 'todo', 'blocked'],
  review: ['merged', 'rejected', 'cancelled'],
  rejected: ['in_progress', 'review', 'cancelled', 'todo', 'blocked'],
  blocked: ['todo', 'cancelled'],
  // merged → released 只由 app 根据 git 事实触发（markReleased）；MCP 的 task_update 不接受 released
  merged: ['released'],
  released: [],
  done: [],
  cancelled: []
}

/**
 * 只有 app 能做的迁移（在上表之外）：派单、父任务停止验收退回等待、子任务解决完主工作分支冲突接着做。
 * 会话经 task_update 不能走这些。
 */
export const APP_TRANSITIONS: Readonly<Partial<Record<TaskStatus, readonly TaskStatus[]>>> = {
  todo: ['in_progress'],
  review: ['todo', 'in_progress']
}

export class InvalidTransitionError extends Error {
  constructor(
    public readonly id: string,
    public readonly from: TaskStatus,
    public readonly to: TaskStatus,
    message?: string
  ) {
    super(message ?? `任务 ${id} 不能从状态 ${from} 迁移到 ${to}`)
    this.name = 'InvalidTransitionError'
  }
}

/**
 * 校验一次状态迁移（状态不变时不校验）：不在迁移表里抛 InvalidTransitionError；
 * 进入过 review（reviewed）的任务不能直接标为 done（有代码改动的任务应走合并）。
 */
export function assertTransition(task: Pick<Task, 'id' | 'status' | 'reviewed'>, to: TaskStatus, by?: 'app'): void {
  if (to === task.status) return
  if (!ALLOWED_TRANSITIONS[task.status].includes(to) && !(by === 'app' && APP_TRANSITIONS[task.status]?.includes(to))) throw new InvalidTransitionError(task.id, task.status, to)
  if (to === 'done' && task.reviewed) throw new Error(`任务 ${task.id} 已提交过合并请求，有代码改动的任务请走 merge_request，不能直接标为 done`)
}

/** 挂起（blocked）必须至少有一项等待条件（前置任务 / 话题 / 原因），否则抛错。 */
export function assertBlockedCondition(id: string, deps: readonly string[], waitFor: { discussions?: readonly string[]; resources?: readonly string[]; reason?: string; note?: string }): void {
  if (!hasWaitCondition({ tasks: [...deps], discussions: [...(waitFor.discussions ?? [])], resources: waitFor.resources, reason: waitFor.reason })) {
    if (waitFor.note) throw new Error(`挂起任务 ${id} 只写了说明（waitFor.note），app 没法判断什么时候恢复：补上前置任务（dependsOn）、话题（waitFor.discussions）或资源（waitFor.resources）；确实有 app 判断不了的事就改写成 waitFor.reason`)
    throw new Error(`挂起任务 ${id} 必须说明等什么：前置任务（dependsOn）、待拍板的话题（waitFor.discussions）、等待的独占申请或互斥资源（waitFor.resources）或原因（waitFor.reason）至少一项`)
  }
}

/** 释放（in_progress / rejected → todo）必须附原因；返回去掉首尾空白的原因。 */
export function requireReleaseReason(id: string, note: string | undefined): string {
  const reason = note?.trim()
  if (!reason) throw new Error(`释放任务 ${id}（退回 todo）必须附原因 note，如“用户要求 18:00 后再做”`)
  return reason
}

/** 解析 notBefore：空字符串 = 不设 / 清除（返回 undefined）；合法 ISO 时间返回规范化的 ISO；否则抛错。 */
export function parseNotBefore(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) throw new Error(`notBefore 不是合法的 ISO 时间：${raw}`)
  return new Date(ms).toISOString()
}

/** 目标日期规范化：YYYY-MM-DD。 */
export function normalizeTargetDate(raw: string): string {
  const s = raw.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s))) throw new Error(`目标日期必须是 YYYY-MM-DD：${raw}`)
  return s
}

/** 挂起条件的一句话描述（进展记录 / 错误文案用）。 */
/** 等待的资源：XR-n 是本机独占申请，MX-n 是互斥资源 */
function resourcesText(ids: readonly string[]): string {
  const mutex = ids.filter((id) => id.startsWith('MX-'))
  const requests = ids.filter((id) => !id.startsWith('MX-'))
  return [requests.length ? `独占申请 ${requests.join('、')}` : '', mutex.length ? `互斥资源 ${mutex.join('、')}` : ''].filter(Boolean).join('；')
}

export function waitingText(t: Pick<Task, 'dependsOn' | 'blockedOn'> & Partial<Pick<Task, 'parentId'>>, ctx?: { tasks: readonly DepInfo[]; discussions: readonly Pick<Discussion, 'id' | 'status'>[] }): string {
  const w = ctx ? { tasks: waitingStatus(t, ctx.tasks, ctx.discussions).pendingTasks, discussions: waitingStatus(t, ctx.tasks, ctx.discussions).pendingDiscussions, resources: t.blockedOn?.resources ?? [], reason: t.blockedOn?.reason } : waitingFor(t)
  return [w.tasks.length ? `任务 ${w.tasks.join('、')}` : '', w.discussions.length ? `话题 ${w.discussions.join('、')}` : '', resourcesText(w.resources), w.reason ?? ''].filter(Boolean).join('；')
}

/** 由标题生成文件名 / 分支名用的 slug：小写字母数字与 `-`，最长 40；全是非 ASCII 时为 `item`。 */
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
  return slug.replace(/^-+|-+$/g, '') === '' ? 'item' : slug
}

