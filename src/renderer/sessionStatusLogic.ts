import type { SessionRuntime } from '@shared/types'
import { roleGroup } from '@shared/roles'

type StatusFields = Pick<SessionRuntime, 'status' | 'authRequired' | 'stuckMinutes' | 'promptStale'>

/** 错误状态：失败、疑似卡住、需要登录。显示优先级：错误 > 忙闲 > "待空闲后自动重启"。 */
export const isErrorState = (s: StatusFields): boolean => s.status === 'failed' || s.stuckMinutes !== undefined || s.authRequired === true

/** 状态点的样式：错误状态（含疑似卡住、需要登录）用红点；否则按忙闲。 */
export function dotStatus(s: StatusFields): SessionRuntime['status'] {
  return s.status !== 'failed' && (s.stuckMinutes !== undefined || s.authRequired === true) ? 'failed' : s.status
}

/** 疑似卡住的文案：红点 + "疑似卡住（N 分钟无输出）"。 */
export const stuckLabel = (minutes: number): string => `疑似卡住（${minutes} 分钟无输出）`

/**
 * 提示词已更新时的提示：错误状态下不显示任何"需重启"类提示（先处理错误）；
 * 开启自动重启时显示淡色"待空闲后自动重启"；关闭时保留原来的"需重启"提示与手动入口。
 */
export function staleHint(
  s: StatusFields & Pick<SessionRuntime, 'role'>,
  autoRestart: boolean,
  /** 该会话名下有占用中的任务（in_progress / rejected / claimed）：worker 要等任务完成才重启（TK-107） */
  occupied = false
): { kind: 'auto' | 'manual'; label: string; title: string } | undefined {
  if (!s.promptStale || isErrorState(s)) return undefined
  if (autoRestart && occupied && roleGroup(s.role) === 'worker') {
    return { kind: 'auto', label: '任务完成后重启', title: '配置 / 提示词 / MCP 工具定义已更新：该 worker 正在做任务，不会中途重启；任务完成（合并请求 / 完成 / 释放）并空闲后自动重启（保留上下文），期间不会派新任务' }
  }
  return autoRestart
    ? { kind: 'auto', label: '待空闲后自动重启', title: '提示词或 MCP 工具定义已更新：该会话空闲后会自动重启（保留上下文），无需手动操作' }
    : { kind: 'manual', label: '需重启', title: '提示词或 MCP 工具定义已更新，需重启：该会话运行的版本落后于当前规则 / 工具参数，重启后才会读到新的。点击打开重启确认' }
}

/** 会话因智能 Profile 等待网络确认而暂停（TK-333）时，「等待网络确认」标记的说明。 */
export const networkHoldTitle = (smart: string): string => `项目使用智能 Profile ${smart}：网络已变化（或尚未确认当前网络），该会话已暂停，在弹窗里确认要使用的静态 Profile 后自动恢复`
