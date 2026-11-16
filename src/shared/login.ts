/** agent 需要重新登录（TK-63）：main 检测并驱动流程，renderer 只显示与回传用户选择。 */

export type LoginPhase =
  /** 检测到需要登录，等用户在确认框里选择 */
  | 'prompt'
  /** 已向执行会话的终端写入 /login，等用户在终端里完成登录 */
  | 'waiting'
  /** 登录成功，正在探测凭据 */
  | 'verifying'
  /** 凭据有效，已通知各会话继续，观察是否恢复 */
  | 'recovering'
  /** 失败（超时 / 探测失败 / 仍有会话没恢复），等用户决定 */
  | 'failed'

export interface LoginProfileState {
  profile: string
  phase: LoginPhase
  /** 需要登录的会话（会话名） */
  sessions: string[]
  /** 执行登录的会话 */
  runner?: string
  /** prompt 阶段可选的执行会话 */
  candidates: string[]
  /** 默认选哪个 */
  defaultRunner?: string
  /** 登录等待的截止时间（毫秒时间戳） */
  deadline?: number
  /** failed 阶段：仍失败的会话及原因（匹配到的错误原文 / 无响应） */
  failures: Array<{ session: string; detail: string }>
  /** 状态说明（超时、探测失败原因等） */
  message?: string
}

export interface LoginView {
  profiles: LoginProfileState[]
}

export const EMPTY_LOGIN_VIEW: LoginView = { profiles: [] }

/** 界面对登录流程的操作。 */
export type LoginAction =
  | { action: 'start'; profile: string; runner: string }
  | { action: 'later'; profile: string }
  | { action: 'cancel'; profile: string }
  | { action: 'relogin'; profile: string }
  | { action: 'restart'; profile: string }
  | { action: 'ignore'; profile: string }

/** 执行登录的会话选择规则：该 profile 下空闲的会话优先；没有空闲的就选第一个需要登录的会话。 */
export function pickRunner(
  sessions: ReadonlyArray<{ name: string; status: string }>,
  authRequired: readonly string[]
): string | undefined {
  const idle = sessions.find((s) => s.status === 'idle')
  if (idle) return idle.name
  const needing = sessions.find((s) => authRequired.includes(s.name))
  return needing?.name ?? sessions[0]?.name
}
