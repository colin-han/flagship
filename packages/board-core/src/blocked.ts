import type { Discussion, BoardTask as Task } from './types'
import { unmergedToMain } from './mainTasks'
import { dependencyState, DEPENDENCY_DONE, type DepInfo } from './dependencies'

/** 挂起（blocked，TK-159）的"等什么"：前置任务沿用 dependsOn；讨论号与自由文本原因存在 blockedOn。 */
export interface WaitingFor {
  tasks: string[]
  discussions: string[]
  /** 等待的独占申请 XR-n（TK-509）或互斥资源 MX-n（TK-544）；由资源锁管理器在授锁时解除，不参与依赖 / 讨论的自动解除 */
  resources: string[]
  reason?: string
}

export const waitingFor = (t: Pick<Task, 'dependsOn' | 'blockedOn'>): WaitingFor => ({
  tasks: t.dependsOn ?? [],
  discussions: t.blockedOn?.discussions ?? [],
  resources: t.blockedOn?.resources ?? [],
  ...(t.blockedOn?.reason ? { reason: t.blockedOn.reason } : {})
})

/** 挂起条件的逐条满足情况（实时计算，不改存储）。 */
export interface WaitingStatus {
  /** 仍在等的前置任务（含已取消 / 不存在的） */
  pendingTasks: string[]
  doneTasks: string[]
  pendingDiscussions: string[]
  doneDiscussions: string[]
  reason?: string
}

export function waitingStatus(t: Pick<Task, 'dependsOn' | 'blockedOn'> & Partial<Pick<Task, 'parentId'>>, tasks: readonly DepInfo[], discussions: readonly Pick<Discussion, 'id' | 'status'>[]): WaitingStatus {
  const w = waitingFor(t)
  const dep = dependencyState(t, tasks)
  const dStatus = new Map(discussions.map((d) => [d.id, d.status]))
  const unmet = new Set([...dep.unmet, ...dep.cancelled])
  return {
    pendingTasks: w.tasks.filter((id) => unmet.has(id)),
    doneTasks: w.tasks.filter((id) => !unmet.has(id)),
    pendingDiscussions: w.discussions.filter((d) => dStatus.get(d) !== 'settled'),
    doneDiscussions: w.discussions.filter((d) => dStatus.get(d) === 'settled'),
    ...(w.reason ? { reason: w.reason } : {})
  }
}

/** 挂起条件是否至少有一项（前置任务 / 讨论 / 原因）。 */
export const hasWaitCondition = (w: Pick<WaitingFor, 'tasks' | 'discussions' | 'reason'> & { resources?: readonly string[] }): boolean => w.tasks.length > 0 || w.discussions.length > 0 || (w.resources?.length ?? 0) > 0 || !!w.reason?.trim()

/** 列表 / 详情里的"等什么"文案：⛓ TK-x、💬 D-n、原因摘要。 */
export function waitingLabel(t: Pick<Task, 'dependsOn' | 'blockedOn'> & Partial<Pick<Task, 'parentId'>>, max = 40, ctx?: { tasks: readonly DepInfo[]; discussions: readonly Pick<Discussion, 'id' | 'status'>[] }): string {
  const w: WaitingFor = ctx ? { tasks: waitingStatus(t, ctx.tasks, ctx.discussions).pendingTasks, discussions: waitingStatus(t, ctx.tasks, ctx.discussions).pendingDiscussions, resources: t.blockedOn?.resources ?? [], ...(t.blockedOn?.reason ? { reason: t.blockedOn.reason } : {}) } : waitingFor(t)
  const parts: string[] = []
  if (w.tasks.length > 0) parts.push(`⛓ ${w.tasks.join(', ')}`)
  if (w.discussions.length > 0) parts.push(`💬 ${w.discussions.join(', ')}`)
  if (w.resources.length > 0) parts.push(`🔒 ${w.resources.join(', ')}`)
  if (w.reason) parts.push(w.reason.length > max ? `${w.reason.slice(0, max)}…` : w.reason)
  return parts.join('；')
}

/** 带原因的挂起在依赖 / 讨论都满足后，"仍在等原因"的说明只追加一次；记在 blockedOn.noted 里的记号（D-150）。 */
export const REASON_NOTED = 'reason'

export interface BlockedAction {
  id: string
  to: 'blocked' | 'todo' | 'note'
  /** to='note'（部分满足，仍保持 blocked）：本次新提示过的条件号，写入 blockedOn.noted 防止重复记录 */
  noted?: string[]
  /** 写进进展记录的说明 */
  note: string
}

/** 恢复时把挂起说明带进进展记录 */
export const noteSuffix = (t: Pick<Task, 'blockedOn'>): string => (t.blockedOn?.note ? `；挂起时的说明：${t.blockedOn.note}` : '')

/**
 * 自动挂起 / 解除的计划（纯函数）：
 * - todo 且 dependsOn 中有未完成（非 cancelled）的任务 → 自动挂起；
 * - blocked 且有可检查条件（dependsOn 或讨论）、全部满足（依赖都已 merged / released / done，关联讨论都已 settled）→ 解除回 todo；
 *   但带了 reason 的挂起（D-150）条件满足也不解除，只追加一次"仍在等：<reason>"，需人工 task_update(status="todo") 解除；
 * - 没有任何等待条件的（如 dependsOn 被清空）→ 解除；只有 reason 的不自动解除；依赖被取消（cancelled）的不自动解除，交 task-manager 上报 architect 裁决。
 */
export function planBlockedReconcile(tasks: readonly Task[], discussions: readonly Pick<Discussion, 'id' | 'status'>[]): BlockedAction[] {
  const dStatus = new Map(discussions.map((d) => [d.id, d.status]))
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const mergedVerb = (id: string): string => {
    const x = byId.get(id)
    if (x && unmergedToMain(x, tasks)) return '已合入主任务'
    return x?.status === 'merged' ? '已合并' : '已完成'
  }
  const out: BlockedAction[] = []
  for (const t of tasks) {
    if (t.status === 'todo' && t.dependsOn?.length) {
      const dep = dependencyState(t, tasks)
      if (dep.unmet.length > 0 && dep.cancelled.length === 0) out.push({ id: t.id, to: 'blocked', note: `自动挂起：依赖 ${dep.unmet.join('、')} 尚未完成` })
      continue
    }
    if (t.status !== 'blocked') continue
    const w = waitingFor(t)
    if (!hasWaitCondition(w)) {
      out.push({ id: t.id, to: 'todo', note: `挂起解除：已没有任何等待条件（依赖已清除）${noteSuffix(t)}` }) // 如把 dependsOn 清空
      continue
    }
    if (w.tasks.length === 0 && w.discussions.length === 0) continue // 只有原因 / 只等资源：人工解除，或由资源锁管理器在授锁时解除（TK-509）
    if (w.resources.length > 0 && dependencyState(t, tasks).satisfied && w.discussions.every((d) => dStatus.get(d) === 'settled')) continue // 依赖 / 讨论都满足了，仍在等独占资源：交给资源锁管理器
    const dep = dependencyState(t, tasks)
    if (!dep.satisfied || w.discussions.some((d) => dStatus.get(d) !== 'settled')) {
      // 部分满足：保持 blocked（含已取消的依赖也不自动解除），对新满足的条件追加一条说明（TK-283）
      const st = waitingStatus(t, tasks, discussions)
      const noted = new Set(t.blockedOn?.noted ?? [])
      const fresh = [...st.doneTasks, ...st.doneDiscussions].filter((id) => !noted.has(id))
      if (fresh.length > 0) {
        const still = [...st.pendingTasks, ...st.pendingDiscussions]
        const verb = (id: string): string => (id.startsWith('D-') ? '已定论' : mergedVerb(id))
        out.push({ id: t.id, to: 'note', noted: fresh, note: `${fresh.map((id) => `${id} ${verb(id)}`).join('；')}；仍在等 ${still.join('、')}` })
      }
      continue
    }
    if (w.reason) {
      // 带原因的挂起：依赖 / 讨论都已满足，但原因表示还在等其他条件，不自动解除，只提示一次
      if (!(t.blockedOn?.noted ?? []).includes(REASON_NOTED)) out.push({ id: t.id, to: 'note', noted: [REASON_NOTED], note: `依赖 / 讨论已满足，仍在等：${w.reason}` })
      continue
    }
    const done = w.tasks.map((id) => `${id} ${mergedVerb(id)}`)
    const settled = w.discussions.map((d) => `${d} 已定论`)
    out.push({ id: t.id, to: 'todo', note: `挂起解除：${[...done, ...settled].join(' / ')}${noteSuffix(t)}` })
  }
  return out
}

export { DEPENDENCY_DONE }
