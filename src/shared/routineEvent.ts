import { isLegacyRoutineText, ROUTINE_STATUS_GLOBS } from './eventAction'
import type { FlagshipEvent } from './types'

/**
 * 例行的会话状态变化（TK-635）：启动、忙碌、空闲、休眠、唤醒、自动压缩，主时间线默认不显示，记录照常保存。
 * 新事件带结构化字段 `routine`；没有该字段的旧记录按下面的文案识别。认不出的一律照常显示。
 */

export { ROUTINE_STATUS_GLOBS }

export function isRoutineSessionEvent(e: Pick<FlagshipEvent, 'kind' | 'text' | 'routine'>): boolean {
  if (e.kind === 'session_started') return true
  if (e.kind !== 'session_status') return false
  return e.routine ?? isLegacyRoutineText(e.text)
}
