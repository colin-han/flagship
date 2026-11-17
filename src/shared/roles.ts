/** 会话角色分组：infra（基础设施，平时不用关注）与 worker（干活的）。 */
export type RoleGroup = 'infra' | 'worker'

/** infra 组角色（含后续的 task-manager、worker-manager）。 */
export const INFRA_ROLES: readonly string[] = ['triage', 'reviewer', 'task-manager', 'worker-manager']

/** 不能用作自定义 worker 名的保留角色名。 */
export const RESERVED_ROLES: readonly string[] = [...INFRA_ROLES, 'architect']

/** architect 是第一个 worker，与其他 worker 一样归 worker 组；未知角色默认归 worker 组（含自定义名的 worker）。 */
export function roleGroup(role: string): RoleGroup {
  return INFRA_ROLES.includes(role) ? 'infra' : 'worker'
}

/** 左栏 / agent_list 的分组：infra、worker，以及监视型会话 watcher（TK-120）。 */
export type SessionGroup = RoleGroup | 'watcher'

/** 是否监视型会话（watcher）：显式 `kind: 'watcher'`。watcher 不是 worker：不取任务、不参与派单。 */
export function isWatcher(cfg: { kind?: string }): boolean {
  return cfg.kind === 'watcher'
}

/** 会话所属分组（要看配置里的 kind，所以不能只靠角色名）。 */
export function groupOf(cfg: { role: string; kind?: string }): SessionGroup {
  return isWatcher(cfg) ? 'watcher' : roleGroup(cfg.role)
}

/** 默认的 worker 角色名 `worker-N`。 */
export const DEFAULT_WORKER_RE = /^worker-[1-9]\d*$/

/** 自定义 worker 名规则同项目 slug：小写字母开头，仅含小写字母、数字、连字符，长度 2-31。 */
export const WORKER_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/

/** 是否 worker：显式 `kind: 'worker'`，或（旧配置没有 kind）角色名为 `worker-N`。 */
export function isWorker(cfg: { role: string; kind?: string }): boolean {
  return cfg.kind === 'worker' || /^worker-\d+$/.test(cfg.role)
}

/** 校验自定义 worker 名；合法返回 undefined，否则返回原因。 */
export function validateWorkerName(name: string, existingRoles: readonly string[]): string | undefined {
  if (!WORKER_NAME_RE.test(name)) return '名字需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31'
  if (RESERVED_ROLES.includes(name)) return `${name} 是保留名`
  if (existingRoles.includes(name)) return `${name} 已存在`
  return undefined
}

/** 过滤说明的首行摘要（用于名单与界面）；空返回 undefined。 */
export function taskFilterSummary(taskFilter: string | undefined, max = 60): string | undefined {
  const first = taskFilter?.split('\n').map((l) => l.trim()).find((l) => l !== '')
  if (!first) return undefined
  return first.length > max ? `${first.slice(0, max)}…` : first
}
