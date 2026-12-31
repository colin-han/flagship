import { occupiesWorker } from '@flagship/board-core'
import { isRunningStatus } from '@shared/sessionState'
import type { SessionRuntime, Task } from '@shared/types'

export type SessionMenuAction = 'open' | 'config' | 'start' | 'stop' | 'restart' | 'restart-fresh' | 'disable' | 'enable' | 'delete'

export interface SessionMenuItem {
  action: SessionMenuAction
  label: string
  /** 危险操作（停止 / 删除）：样式警示，并放在分隔线之后，避免误点 */
  danger?: boolean
  /** 前面画分隔线 */
  separator?: boolean
}

/** 会话是否在运行（可停止 / 重启）：离线、失败与休眠的会话只能启动（休眠的有活时会自动唤醒）。 */
export const isRunning = (s: Pick<SessionRuntime, 'status'>): boolean => isRunningStatus(s.status)

/**
 * 行尾 ⋯ 菜单与右键菜单的条目（TK-282，D-52）：按「打开 / 运行 / 危险」三组组织。
 * 打开组：打开会话 · 设置…（唯一配置入口，Memory 并入设置的分区）；
 * 运行组：启动（未运行时）/ 重启 / 以新会话重启…；worker 多一项临时禁用 / 启用；
 * 危险组（分隔线之后）：停止 · 删除…（可删除的 worker）。
 */
export function sessionMenuItems(s: Pick<SessionRuntime, 'status'>, worker?: { disabled: boolean; removable?: boolean }): SessionMenuItem[] {
  const run: SessionMenuItem[] = isRunning(s)
    ? [
        { action: 'restart', label: '重启' },
        { action: 'restart-fresh', label: '以新会话重启…' }
      ]
    : [{ action: 'start', label: '启动' }, { action: 'restart', label: '重启' }, { action: 'restart-fresh', label: '以新会话重启…' }]
  if (worker) run.push(worker.disabled ? { action: 'enable', label: '启用（结束临时禁用）' } : { action: 'disable', label: '临时禁用…' })
  const danger: SessionMenuItem[] = []
  if (isRunning(s)) danger.push({ action: 'stop', label: '停止', danger: true })
  if (worker?.removable) danger.push({ action: 'delete', label: '删除…', danger: true })
  return [
    { action: 'open', label: '打开会话' },
    { action: 'config', label: '设置…' },
    ...run,
    ...(danger.length > 0 ? [{ ...danger[0]!, separator: true }, ...danger.slice(1)] : [])
  ]
}

// ---------- Monitor 菜单（TK-282，D-52） ----------

export type MonitorMenuAction = 'open' | 'config' | 'approve' | 'enable' | 'disable' | 'restart-script' | 'archive'

export interface MonitorMenuItem {
  action: MonitorMenuAction
  label: string
  danger?: boolean
  separator?: boolean
}

/** Monitor 的菜单条目：打开组（打开会话 · 设置…）、运行组（批准… / 启用·停用 / 重启脚本）、危险组（归档…）。 */
export function monitorMenuItems(v: { approved: boolean; enabled: boolean; archived?: boolean }): MonitorMenuItem[] {
  if (v.archived) return [{ action: 'open', label: '打开会话' }, { action: 'config', label: '设置…' }]
  const run: MonitorMenuItem[] = []
  if (!v.approved) run.push({ action: 'approve', label: '批准…' })
  else {
    run.push(v.enabled ? { action: 'disable', label: '停用' } : { action: 'enable', label: '启用' })
    if (v.enabled) run.push({ action: 'restart-script', label: '重启脚本' })
  }
  return [
    { action: 'open', label: '打开会话' },
    { action: 'config', label: '设置…' },
    ...run,
    { action: 'archive', label: '归档…', danger: true, separator: true }
  ]
}

// ---------- scheduler 菜单（TK-282，D-52） ----------

export type SchedulerMenuAction = 'config' | 'run-now' | 'enable' | 'disable' | 'archive'

export interface SchedulerMenuItem {
  action: SchedulerMenuAction
  label: string
  danger?: boolean
  separator?: boolean
}

/** 计划任务的菜单条目：打开组（设置…）、运行组（立即运行 / 启用·停用）、危险组（归档…）。 */
export function schedulerMenuItems(s: { enabled: boolean; archived?: boolean }): SchedulerMenuItem[] {
  if (s.archived) return [{ action: 'config', label: '设置…' }]
  return [
    { action: 'config', label: '设置…' },
    { action: 'run-now', label: '立即运行' },
    s.enabled ? { action: 'disable', label: '停用' } : { action: 'enable', label: '启用' },
    { action: 'archive', label: '归档…', danger: true, separator: true }
  ]
}

/** 把菜单放在 (x, y) 处，但不超出视口（留 margin）。 */
export function clampMenuPosition(
  pos: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8
): { x: number; y: number } {
  const x = Math.max(margin, Math.min(pos.x, viewport.width - size.width - margin))
  const y = Math.max(margin, Math.min(pos.y, viewport.height - size.height - margin))
  return { x, y }
}

/**
 * "以新会话重启"的确认文案（TK-129）：说明会丢弃对话历史；名下有进行中任务（in_progress / rejected）时列出任务号，
 * 提示它们会通过恢复流程（task_list / task_get）接续。
 */
export function freshRestartConfirm(sessionName: string, tasks: readonly Pick<Task, 'id' | 'status' | 'assignee'>[]): string {
  const own = tasks.filter((t) => t.assignee === sessionName && occupiesWorker(t)).map((t) => t.id)
  const base = `以新会话重启 ${sessionName}？会丢弃该会话的对话历史，从头开始；名下进行中的任务会通过恢复流程（task_list / task_get）接续。`
  return own.length > 0 ? `${base}\n\n名下进行中的任务：${own.join('、')}` : base
}
