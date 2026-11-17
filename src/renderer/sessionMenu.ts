import type { SessionRuntime } from '@shared/types'

export type SessionMenuAction = 'start' | 'stop' | 'restart' | 'memory' | 'config'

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
export function sessionMenuItems(s: Pick<SessionRuntime, 'status'>): SessionMenuItem[] {
  if (isRunning(s)) {
    return [
      { action: 'restart', label: '重启' },
      { action: 'memory', label: '查看 / 编辑 Memory' },
      { action: 'config', label: '配置（模型 / context 上限）' },
      { action: 'stop', label: '停止', danger: true, separator: true }
    ]
  }
  return [
    { action: 'start', label: '启动' },
    { action: 'restart', label: '重启' },
    { action: 'memory', label: '查看 / 编辑 Memory' },
    { action: 'config', label: '配置（模型 / context 上限）' }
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
