import type { SessionRuntime } from '@shared/types'
import { roleGroup, type RoleGroup } from '@shared/roles'
import { isAbnormalSession } from '@shared/sessionState'
import { glossaryHint } from '@shared/glossary'
import { NEW_WORKER_REF } from './components/labels'

export const GROUP_ORDER: readonly RoleGroup[] = ['worker', 'infra']
export const GROUP_LABEL: Record<RoleGroup, string> = { worker: '团队', infra: 'Infra' }
/** 组头副标题（折叠后也看得出里面有谁）；团队组不需要。 */
export const GROUP_SUBTITLE: Partial<Record<RoleGroup, string>> = { infra: '分诊 · 合并 · 看板管理' }

/** 组头副标题；打开「消息直达 Architect」（TK-555）/「app 自动合并」（TK-557）后去掉停用的角色。 */
export function groupSubtitle(group: RoleGroup, direct: boolean, appMerge = false): string | undefined {
  if (group !== 'infra' || (!direct && !appMerge)) return GROUP_SUBTITLE[group]
  if (appMerge) return direct ? undefined : '分诊 · 看板管理'
  return '合并'
}
/** 组头悬停提示（来自术语表）。 */
export const GROUP_HINT: Record<RoleGroup, string> = { worker: glossaryHint('team'), infra: glossaryHint('infra') }

/** 默认折叠状态：infra 平时不用看，默认折叠。 */
export const DEFAULT_COLLAPSED: Record<RoleGroup, boolean> = { worker: false, infra: true }

/** 按组归类，组内保持原顺序。 */
export function groupSessions(sessions: SessionRuntime[]): Record<RoleGroup, SessionRuntime[]> {
  const out: Record<RoleGroup, SessionRuntime[]> = { worker: [], infra: [] }
  for (const s of sessions) out[roleGroup(s.role)].push(s)
  return out
}

export interface GroupSummary {
  total: number
  /** 异常会话数 */
  abnormal: number
}

/** 组头摘要：折叠后仍能看到异常。 */
export function summarize(sessions: SessionRuntime[]): GroupSummary {
  return {
    total: sessions.length,
    abnormal: sessions.filter(isAbnormalSession).length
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

/** 组头"＋ 新增 worker"的目标详情引用：只有 worker 组有（infra 组没有）；该组即使没有会话也要显示组头。 */
export const groupAddRef = (group: RoleGroup): string | undefined => (group === 'worker' ? NEW_WORKER_REF : undefined)
