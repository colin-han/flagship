import type { SessionRuntime } from '@shared/types'
import { roleGroup, type RoleGroup } from '@shared/roles'

export const GROUP_ORDER: readonly RoleGroup[] = ['worker', 'infra']
export const GROUP_LABEL: Record<RoleGroup, string> = { worker: 'Worker', infra: 'Infra' }

/** 默认折叠状态：infra 平时不用看，默认折叠。 */
export const DEFAULT_COLLAPSED: Record<RoleGroup, boolean> = { worker: false, infra: true }

/** 按组归类，组内保持原顺序。 */
export function groupSessions(sessions: SessionRuntime[]): Record<RoleGroup, SessionRuntime[]> {
  const out: Record<RoleGroup, SessionRuntime[]> = { worker: [], infra: [] }
  for (const s of sessions) out[roleGroup(s.role)].push(s)
  return out
}

/** 异常会话：失败、离线，或环境自检不一致。 */
export function isAbnormal(s: SessionRuntime): boolean {
  return s.status === 'failed' || s.status === 'offline' || s.envOk === false
}

export interface GroupSummary {
  total: number
  /** 异常会话数 */
  abnormal: number
  /** 是否有忙碌的会话 */
  busy: boolean
}

/** 组头摘要：折叠后仍能看到异常与忙碌。 */
export function summarize(sessions: SessionRuntime[]): GroupSummary {
  return {
    total: sessions.length,
    abnormal: sessions.filter(isAbnormal).length,
    busy: sessions.some((s) => s.status === 'busy')
  }
}

/** 解析 localStorage 中保存的折叠状态；缺失或损坏的字段回退默认值。 */
export function parseCollapsed(raw: string | null): Record<RoleGroup, boolean> {
  if (!raw) return { ...DEFAULT_COLLAPSED }
  try {
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null) return { ...DEFAULT_COLLAPSED }
    const o = p as Partial<Record<RoleGroup, unknown>>
    return {
      worker: typeof o.worker === 'boolean' ? o.worker : DEFAULT_COLLAPSED.worker,
      infra: typeof o.infra === 'boolean' ? o.infra : DEFAULT_COLLAPSED.infra
    }
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

export const collapsedStorageKey = (slug: string): string => `flagship.sidebar.groups.${slug}`

/** 读取某项目的折叠状态；存储不可用时用默认值。 */
export function loadCollapsed(slug: string): Record<RoleGroup, boolean> {
  try {
    return parseCollapsed(localStorage.getItem(collapsedStorageKey(slug)))
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

export function saveCollapsed(slug: string, state: Record<RoleGroup, boolean>): void {
  try {
    localStorage.setItem(collapsedStorageKey(slug), JSON.stringify(state))
  } catch {
    // 存储不可用时折叠状态仅在本次运行内有效。
  }
}
