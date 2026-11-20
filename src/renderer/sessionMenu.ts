import type { SessionRuntime, Task } from '@shared/types'

export type SessionMenuAction = 'start' | 'stop' | 'restart' | 'restart-fresh' | 'memory' | 'config' | 'disable' | 'enable'

export interface SessionMenuItem {
  action: SessionMenuAction
  label: string
  /** 危险操作（停止）：样式警示，并放在分隔线之后，避免误点 */
  danger?: boolean
  /** 前面画分隔线 */
  separator?: boolean
}

/** 会话是否在运行（可停止 / 重启）：离线、失败与休眠的会话只能启动（休眠的有活时会自动唤醒）。 */
export const isRunning = (s: Pick<SessionRuntime, 'status'>): boolean => s.status !== 'offline' && s.status !== 'failed' && s.status !== 'dormant'

/**
 * 行尾 ⋯ 菜单与右键菜单的条目：运行中 → 重启、Memory、配置、（分隔线）停止；
 * 未运行 → 启动、重启、Memory、配置。"停止"最危险，放最后并与其他条目隔开。
 */
/** 会话菜单里打开 WorkerDetail 的条目名（含模型 / 档位 / context 上限 / 删除，按角色显示适用部分）。 */
export const DETAIL_CONFIG_LABEL = '详情 / 配置…'

export function sessionMenuItems(s: Pick<SessionRuntime, 'status'>, worker?: { disabled: boolean }): SessionMenuItem[] {
  const items = baseMenuItems(s)
  if (!worker) return items
  // worker 多一项"临时禁用 / 启用"（TK-215），放在配置之后、停止之前
  const extra: SessionMenuItem = worker.disabled ? { action: 'enable', label: '启用（结束临时禁用）' } : { action: 'disable', label: '临时禁用…' }
  const at = items.findIndex((i) => i.action === 'config') + 1
  return [...items.slice(0, at), extra, ...items.slice(at)]
}

function baseMenuItems(s: Pick<SessionRuntime, 'status'>): SessionMenuItem[] {
  if (isRunning(s)) {
    return [
      { action: 'restart', label: '重启' },
      { action: 'restart-fresh', label: '以新会话重启…' },
      { action: 'memory', label: '查看 / 编辑 Memory' },
      { action: 'config', label: DETAIL_CONFIG_LABEL },
      { action: 'stop', label: '停止', danger: true, separator: true }
    ]
  }
  return [
    { action: 'start', label: '启动' },
    { action: 'restart', label: '重启' },
    { action: 'restart-fresh', label: '以新会话重启…' },
    { action: 'memory', label: '查看 / 编辑 Memory' },
    { action: 'config', label: DETAIL_CONFIG_LABEL }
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
  const own = tasks.filter((t) => t.assignee === sessionName && (t.status === 'in_progress' || t.status === 'rejected')).map((t) => t.id)
  const base = `以新会话重启 ${sessionName}？会丢弃该会话的对话历史，从头开始；名下进行中的任务会通过恢复流程（task_list / task_get）接续。`
  return own.length > 0 ? `${base}\n\n名下进行中的任务：${own.join('、')}` : base
}
