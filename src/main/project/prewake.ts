import type { WorkerDisabled } from '../../shared/types'

/** 用户开始输入时预唤醒的会话角色（TK-295）；被项目开关停用的由 wakeSession 拦下（TK-555）。 */
export const PREWAKE_ROLES: readonly string[] = ['triage', 'architect', 'task-manager']
/** 同一项目预唤醒的最短间隔 */
export const PREWAKE_THROTTLE_MS = 2 * 60_000
/** 预唤醒后这段时间内，该会话的启动 / 忙碌状态不计入休眠判定的「有活」 */
export const PREWAKE_IGNORE_MS = 3 * 60_000

/** 临时禁用是否仍然有效（until 已过视为已恢复）。 */
export function isDisabledNow(d: WorkerDisabled, now: number): boolean {
  if (!d.until) return true
  const t = Date.parse(d.until)
  return Number.isNaN(t) ? true : t > now
}
