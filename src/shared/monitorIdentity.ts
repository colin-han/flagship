import { ambiguousNameMessage, matchDisplayName } from './workerIdentity'

/**
 * Monitor（原 watcher）与 scheduler 的编号和显示名（D-56 补充，TK-293）。
 * 存储里的内部名（目录名 / 会话角色名 / scheduler 的 name 字段）不变，对外引用用编号 `M-n` / `S-n`，界面与输出显示 `M-n（显示名）`。
 */

const M_RE = /^M-([1-9]\d*)$/
const S_RE = /^S-([1-9]\d*)$/

/** 编号 → 对外引用 `M-n`。 */
export const monitorRef = (id: number): string => `M-${id}`
/** `M-n` → 编号；大小写敏感（`m-3` 是新 Monitor 的内部名，不是引用）。 */
export const parseMonitorRef = (ref: string): number | undefined => {
  const m = M_RE.exec(ref.trim())
  return m ? Number(m[1]) : undefined
}
/** 新 Monitor 的内部名：`m-<编号>`（同时是会话角色名后缀与 worktree 目录名）。 */
export const internalMonitorName = (id: number): string => `m-${id}`

/** `S-n` → 序号；scheduler 的 id 本身就是 `S-n`。 */
export const parseSchedulerRef = (ref: string): number | undefined => {
  const m = S_RE.exec(ref.trim())
  return m ? Number(m[1]) : undefined
}

export interface MonitorIdentityConfig {
  monitorId?: number
  displayName?: string
  createdAt: string
}

/** 对外标签 `M-n（显示名）`；还没编号（迁移前）退回内部名。 */
export function monitorLabel(name: string, c: Pick<MonitorIdentityConfig, 'monitorId' | 'displayName'>): string {
  if (c.monitorId === undefined) return name
  return c.displayName ? `${monitorRef(c.monitorId)}（${c.displayName}）` : monitorRef(c.monitorId)
}

/** scheduler 对外标签 `S-n（显示名）`。 */
export const schedulerLabel = (id: string, name: string): string => (name ? `${id}（${name}）` : id)

export interface MonitorMigrationItem {
  name: string
  config: MonitorIdentityConfig
}

/**
 * 迁移：给没有编号的 Monitor 按创建时间（相同按名字）依次分配 M-n，从已有最大编号 + 1 起（已归档的也占号，删除后不复用）；
 * 现有名字作为显示名。已有编号的原样保留（幂等）。返回每个需要改写的条目的新身份。
 */
export function assignMonitorIdentities(items: readonly MonitorMigrationItem[]): Map<string, { monitorId: number; displayName: string }> {
  const out = new Map<string, { monitorId: number; displayName: string }>()
  let next = Math.max(0, ...items.map((i) => i.config.monitorId ?? 0)) + 1
  const todo = items.filter((i) => i.config.monitorId === undefined).sort((a, b) => a.config.createdAt.localeCompare(b.config.createdAt) || a.name.localeCompare(b.name))
  for (const i of todo) out.set(i.name, { monitorId: next++, displayName: i.config.displayName ?? i.name })
  return out
}

/** 下一个可分配的 Monitor 编号（含已归档的）。 */
export const nextMonitorId = (items: readonly Pick<MonitorMigrationItem, 'config'>[]): number => Math.max(0, ...items.map((i) => i.config.monitorId ?? 0)) + 1

/**
 * 把工具参数（`M-n`、内部名、会话名或显示名）解析成 Monitor；找不到返回 undefined。
 * 显示名重名时抛错，提示改用编号。
 */
export function resolveMonitor<T extends { name: string; config: Pick<MonitorIdentityConfig, 'monitorId' | 'displayName'> }>(
  input: string,
  items: readonly T[],
  sessionNameOf: (name: string) => string
): T | undefined {
  const q = input.trim()
  if (q === '') return undefined
  const byName = items.find((i) => i.name === q || sessionNameOf(i.name) === q)
  if (byName) return byName
  const id = parseMonitorRef(q)
  if (id !== undefined) return items.find((i) => i.config.monitorId === id)
  const hit = matchDisplayName(q, items, (i) => i.config.displayName)
  if (hit === 'ambiguous') {
    const lower = q.toLowerCase()
    throw new Error(ambiguousNameMessage(q, items.filter((i) => i.config.displayName?.toLowerCase() === lower).map((i) => monitorRef(i.config.monitorId ?? 0))))
  }
  return hit
}
