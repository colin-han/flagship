/** 会话角色分组：infra（基础设施，平时不用关注）与 worker（干活的）。 */
export type RoleGroup = 'infra' | 'worker'

/** infra 组角色（含后续的 task-manager、worker-manager）。 */
export const INFRA_ROLES: readonly string[] = ['triage', 'reviewer', 'task-manager', 'worker-manager']

/** architect 是第一个 worker，与 `worker-N` 一样归 worker 组；未知角色默认归 worker 组。 */
export function roleGroup(role: string): RoleGroup {
  return INFRA_ROLES.includes(role) ? 'infra' : 'worker'
}
