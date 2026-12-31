import { isStoppedStatus } from './sessionState'
import type { SessionRuntime } from './types'

/** 项目空闲自动休眠（TK-133）的设置：存在 ProjectConfig.autoHibernate；缺省开启、10 分钟。 */
export interface AutoHibernate {
  enabled?: boolean
  idleMin?: number
}

export const DEFAULT_IDLE_MIN = 10
export const MAX_IDLE_MIN = 24 * 60

export const hibernateEnabled = (s: AutoHibernate | undefined): boolean => s?.enabled !== false
export const hibernateIdleMin = (s: AutoHibernate | undefined): number => (s?.idleMin !== undefined && s.idleMin >= 1 ? s.idleMin : DEFAULT_IDLE_MIN)

/** 项目已休眠：至少一个会话休眠，其余都是休眠 / 离线（没有任何运行中的会话）。 */
export function isProjectHibernated(sessions: readonly Pick<SessionRuntime, 'status'>[]): boolean {
  return sessions.some((s) => s.status === 'dormant') && sessions.every((s) => isStoppedStatus(s.status))
}
