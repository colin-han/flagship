import { isTaskUnstarted } from '@flagship/board-core'
import { setTaskStatus } from '../store/taskStatus'
import type { Task, TaskSchedule } from '../../shared/types'
import type { StartNowResult } from '../../shared/ipc'
import type { ResourceSnapshot } from '../../shared/resources'
import { formatWindow, nextWindowStart } from '../../shared/schedule'
import { taskWaitOf, type DispatchWait, type TaskWait, type WaitItem } from '../../shared/taskWait'
import { formatInTz } from '../scheduler/cron'
import type { BoardStore } from '../store/boardStore'
import { USER } from './constants'

/**
 * 「现在就做」（D-150，docs/requirements/dispatch.md §4.8）：用户要求跳过任务的等待。
 * 一律按提交时的最新状态重新核对：有不能跳过的就不动任务；讨论和写明的原因要用户确认过才跳过。
 */
export interface StartNowDeps {
  board: BoardStore
  project: string
  resources: () => ResourceSnapshot
  /** 派单引擎最近一轮给这个任务的原因（额度用完） */
  dispatch: (taskId: string) => DispatchWait | undefined
  now: () => number
  /** 测试用：核对之后、写入之前 */
  beforeWrite?: () => Promise<void>
}

const signature = (w: TaskWait | undefined): string => JSON.stringify(w?.items.map((i) => [i.key, i.skip]))

function skippedSchedule(schedule: TaskSchedule, now: number): { schedule: TaskSchedule; note: string } | undefined {
  const next = nextWindowStart(schedule, now)
  if (next === undefined) return undefined
  const tz = schedule.tz ? ` ${schedule.tz}` : '（本机时区）'
  return {
    schedule: { ...schedule, skipUntil: new Date(next).toISOString() },
    note: `每天时段 ${formatWindow(schedule)} 保留，只跳过这一次：到 ${formatInTz(new Date(next), schedule.tz)}${tz} 下一个时段开始前都视为在时段内`
  }
}

/** 写进展的说明：接手的 worker 靠它知道不用再等 */
function skipNote(t: Task, skipped: readonly WaitItem[], schedule: string | undefined): string {
  return [
    `用户要求现在就做，跳过了：${skipped.map((i) => i.text).join('；')}`,
    '不要再按之前进展里的等待时间或条件暂停',
    ...(schedule ? [schedule] : []),
    ...(skipped.some((i) => i.kind === 'phase') ? [`阶段 ${t.phase} 不变，只放行这个任务`] : [])
  ].join('。')
}

/** 去掉可以跳过的等待；app 会自己满足的资源留着，由它授予后继续。 */
function applySkip(t: Task, items: readonly WaitItem[], schedule: TaskSchedule | undefined): void {
  const kinds = new Set(items.map((i) => i.kind))
  if (kinds.has('time')) {
    delete t.notBefore
    delete t.pausedReason
  }
  if (schedule) t.schedule = schedule
  if (kinds.has('phase')) t.phaseReleased = t.phase
  if (t.status === 'blocked') {
    const pending = items.filter((i) => i.kind === 'discussion').flatMap((i) => i.ref ?? [])
    // 讨论之后的回复和结论仍要送到任务上
    if (pending.length > 0) t.discussions = [...new Set([...(t.discussions ?? []), ...pending])]
    const keep = (t.blockedOn?.resources ?? []).filter((id) => items.some((i) => i.skip === 'auto' && i.key === `mutex:${id}`))
    if (keep.length > 0) t.blockedOn = { resources: keep }
    else {
      setTaskStatus(t, 'todo', new Date())
    }
  }
  // 用户在等：原负责人忙时直接派给别人，不再为他留 15 分钟
  delete t.unassignedAt
}

/** seen = 用户在提示里看过并确认要跳过的事（WaitItem.key）。 */
export async function startTaskNow(d: StartNowDeps, taskId: string, seen: readonly string[]): Promise<StartNowResult> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [task, tasks, discussions, phases] = await Promise.all([d.board.getTask(taskId), d.board.listTasks(), d.board.listDiscussions(), d.board.listPhases()])
    if (!isTaskUnstarted(task)) throw new Error(`任务 ${taskId} 已经开始执行或收尾，不需要再点`)
    const now = d.now()
    const waitOf = (t: Task, all: readonly Task[]): TaskWait | undefined => taskWaitOf(t, { now, project: d.project, tasks: all, discussions, phases, resources: d.resources(), dispatch: d.dispatch(taskId) })
    const wait = waitOf(task, tasks)
    if (!wait) throw new Error(`任务 ${taskId} 没有在等的条件，正在排队等空闲的 worker`)
    if (wait.startNow === 'blocked') return { status: 'blocked', items: wait.blockers }
    if (wait.startNow === 'none') throw new Error(`任务 ${taskId} 的条件已满足，会自动开始`)
    const confirm = wait.items.filter((i) => i.skip === 'confirm')
    if (confirm.some((i) => !seen.includes(i.key))) return { status: 'confirm', items: confirm }

    await d.beforeWrite?.()
    const skipped = wait.items.filter((i) => i.skip !== 'auto')
    const schedule = task.schedule && skipped.some((i) => i.kind === 'schedule') ? skippedSchedule(task.schedule, now) : undefined
    let applied = false
    await d.board.editTask(taskId, USER, skipNote(task, skipped, schedule?.note), (t, all) => {
      // 核对之后任务、依赖或资源又变了：不写，按新状态重来
      if (t.updatedAt !== task.updatedAt || signature(waitOf(t, all)) !== signature(wait)) return false
      applySkip(t, wait.items, schedule?.schedule)
      applied = true
      return undefined
    })
    if (applied) return { status: 'started' }
  }
  throw new Error(`任务 ${taskId} 一直在变化，请稍后再点「现在就做」`)
}
