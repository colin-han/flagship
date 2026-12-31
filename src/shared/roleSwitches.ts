import type { ProjectConfig, SessionConfig } from './types'

/**
 * 停用角色的项目开关（docs/requirements/lead-slot.md §3）：打开后，对应的会话停止并从左栏、@ 列表、agent_list 里隐藏；
 * 会话配置与 memory 保留，关掉即恢复。新增开关只要在这里登记（配置字段 + 停用的角色），收尾 / 停止 / 恢复由 RoleSwitchService 统一处理。
 */
export const ROLE_SWITCHES = {
  /** 消息直达 Architect（TK-555）：停用 triage 与 task-manager */
  directToArchitect: { label: '消息直达 Architect', roles: ['triage', 'task-manager'] },
  /** app 自动合并（TK-557）：停用 reviewer，由 app 自己执行合并与检查 */
  appMerge: { label: 'app 自动合并', roles: ['reviewer'] },
  /** 调研交给只读临时 agent（docs/requirements/readonly-agents.md）：不停用角色；要先打开「消息直达 Architect」 */
  research: { label: '调研交给只读临时 agent', roles: [] }
} as const satisfies Record<string, { label: string; roles: readonly string[] }>

export type RoleSwitchKey = keyof typeof ROLE_SWITCHES
export const ROLE_SWITCH_KEYS = Object.keys(ROLE_SWITCHES) as RoleSwitchKey[]

/** 打开开关时时间线事件的开头（收尾据此找到打开的时刻）。 */
export const switchedOnText = (key: RoleSwitchKey): string => `已打开「${ROLE_SWITCHES[key].label}」`

type SwitchConfig = Pick<ProjectConfig, RoleSwitchKey | 'subRepos'>

/**
 * 开关是否打开（缺省关闭）。调研依赖「消息直达 Architect」：报告要赶在用户下一条消息之前送到，只有直达时做得到。
 * 有子仓库的项目一律由 app 合并（docs/requirements/multi-repo.md §3）：几个仓库要一起合入，reviewer 做不到。
 */
export function switchOn(cfg: SwitchConfig, key: RoleSwitchKey): boolean {
  if (key === 'appMerge' && cfg.subRepos?.length) return true
  return cfg[key] === true && (key !== 'research' || cfg.directToArchitect === true)
}

/** 被已打开的开关停用的角色。 */
export function retiredRoles(cfg: SwitchConfig): ReadonlySet<string> {
  return new Set(ROLE_SWITCH_KEYS.filter((k) => switchOn(cfg, k)).flatMap((k) => [...ROLE_SWITCHES[k].roles]))
}

/** 仍在使用的会话配置（去掉被停用的角色）；没有开关打开时原样返回。 */
export function activeSessionConfigs(cfg: SwitchConfig & Pick<ProjectConfig, 'sessions'>): SessionConfig[] {
  const retired = retiredRoles(cfg)
  return retired.size === 0 ? cfg.sessions : cfg.sessions.filter((s) => !retired.has(s.role))
}

/** role → 会话名，去掉被停用的角色。 */
export function activeSessionNames(cfg: SwitchConfig, sessionNames: Readonly<Record<string, string>>): Record<string, string> {
  const retired = retiredRoles(cfg)
  return Object.fromEntries(Object.entries(sessionNames).filter(([role]) => !retired.has(role)))
}

/** 运行时会话列表去掉被停用的角色（推给界面、总览前用）。 */
export function visibleRuntimes<T extends { role: string }>(cfg: SwitchConfig, list: readonly T[]): T[] {
  const retired = retiredRoles(cfg)
  return list.filter((s) => !retired.has(s.role))
}
