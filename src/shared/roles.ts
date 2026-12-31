/** 会话角色分组：infra（基础设施，平时不用关注）与 worker（干活的）。 */
export type RoleGroup = 'infra' | 'worker'

/** infra 组角色（含后续的 task-manager、worker-manager）。 */
export const INFRA_ROLES: readonly string[] = ['triage', 'reviewer', 'task-manager', 'worker-manager']

/** 合并目录的名字（`<worktreeRoot>/merge`）：会话的 worktree 按内部名建在同一处，所以会话不能用它。 */
export const MERGE_DIR_NAME = 'merge'

/** 全量测试目录的名字（`<worktreeRoot>/full-test`）。 */
export const FULL_TEST_DIR_NAME = 'full-test'

/** 合并前验证目录的名字（`<worktreeRoot>/verify`）；验证 agent 的 memory 也用它。 */
export const VERIFY_DIR_NAME = 'verify'

/** 试跑合并检查命令用的目录 `<worktreeRoot>/check-trial` */
export const TRIAL_DIR_NAME = 'check-trial'

/** 父任务目录的名字（`<worktreeRoot>/parent-TK-n`）。 */
export const parentDirName = (taskId: string): string => `parent-${taskId}`

/** 不能用作自定义 worker 名的保留角色名。 */
export const RESERVED_ROLES: readonly string[] = [...INFRA_ROLES, 'architect', MERGE_DIR_NAME, FULL_TEST_DIR_NAME, VERIFY_DIR_NAME, TRIAL_DIR_NAME]

/** 新建会话前调用；已有会话不检查。 */
export function assertRoleAllowed(role: string): void {
  if (role === MERGE_DIR_NAME) throw new Error(`${MERGE_DIR_NAME} 是保留名（合并目录用），会话不能使用`)
  if (role === FULL_TEST_DIR_NAME) throw new Error(`${FULL_TEST_DIR_NAME} 是保留名（全量测试目录用），会话不能使用`)
  if (role === VERIFY_DIR_NAME) throw new Error(`${VERIFY_DIR_NAME} 是保留名（合并前验证目录用），会话不能使用`)
  if (role === TRIAL_DIR_NAME) throw new Error(`${TRIAL_DIR_NAME} 是保留名（试跑检查命令的目录用），会话不能使用`)
  if (/^parent-tk-\d+$/i.test(role)) throw new Error(`${role} 是保留名（父任务目录用），会话不能使用`)
}

/** architect 是第一个 worker，与其他 worker 一样归 worker 组；未知角色默认归 worker 组（含自定义名的 worker）。 */
export function roleGroup(role: string): RoleGroup {
  return INFRA_ROLES.includes(role) ? 'infra' : 'worker'
}

/** 左栏 / agent_list 的分组：infra、worker，以及监视型会话 Monitor（TK-120）。 */
export type SessionGroup = RoleGroup | 'monitor'

/** 是否监视型会话（monitor）：显式 `kind: 'monitor'`。Monitor 不是 worker：不取任务、不参与派单。 */
export function isMonitor(cfg: { kind?: string }): boolean {
  return cfg.kind === 'monitor'
}

/** 会话所属分组（要看配置里的 kind，所以不能只靠角色名）。 */
export function groupOf(cfg: { role: string; kind?: string }): SessionGroup {
  return isMonitor(cfg) ? 'monitor' : roleGroup(cfg.role)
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
