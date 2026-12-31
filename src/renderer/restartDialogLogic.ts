import type { Task } from '@shared/types'
import type { SessionRuntime } from '@shared/types'
import { inScope, type RestartScope } from '@shared/restartPlan'
import { isBusyStatus } from '@shared/sessionState'
import { currentTasksOf } from './currentTask'

export interface RestartDialogInfo {
  title: string
  /** 范围内的全部会话（角色名） */
  targets: string[]
  /** 范围内正忙的会话及其当前任务 */
  busy: Array<{ role: string; name: string; task?: string }>
  /** 是否需要让用户在"全部重启 / 只重启空闲的"之间选择 */
  needsChoice: boolean
  /** 范围内有可以直接重启的空闲会话（"只重启空闲的"才有意义） */
  hasIdle: boolean
}

const TITLE: Record<RestartScope['kind'], string> = { all: '重启全部会话', group: '重启本组会话', stale: '重启提示词已更新的会话' }

/** 确认框的数据：范围内的会话、其中正忙的（带当前任务，与关窗确认框一致）。 */
export function restartDialogInfo(sessions: readonly SessionRuntime[], tasks: readonly Task[], scope: RestartScope): RestartDialogInfo {
  const targets = sessions.filter((s) => inScope({ role: s.role, name: s.name, status: s.status, promptStale: s.promptStale }, scope))
  const busy = targets
    .filter((s) => isBusyStatus(s.status))
    .map((s) => {
      const t = currentTasksOf(tasks, s.name)[0]
      return { role: s.role, name: s.name, ...(t ? { task: `${t.id} ${t.title}` } : {}) }
    })
  return {
    title: TITLE[scope.kind],
    targets: targets.map((s) => s.role),
    busy,
    needsChoice: busy.length > 0,
    hasIdle: busy.length < targets.length
  }
}

/** 进度文案：正在重启 3/5：worker-1。 */
export function progressText(p: { active: boolean; total: number; done: number; current?: string }): string | null {
  if (!p.active) return null
  return `正在重启 ${Math.min(p.done + 1, p.total)}/${p.total}${p.current ? `：${p.current}` : ''}`
}
