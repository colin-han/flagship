import type { FlagshipEvent } from './types'

/**
 * 例行的会话状态变化（TK-635）：启动、忙碌、空闲、休眠、唤醒、自动压缩，主时间线默认不显示，记录照常保存。
 * 新事件带结构化字段 `routine`；没有该字段的旧记录按下面的文案识别。认不出的一律照常显示。
 */

/** 旧记录的 session_status 文案，只用 `*` 通配（同时用作 SQLite GLOB 条件）。 */
export const ROUTINE_STATUS_GLOBS: readonly string[] = [
  ...['starting', 'busy', 'idle', 'dormant'].map((s) => `会话 * 状态：* → ${s}`),
  '会话 * 休眠：*',
  '会话 * 有工作要处理，自动唤醒（休眠 → 恢复）',
  '会话 * 因内存不足被守护进程回收（*），有活时自动唤醒',
  '项目空闲 * 分钟，已休眠 * 个会话*',
  '用户开始输入，预唤醒 *',
  '已自动压缩 *'
]

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const patterns = ROUTINE_STATUS_GLOBS.map((g) => new RegExp(`^${g.split('*').map(escaped).join('[\\s\\S]*')}$`))

export function isRoutineSessionEvent(e: Pick<FlagshipEvent, 'kind' | 'text' | 'routine'>): boolean {
  if (e.kind === 'session_started') return true
  if (e.kind !== 'session_status') return false
  return e.routine ?? patterns.some((p) => p.test(e.text))
}
