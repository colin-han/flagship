import type { TaskStatus } from '../../shared/types'
import { occupiesWorker } from '@flagship/board-core'
import type { CostCategory } from '../../shared/cost'
import type { FlagshipEvent } from '../../shared/types'
import { taskFlowStep } from '../../shared/taskFlow'

/** 归集结果：一个任务，或任务以外的类别。 */
export type Attribution = { kind: 'task'; id: string } | { kind: 'category'; category: CostCategory }

/** Architect 在任务相关操作前后多久内的消息计入该任务。 */
export const ARCHITECT_NEAR_MS = 2 * 60_000

interface Window {
  task: string
  start: number
  end: number
  /** worker 窗口：属于该会话；reviewer 窗口：属于 reviewer 角色 */
  session?: string
  role?: string
}

export interface AttributionDeps {
  events: readonly FlagshipEvent[]
  /** 会话名 → 角色 */
  roleOf: (session: string) => string | undefined
  /** 角色是否 infra 组 */
  isInfra: (role: string) => boolean
  /** 不当作任务负责人的操作者（watchdog / app 自身） */
  ignoreActors?: readonly string[]
}


/**
 * 基于 events.jsonl 的任务事件构建归集器：
 * - worker：接受任务（或打回后重新置为 in_progress）到 merge_request / done / cancel 之间，该会话的消息计入任务；
 * - reviewer：merge_requested 到对应 merge_result 之间，reviewer 角色的消息计入任务；
 * - Architect：消息时间点前后 2 分钟内有该会话对某任务的 task_create / task_update，计入该任务，否则计入"需求与架构"；
 * - infra 会话（triage、task-manager 等）计入"调度开销"；其余 worker 窗口外的消息为"未归属"；
 * - 一条消息只归属一个任务；窗口重叠时取最近开始的。
 */
export function buildAttributor(deps: AttributionDeps): (session: string, t: number) => Attribution {
  const ignore = new Set(deps.ignoreActors ?? ['flagship-watchdog', 'flagship'])
  const events = [...deps.events].sort((a, b) => a.seq - b.seq)
  const workerOpen = new Map<string, Window>() // task → 打开中的 worker 窗口
  const reviewOpen = new Map<string, Window>()
  const windows: Window[] = []

  const open = (map: Map<string, Window>, w: Window): void => {
    const prev = map.get(w.task)
    if (prev) prev.end = Math.min(prev.end, w.start)
    map.set(w.task, w)
    windows.push(w)
  }
  const close = (map: Map<string, Window>, task: string, at: number): void => {
    const w = map.get(task)
    if (w) {
      w.end = Math.min(w.end, at)
      map.delete(task)
    }
  }

  for (const e of events) {
    if (!e.ref) continue
    const ts = Date.parse(e.ts)
    if (!Number.isFinite(ts)) continue
    const step = taskFlowStep(e)
    if (step?.kind === 'claim') {
      // worker 确认接受派单（或旧格式的「认领」记录）：从这里开始计入。派单本身是 app 发的，不算 worker 开工
      if (!ignore.has(e.actor)) open(workerOpen, { task: e.ref, start: ts, end: Infinity, session: e.actor })
    } else if (step?.kind === 'status') {
      if (step.to === 'in_progress' && !ignore.has(e.actor) && !workerOpen.has(e.ref)) {
        // 打回后重新置为 in_progress 等情形：没有开着的窗口时才开
        const role = deps.roleOf(e.actor)
        if (role && !deps.isInfra(role)) open(workerOpen, { task: e.ref, start: ts, end: Infinity, session: e.actor })
      } else if (!occupiesWorker({ status: step.to as TaskStatus })) close(workerOpen, e.ref, ts)
    } else if (step?.kind === 'reclaim') {
      // 收回派单：原负责人的窗口结束，之后的消息不再计入
      close(workerOpen, e.ref, ts)
    } else if (e.kind === 'merge_requested') {
      close(workerOpen, e.ref, ts)
      open(reviewOpen, { task: e.ref, start: ts, end: Infinity, role: 'reviewer' })
    } else if (e.kind === 'merge_result') {
      close(reviewOpen, e.ref, ts)
    }
  }

  // Architect 临近规则用到的事件：该会话对任务的创建 / 更新
  const taskOps = events
    .filter((e) => e.ref && (e.kind === 'task_created' || e.kind === 'task_updated'))
    .map((e) => ({ actor: e.actor, task: e.ref as string, t: Date.parse(e.ts) }))
    .filter((e) => Number.isFinite(e.t))

  return (session, t) => {
    const role = deps.roleOf(session)
    let best: Window | undefined
    for (const w of windows) {
      if (t < w.start || t >= w.end) continue
      const mine = w.session !== undefined ? w.session === session : w.role !== undefined && w.role === role
      if (mine && (!best || w.start > best.start)) best = w
    }
    if (best) return { kind: 'task', id: best.task }
    if (role === 'architect') {
      let near: { task: string; d: number } | undefined
      for (const op of taskOps) {
        if (op.actor !== session) continue
        const d = Math.abs(op.t - t)
        if (d <= ARCHITECT_NEAR_MS && (!near || d < near.d)) near = { task: op.task, d }
      }
      return near ? { kind: 'task', id: near.task } : { kind: 'category', category: 'architecture' }
    }
    if (role !== undefined && deps.isInfra(role)) return { kind: 'category', category: 'scheduling' }
    return { kind: 'category', category: 'unattributed' }
  }
}
