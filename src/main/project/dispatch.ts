import type { Phase, SessionRuntime, SessionStatus, Task } from '../../shared/types'
import { taskFilterSummary } from '../../shared/roles'
import { dependencyState } from '../../shared/dependencies'
import { isHeldByPhase } from '../../shared/phases'
import { inWindow } from '../../shared/schedule'

/** 兜底间隔：状态不变时，同时存在闲置 worker 与 todo 任务，首次 10 分钟后再提醒一次。 */
export const DISPATCH_FALLBACK_MS = 10 * 60_000

/** 兜底提醒的退避序列（TK-164）：状态不变时第 1、2、3 次兜底之后分别隔 10 / 20 / 40 分钟，之后封顶 60 分钟；状态一变立即注入并重置。 */
export const DISPATCH_BACKOFF_MS: readonly number[] = [DISPATCH_FALLBACK_MS, 20 * 60_000, 40 * 60_000, 60 * 60_000]

/** 已连续兜底注入 repeats 次后，下一次兜底要等多久。 */
export function fallbackIntervalMs(repeats: number): number {
  return DISPATCH_BACKOFF_MS[Math.min(Math.max(0, repeats), DISPATCH_BACKOFF_MS.length - 1)]
}

/** 占用 worker 的任务状态（review 中的不算占用）。 */
export const OCCUPYING: ReadonlySet<Task['status']> = new Set(['in_progress', 'claimed', 'rejected'])

export interface DispatchWorker {
  name: string
  /** 取任务过滤说明（专长），可为空 */
  taskFilter?: string
}

export interface IdleWorker extends DispatchWorker {
  taskFilter?: string
  /** 会话休眠中：派单（task_update 指定执行者）时由 app 唤醒并通知，调度时不唤醒 */
  dormant?: boolean
}

/** 闲置 worker：会话 idle（或休眠：派单时自动唤醒），且名下没有 in_progress / claimed / rejected 任务。 */
export function idleWorkers(
  workers: readonly DispatchWorker[],
  sessions: readonly SessionRuntime[],
  tasks: readonly Task[],
  /** 版本落后、正等待在任务边界重启的 worker 暂不接新任务（TK-107）；自动重启关闭时不应跳过（否则永远派不出去） */
  skipStale = false
): IdleWorker[] {
  const status = new Map(sessions.map((s) => [s.name, s.status]))
  const stale = new Set(sessions.filter((s) => s.promptStale).map((s) => s.name))
  const busyOwners = new Set(tasks.filter((t) => OCCUPYING.has(t.status) && t.assignee).map((t) => t.assignee as string))
  return workers
    .filter((w) => (status.get(w.name) === 'idle' || status.get(w.name) === 'dormant') && !busyOwners.has(w.name) && !(skipStale && stale.has(w.name)))
    .map((w) => (status.get(w.name) === 'dormant' ? { ...w, dormant: true } : w))
}

const PRIORITY_ORDER: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }

/** 待认领任务（todo，已过 notBefore，在执行时段内，且不属于未来阶段——P0 例外），按优先级、再按任务号排序。 */
export function pendingTasks(tasks: readonly Task[], now: number = Date.now(), phases?: readonly Pick<Phase, 'id' | 'status'>[]): Task[] {
  const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
  // 暂停的任务（TK-88）在 notBefore 之前不派
  const due = (t: Task): boolean => (t.notBefore === undefined || !(Date.parse(t.notBefore) > now)) && inWindow(t.schedule, now) // 执行时段（TK-103）：窗口外不派
  // 依赖未满足 / 被取消阻塞的任务不派（TK-127）：上游合并 / 完成后签名变化，自然触发派单
  const ready = (t: Task): boolean => dependencyState(t, tasks).satisfied
  // 属于未来（planned）阶段的任务不派（TK-182），P0 例外；"随时"通道（不指定阶段）的任务照常
  const notHeld = (t: Task): boolean => !isHeldByPhase(t, phases)
  return tasks.filter((t) => t.status === 'todo' && due(t) && ready(t) && notHeld(t)).sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || num(a.id) - num(b.id))
}

/** 状态签名：闲置名单 + 待认领集合（含指定执行者）不变则视为同一状态。 */
export function dispatchSignature(idle: readonly IdleWorker[], todos: readonly Task[]): string {
  return `${idle.map((w) => w.name).sort().join(',')}|${todos.map((t) => `${t.id}:${t.priority}:${t.worker ?? ''}`).sort().join(',')}`
}

export interface DispatchCheck {
  now: number
  signature: string
  /** 上次注入时的签名、时间与该签名下已连续兜底注入的次数（缺省 0）；没有则从未注入 */
  last?: { signature: string; at: number; repeats?: number }
  idleCount: number
  todoCount: number
}

/** 是否注入调度事件：必须同时有闲置 worker 与待认领任务；状态变化立即发，没变化则等兜底间隔。 */
export function shouldDispatch(c: DispatchCheck): boolean {
  if (c.idleCount === 0 || c.todoCount === 0) return false
  if (!c.last || c.last.signature !== c.signature) return true
  return c.now - c.last.at >= fallbackIntervalMs(c.last.repeats ?? 0)
}

/** 调度事件文本（注入 task-manager）：只负责提醒派单并摘要触发原因；task-manager 须先 worker_list / task_list 取实时数据再派。 */
/** repeats > 0 表示这是状态与上次相同的兜底提醒（第 repeats 次），文案里明示，让 task-manager 能派就派、派不出去就静默。 */
export function dispatchMessage(idle: readonly IdleWorker[], todos: readonly Task[], repeats = 0): string {
  const workers = idle.map((w) => `${w.name}（${taskFilterSummary(w.taskFilter) ?? '通用'}${w.dormant ? '；休眠中，派单后由 app 自动唤醒并通知' : ''}）`).join('、')
  const tasks = todos.map((t) => `${t.id} ${t.priority}《${t.title}》${t.worker ? `→ ${t.worker}` : '（未指定）'}${t.dependsOn?.length ? `（⛓ 依赖 ${t.dependsOn.join(', ')} 已满足：须先 task_update 指定执行者，worker 才能认领）` : ''}`).join('；')
  const repeat = repeats > 0 ? `（状态与上次相同（兜底提醒，第 ${repeats} 次）：能派就派；派不出去就直接结束本轮，不要发 message_to_user，也不要重复汇报待用户决定的事项）` : ''
  return `[flagship-event] 调度：请派单${repeat}（先调 worker_list 与 task_list(status="todo") 取实时数据）。触发时闲置 worker：${workers}；待认领任务：${tasks}`
}

export interface WorkerInfo extends DispatchWorker {
  model: string
  status: SessionStatus
}

/** worker_list 的输出：每个 worker 的会话名、模型、状态、取任务范围全文、名下未完成任务、是否闲置。 */
export function workerListText(workers: readonly WorkerInfo[], sessions: readonly SessionRuntime[], tasks: readonly Task[], autoRestartStale = true): string {
  if (workers.length === 0) return '（项目中还没有 worker）'
  const idle = new Set(idleWorkers(workers, sessions, tasks, autoRestartStale).map((w) => w.name))
  const stale = new Set(sessions.filter((s) => s.promptStale).map((s) => s.name))
  const unfinished: ReadonlySet<Task['status']> = new Set(['claimed', 'in_progress', 'review', 'rejected'])
  return workers
    .map((w) => {
      const own = tasks.filter((t) => t.assignee === w.name && unfinished.has(t.status)).map((t) => `${t.id}[${t.status}]`)
      return [
        `### ${w.name}`,
        `- 模型：${w.model}`,
        `- 状态：${w.status}${w.status === 'dormant' ? '（休眠：空闲被回收，可派单，派单时自动唤醒）' : ''}${stale.has(w.name) ? '（待重启：配置 / 提示词 / 工具定义已更新，任务完成后自动重启，期间不派新任务）' : ''}`,
        `- 闲置：${idle.has(w.name) ? '是' : '否'}`,
        `- 名下未完成任务：${own.length > 0 ? own.join('、') : '（无）'}`,
        `- 取任务范围：${w.taskFilter?.trim() ? `\n${w.taskFilter.trim()}` : '通用 worker（无限制）'}`
      ].join('\n')
    })
    .join('\n\n')
}

/** 派单通知（TK-156）：task_update 指定执行者后由 app 注入被派的 worker（它休眠时随注入唤醒），不再依赖 task-manager 的 SendMessage。 */
export function assignedMessage(taskId: string): string {
  return `[flagship-event] ${taskId} 已派给你，请认领`
}

/** 执行时段结束时注入给负责人的事件（TK-103）。 */
export function scheduleEndMessage(taskId: string, window: string): string {
  return `[flagship-event] ${taskId} 的执行时段已结束（${window}）：请在 5 分钟内找安全停点，终止压测 / 长时间运行的测试（确认 yes 等进程已清理），把进度提交到任务分支，然后 task_update(status="todo") 释放（app 会在下一个窗口自动再派）。`
}
