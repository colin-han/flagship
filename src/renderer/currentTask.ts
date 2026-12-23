import type { SessionRuntime, Task, TaskStatus } from '@shared/types'
import { TASK_STATUS_LABEL } from './components/labels'
import { isRejectionAlert } from './attention'
import { displayStatus } from './taskDisplay'
import { formatWindow } from '@shared/schedule'

/** 算"当前任务"的状态及优先级（小的优先）：执行中 > 被打回 > 待合并。 */
const RANK: Partial<Record<TaskStatus, number>> = { in_progress: 0, rejected: 1, review: 2 }

/**
 * 某会话当前正在处理的任务：assignee 为该会话名，且状态为 in_progress / rejected / claimed / review。
 * 按状态优先级排序，同级取最近更新的（再按任务号保证稳定）。不修改入参。
 */
export function currentTasksOf(tasks: readonly Task[], sessionName: string): Task[] {
  return tasks
    .filter((t) => t.assignee === sessionName && RANK[t.status] !== undefined)
    .sort((a, b) => (RANK[a.status] as number) - (RANK[b.status] as number) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
}

export interface TaskChip {
  /** 标签文字：`TK-46`、`TK-46 待合并`，多个任务时追加 ` +N` */
  text: string
  /** 样式：in_progress 普通 / rejected 灰色（中性）/ rejected-alert 橙色（连续打回多次或久未处理）/ review 淡色 */
  tone: 'active' | 'rejected' | 'rejected-alert' | 'review'
  /** 点击打开的任务 */
  taskId: string
  /** 悬停提示：全部当前任务的任务号、状态与标题 */
  title: string
}

/**
 * reviewer 行上的合并标签（TK-434）：只显示巡检已确定的正在合并的任务（`merging.taskId`）；没有任务号时不显示，不按任务列表猜。
 * 悬停显示任务号、标题与"合并中 N 分钟"。
 */
export function mergingChipOf(tasks: readonly Task[], session: Pick<SessionRuntime, 'merging'>): TaskChip | undefined {
  const taskId = session.merging?.taskId
  if (!taskId || !session.merging) return undefined
  const task = tasks.find((t) => t.id === taskId)
  // 巡检一分钟一次：任务已经离开 review 时立即不显示，不等下一轮
  if (session.merging.kind !== 'stress' && task && task.status !== 'review') return undefined
  const title = task?.title
  if (session.merging.kind === 'stress') {
    // 压力段（TK-438）：标签显示覆盖的第一个任务 +N，悬停列出全部覆盖的任务
    const ids = session.merging.taskIds ?? [taskId]
    return {
      text: `压力段 ${taskId}${ids.length > 1 ? ` +${ids.length - 1}` : ''}`,
      tone: 'active',
      taskId,
      title: [`压力段覆盖：${ids.join('、')}`, `已跑 ${session.merging.minutes} 分钟`].join('\n')
    }
  }
  return {
    text: `${taskId} 合并中`,
    tone: 'active',
    taskId,
    title: [title ? `${taskId} · ${title}` : taskId, `合并中 ${session.merging.minutes} 分钟`].join('\n')
  }
}

/** worker 行上的当前任务标签；没有当前任务返回 undefined。 */
export function taskChipOf(
  tasks: readonly Task[],
  session: Pick<SessionRuntime, 'name'>,
  sessions: readonly Pick<SessionRuntime, 'name' | 'status'>[],
  now: number = Date.now()
): TaskChip | undefined {
  const current = currentTasksOf(tasks, session.name)
  const first = current[0]
  if (!first) return undefined
  const shown = displayStatus(first) // 历史 claimed 且负责人在忙：按"执行中"显示
  const tone = shown === 'rejected' ? (isRejectionAlert(first, now) ? 'rejected-alert' : 'rejected') : shown === 'review' ? 'review' : 'active'
  const base = `${shown === 'review' ? `${first.id} 待合并` : first.id}${first.schedule ? ' ⏰' : ''}`
  return {
    text: current.length > 1 ? `${base} +${current.length - 1}` : base,
    tone,
    taskId: first.id,
    title: current.map((t) => `${t.id} ${TASK_STATUS_LABEL[displayStatus(t)]} · ${t.title}${t.schedule ? `（⏰ ${formatWindow(t.schedule)}）` : ''}`).join('\n')
  }
}
