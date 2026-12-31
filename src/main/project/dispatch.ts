import type { Phase, SessionRuntime, SessionStatus, Task, WorkerDisabled } from '../../shared/types'
import { compareForDispatch, DEFAULT_RUN_MODE, modeRangesText, RUN_MODE_LABEL, notReadyReason, OCCUPYING, tierLevels, type RunMode, type WorkerTier } from '../../shared/dispatchRules'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

export { OCCUPYING }

/** 派单后多久没确认（task_claim / 第一次更新）就收回改派（D-32）。 */
export const DISPATCH_CONFIRM_MS = 2 * 60_000

/** 被收回任务的 worker 暂不接单的时长：交给会话拉起机制（TK-193）处理期间不再派给它。 */
export const UNAVAILABLE_MS = 10 * 60_000

export interface DispatchWorker {
  name: string
}

export interface IdleWorker extends DispatchWorker {
  /** 会话休眠中：派单时由 app 唤醒并通知 */
  dormant?: boolean
}

/** 闲置 worker：会话 idle（或休眠：派单时自动唤醒），且名下没有 in_progress / rejected 任务。 */
export function idleWorkers(
  workers: readonly DispatchWorker[],
  sessions: readonly SessionRuntime[],
  tasks: readonly Task[],
  /** 版本落后、正等待在任务边界重启的 worker 暂不接新任务（TK-107）；自动重启关闭时不应跳过（否则永远派不出去） */
  skipStale = false
): IdleWorker[] {
  const status = new Map(sessions.map((s) => [s.name, s.status]))
  const stale = new Set(sessions.filter((s) => s.promptStale).map((s) => s.name))
  // 等待网络确认的会话（TK-333）不派单：它们在确认前不会启动
  const held = new Set(sessions.filter((s) => s.networkHold !== undefined).map((s) => s.name))
  const busyOwners = new Set(tasks.filter((t) => OCCUPYING.has(t.status) && t.assignee).map((t) => t.assignee as string))
  return workers
    .filter((w) => (status.get(w.name) === 'idle' || status.get(w.name) === 'dormant') && !busyOwners.has(w.name) && !held.has(w.name) && !(skipStale && stale.has(w.name)))
    .map((w) => (status.get(w.name) === 'dormant' ? { ...w, dormant: true } : w))
}

/** 可派任务（todo，依赖满足、过了 notBefore、在每天时段内、阶段允许——P0 例外），按优先级 → 创建时间排序（实际由谁挑哪个见 planDispatch 的档位偏好，D-40）。 */
export function pendingTasks(tasks: readonly Task[], now: number = Date.now(), phases?: readonly Pick<Phase, 'id' | 'status'>[]): Task[] {
  return tasks.filter((t) => t.status === 'todo' && !t.selfAssigned && notReadyReason(t, tasks, now, phases) === undefined).sort(compareForDispatch)
}

/** 临时禁用的展示文案（TK-215）：已禁用 + 恢复时间 + 原因。 */
export function disabledText(d: WorkerDisabled): string {
  return `已禁用：不接受派单，手上任务做完后下线；${d.until ? `${d.until} 自动恢复` : '手动启用前一直禁用'}${d.reason ? `；原因：${d.reason}` : ''}`
}

export interface WorkerInfo extends DispatchWorker {
  /** 对外标签 `W-n（显示名）`（D-56）；缺省用会话名 */
  label?: string
  disabled?: WorkerDisabled
  model: string
  status: SessionStatus
  tier: WorkerTier
}

/** worker_list 的输出：每个 worker 的 W-n（显示名）、会话名、模型、档位、状态、名下未完成任务、是否闲置。 */
export function workerListText(workers: readonly WorkerInfo[], sessions: readonly SessionRuntime[], tasks: readonly Task[], autoRestartStale = true, mode?: RunMode): string {
  if (workers.length === 0) return '（项目中还没有 worker）'
  const idle = new Set(idleWorkers(workers.filter((w) => !w.disabled), sessions, tasks, autoRestartStale).map((w) => w.name))
  const stale = new Set(sessions.filter((s) => s.promptStale).map((s) => s.name))
  const unfinished: ReadonlySet<Task['status']> = new Set(['in_progress', 'review', 'rejected'])
  const header = `运行模式：${RUN_MODE_LABEL[mode ?? DEFAULT_RUN_MODE]}（${modeRangesText(mode)}）；各档位可做级别随模式变化\n\n`
  return header + workers
    .map((w) => {
      const own = tasks.filter((t) => t.assignee === w.name && unfinished.has(t.status)).map((t) => `${t.id}[${t.status}]`)
      return [
        w.label ? `### ${w.label}` : `### ${w.name}`,
        ...(w.label ? [`- 会话名（SendMessage 用）：\`${w.name}\``] : []),
        `- 模型：${w.model}`,
        `- 档位：${w.tier}（可做 ${tierLevels(w.tier, mode).join('、')} 级）`,
        ...(w.disabled ? [`- 禁用：${disabledText(w.disabled)}`] : []),
        `- 状态：${w.status}${w.status === 'dormant' ? '（休眠：空闲被回收，可派单，派单时自动唤醒）' : ''}${stale.has(w.name) ? '（待重启：配置 / 提示词 / 工具定义已更新，任务完成后自动重启，期间不派新任务）' : ''}`,
        `- 闲置：${idle.has(w.name) ? '是' : '否'}`,
        `- 名下未完成任务：${own.length > 0 ? own.join('、') : '（无）'}`
      ].join('\n')
    })
    .join('\n\n')
}

/** 派单通知（D-32）：app 派单后注入被派的 worker（它休眠时随注入唤醒）；worker 用 task_claim 确认接受，2 分钟内没动静会被收回改派。 */
export function assignedMessage(taskId: string): string {
  return `${FLAGSHIP_EVENT} ${taskId} 已派给你，请 task_claim 确认接受并开工（2 分钟内没有确认会被收回、改派给别人）`
}

/** 每天时段结束时注入给负责人的事件（TK-103）。 */
export function scheduleEndMessage(taskId: string, window: string): string {
  return `${FLAGSHIP_EVENT} ${taskId} 的每天时段已结束（${window}）：请在 5 分钟内找安全停点，终止压测 / 长时间运行的测试（确认 yes 等进程已清理），把进度提交到任务分支，然后 task_update(status="todo") 释放（app 会在下一个窗口自动再派）。`
}
