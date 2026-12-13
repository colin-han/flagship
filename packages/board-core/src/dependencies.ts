import type { BoardTask as Task, TaskStatus } from './types'

/** 依赖算"已满足"的任务状态：已合并 / 已发布 / 已完成。 */
export const DEPENDENCY_DONE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done'])

export type DepInfo = Pick<Task, 'id' | 'status'>

export interface DependencyState {
  /** 没有依赖，或全部满足 */
  satisfied: boolean
  /** 未满足的依赖（含不存在的），不含已取消的 */
  unmet: string[]
  /** 已取消的依赖：视为阻塞，需 task-manager 上报 architect 裁决 */
  cancelled: string[]
  /** 每个依赖的状态（不存在的为 undefined） */
  items: { id: string; status: TaskStatus | undefined }[]
}

/** 计算一个任务的依赖满足情况。 */
export function dependencyState(task: Pick<Task, 'dependsOn'>, all: readonly DepInfo[]): DependencyState {
  const byId = new Map(all.map((t) => [t.id, t.status]))
  const items = (task.dependsOn ?? []).map((id) => ({ id, status: byId.get(id) }))
  const unmet = items.filter((i) => i.status !== 'cancelled' && !(i.status !== undefined && DEPENDENCY_DONE.has(i.status))).map((i) => i.id)
  const cancelled = items.filter((i) => i.status === 'cancelled').map((i) => i.id)
  return { satisfied: unmet.length === 0 && cancelled.length === 0, unmet, cancelled, items }
}

/** `⛓ 依赖 TK-a, TK-b（未满足 / 已满足）` 的统一文案；没有依赖返回 undefined。 */
export function dependencyLabel(task: Pick<Task, 'dependsOn'>, all: readonly DepInfo[]): string | undefined {
  if (!task.dependsOn?.length) return undefined
  const s = dependencyState(task, all)
  const state = s.cancelled.length > 0 ? `已阻塞：${s.cancelled.join('、')} 已取消` : s.satisfied ? '已满足' : `未满足：等待 ${s.unmet.join('、')}`
  return `⛓ 依赖 ${task.dependsOn.join(', ')}（${state}）`
}

/**
 * 校验设置 dependsOn：去重；引用的任务必须存在；不能依赖自己；不能形成循环。
 * selfId 为 undefined 表示新建任务（还没有 id，不可能被别人依赖，无需查环）。返回规范化后的列表。
 */
export function validateDependsOn(selfId: string | undefined, deps: readonly string[], all: readonly (DepInfo & Pick<Task, 'dependsOn'>)[]): string[] {
  const list = [...new Set(deps.map((d) => d.trim()).filter(Boolean))]
  const byId = new Map(all.map((t) => [t.id, t]))
  for (const d of list) {
    if (d === selfId) throw new Error(`任务 ${selfId} 不能依赖自己`)
    if (!byId.has(d)) throw new Error(`依赖的任务 ${d} 不存在`)
  }
  if (selfId !== undefined) {
    // 从每个依赖出发沿 dependsOn 走，走回 selfId 即成环
    const seen = new Set<string>()
    const stack = [...list]
    while (stack.length > 0) {
      const cur = stack.pop() as string
      if (cur === selfId) throw new Error(`依赖形成循环：${selfId} → ${list.join('、')} … → ${selfId}`)
      if (seen.has(cur)) continue
      seen.add(cur)
      stack.push(...(byId.get(cur)?.dependsOn ?? []))
    }
  }
  return list
}
