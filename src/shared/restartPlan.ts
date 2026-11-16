import { roleGroup, type RoleGroup } from './roles'
import type { SessionStatus } from './types'

/** 批量重启的范围：全部 / 某个分组（infra、worker）/ 提示词落后的会话。 */
export type RestartScope = { kind: 'all' } | { kind: 'group'; group: RoleGroup } | { kind: 'stale' }

export interface RestartCandidate {
  role: string
  name: string
  status: SessionStatus
  /** 提示词落后于当前文件 */
  promptStale?: boolean
}

/** 正在忙的会话：重启会打断它们的工作（busy / starting / waiting 应答）。 */
export const isBusyStatus = (s: SessionStatus): boolean => s === 'busy' || s === 'starting' || s === 'waiting'

export function inScope(c: RestartCandidate, scope: RestartScope): boolean {
  if (scope.kind === 'all') return true
  if (scope.kind === 'group') return roleGroup(c.role) === scope.group
  return c.promptStale === true
}

/**
 * 重启计划：先按范围挑选，onlyIdle 时跳过忙碌会话（返回在 skippedBusy 里）；
 * 调用者自己（MCP 调用时）排在最后，避免在重启自己时中断其余会话的重启。
 */
export function planRestart(
  candidates: readonly RestartCandidate[],
  opts: { scope?: RestartScope; roles?: readonly string[]; onlyIdle?: boolean; callerRole?: string }
): { restart: string[]; skippedBusy: string[] } {
  const picked = candidates.filter((c) => (opts.roles ? opts.roles.includes(c.role) : inScope(c, opts.scope ?? { kind: 'all' })))
  const skippedBusy = opts.onlyIdle ? picked.filter((c) => isBusyStatus(c.status)).map((c) => c.role) : []
  const roles = picked.filter((c) => !skippedBusy.includes(c.role)).map((c) => c.role)
  const caller = opts.callerRole
  const restart = caller && roles.includes(caller) ? [...roles.filter((r) => r !== caller), caller] : roles
  return { restart, skippedBusy }
}

export interface RestartReport {
  restarted: string[]
  skippedBusy: string[]
  failed: Array<{ role: string; error: string }>
  /** 调用者自己：在本次调用返回之后才重启 */
  deferred?: string
}

/** 重启进度（推给窗口，左栏显示）。 */
export interface RestartProgress {
  active: boolean
  total: number
  done: number
  /** 正在重启的会话角色 */
  current?: string
}

/** 汇报文案。 */
export function describeReport(r: RestartReport): string {
  const parts = [`已重启 ${r.restarted.length} 个会话${r.restarted.length > 0 ? `：${r.restarted.join('、')}` : ''}`]
  if (r.deferred) parts.push(`调用者 ${r.deferred} 将在本次返回后重启`)
  if (r.skippedBusy.length > 0) parts.push(`跳过忙碌的会话：${r.skippedBusy.join('、')}`)
  if (r.failed.length > 0) parts.push(`失败：${r.failed.map((f) => `${f.role}（${f.error}）`).join('；')}`)
  return parts.join('；')
}
