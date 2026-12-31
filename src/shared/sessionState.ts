/**
 * 会话状态的唯一定义（TK-731，docs/requirements/domain-models.md「会话状态」）：是否活着、是否在忙、是否异常、状态名称。
 * 别处不要再写状态集合或名称表（tests/main/sessionStateGuard.test.ts）。
 */
import type { SessionRuntime, SessionStatus } from './types'

/** 状态的显示名称。 */
export const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  busy: '忙碌',
  idle: '空闲',
  waiting: '等待应答',
  starting: '连接中…',
  dormant: '休眠',
  offline: '离线',
  failed: '失败'
}

/** 活着：后台会话进程在运行，可以写输入。启动中还不算。 */
export const isAliveStatus = (s: SessionStatus): boolean => s === 'busy' || s === 'idle' || s === 'waiting'

/** 在运行：活着或正在启动。停止、改配置要处理到它们；已离线、失败、休眠的下次启动自然用新的。 */
export const isRunningStatus = (s: SessionStatus): boolean => isAliveStatus(s) || s === 'starting'

/** 在忙：重启、休眠、空闲关闭、关窗口会打断它。等用户答复（waiting）算忙；启动中也算。 */
export const isBusyStatus = (s: SessionStatus): boolean => s === 'busy' || s === 'starting' || s === 'waiting'

/** 掉线：没在运行，且不是休眠（休眠是正常状态，有活时自动唤醒）。 */
export const isDownStatus = (s: SessionStatus): boolean => s === 'offline' || s === 'failed'

/** 已经起来、手上有事：在干活，或在等用户答复（启动中不算）。巡检据此判断负责人有没有在处理。 */
export const isWorkingStatus = (s: SessionStatus): boolean => s === 'busy' || s === 'waiting'

/** 空着：可以接新的活（休眠的派单时唤醒）。 */
export const isFreeStatus = (s: SessionStatus): boolean => s === 'idle' || s === 'dormant'

/** 停着：没在运行、也没出错（休眠，或已下线）。 */
export const isStoppedStatus = (s: SessionStatus): boolean => s === 'dormant' || s === 'offline'

/** 可以直接写输入：空闲或忙碌（等用户答复时不写，免得被当成答复）。也接受进程列表里的原始状态文字。 */
export const isWritableStatus = (s: string | undefined): boolean => s === 'idle' || s === 'busy'

type StateFields = Pick<SessionRuntime, 'status' | 'expectedOffline'>
type ErrorFields = StateFields & Pick<SessionRuntime, 'authRequired' | 'stuckMinutes'>
export type ProblemFields = ErrorFields & Pick<SessionRuntime, 'envOk' | 'alert'>

/** 手动停止 / 停用且确实没在运行：它的状态不算异常。 */
const stoppedOnPurpose = (s: StateFields): boolean => s.expectedOffline === true && !isRunningStatus(s.status)

/** 错误状态（左栏红点）：失败、需要登录、疑似卡住。 */
export const isErrorState = (s: ErrorFields): boolean => !stoppedOnPurpose(s) && (s.status === 'failed' || s.authRequired === true || s.stuckMinutes !== undefined)

/** 会话的异常说明；正常返回 undefined。左栏与总览都按它判断。 */
export function sessionProblem(s: ProblemFields): string | undefined {
  if (s.alert) return s.alert
  if (stoppedOnPurpose(s)) return undefined
  if (s.authRequired === true) return '需要登录'
  if (s.status === 'failed') return '启动失败'
  if (s.envOk === false) return '环境自检不一致'
  if (s.stuckMinutes !== undefined) return '疑似卡住'
  if (s.status === 'offline') return '离线'
  return undefined
}

export const isAbnormalSession = (s: ProblemFields): boolean => sessionProblem(s) !== undefined
