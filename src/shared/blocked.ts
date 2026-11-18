import type { Discussion, Task } from './types'
import { dependencyState, DEPENDENCY_DONE } from './dependencies'

/** 挂起（blocked，TK-159）的"等什么"：前置任务沿用 dependsOn；讨论号与自由文本原因存在 blockedOn。 */
export interface WaitingFor {
  tasks: string[]
  discussions: string[]
  reason?: string
}

export const waitingFor = (t: Pick<Task, 'dependsOn' | 'blockedOn'>): WaitingFor => ({
  tasks: t.dependsOn ?? [],
  discussions: t.blockedOn?.discussions ?? [],
  ...(t.blockedOn?.reason ? { reason: t.blockedOn.reason } : {})
})

/** 挂起条件是否至少有一项（前置任务 / 讨论 / 原因）。 */
export const hasWaitCondition = (w: WaitingFor): boolean => w.tasks.length > 0 || w.discussions.length > 0 || !!w.reason?.trim()

/** 列表 / 详情里的"等什么"文案：⛓ TK-x、💬 D-n、原因摘要。 */
export function waitingLabel(t: Pick<Task, 'dependsOn' | 'blockedOn'>, max = 40): string {
  const w = waitingFor(t)
  const parts: string[] = []
  if (w.tasks.length > 0) parts.push(`⛓ ${w.tasks.join(', ')}`)
  if (w.discussions.length > 0) parts.push(`💬 ${w.discussions.join(', ')}`)
  if (w.reason) parts.push(w.reason.length > max ? `${w.reason.slice(0, max)}…` : w.reason)
  return parts.join('；')
}

export interface BlockedAction {
  id: string
  to: 'blocked' | 'todo'
  /** 写进进展记录的说明 */
  note: string
}

/**
 * 自动挂起 / 解除的计划（纯函数）：
 * - todo 且 dependsOn 中有未完成（非 cancelled）的任务 → 自动挂起；
 * - blocked 且有可检查条件（dependsOn 或讨论）、全部满足（依赖都已 merged / released / done，关联讨论都已 settled）→ 解除回 todo；
 * - 没有任何等待条件的（如 dependsOn 被清空）→ 解除；只有 reason 的不自动解除；依赖被取消（cancelled）的不自动解除，交 task-manager 上报 architect 裁决。
 */
export function planBlockedReconcile(tasks: readonly Task[], discussions: readonly Pick<Discussion, 'id' | 'status'>[]): BlockedAction[] {
  const dStatus = new Map(discussions.map((d) => [d.id, d.status]))
  const byId = new Map(tasks.map((t) => [t.id, t]))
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
      out.push({ id: t.id, to: 'todo', note: '挂起解除：已没有任何等待条件（依赖已清除）' }) // 如把 dependsOn 清空
      continue
    }
    if (w.tasks.length === 0 && w.discussions.length === 0) continue // 只有原因：人工解除
    const dep = dependencyState(t, tasks)
    if (!dep.satisfied) continue // 含已取消的依赖：不自动解除
    if (w.discussions.some((d) => dStatus.get(d) !== 'settled')) continue
    const done = w.tasks.map((id) => `${id} 已${byId.get(id)?.status === 'merged' ? '合并' : '完成'}`)
    const settled = w.discussions.map((d) => `${d} 已定论`)
    out.push({ id: t.id, to: 'todo', note: `挂起解除：${[...done, ...settled].join(' / ')}` })
  }
  return out
}

export { DEPENDENCY_DONE }
