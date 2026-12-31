import type { FlagshipEvent } from './types'
import { FLAGSHIP_EVENT } from './messagePrefix'

/** 用户消息发出超过这个时间就不再提供"移到其他项目"，防止误点（TK-137）。 */
export const MOVE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** 某条用户消息能否移到其他项目；不能时给出原因。events 需包含该消息之后的 input_moved 事件。 */
export function canMoveInput(events: readonly FlagshipEvent[], seq: number, now: number): { ok: true } | { ok: false; reason: string } {
  const input = events.find((e) => e.seq === seq)
  if (!input || input.kind !== 'user_input') return { ok: false, reason: `找不到用户输入 #${seq}` }
  if (events.some((e) => e.kind === 'input_moved' && e.inputSeq === seq)) return { ok: false, reason: `用户输入 #${seq} 已经移走了` }
  if (input.movedFrom !== undefined) return { ok: false, reason: `用户输入 #${seq} 是从其他项目移来的，不能再移走` }
  const ts = Date.parse(input.ts)
  if (Number.isNaN(ts) || now - ts > MOVE_MAX_AGE_MS) return { ok: false, reason: '这条消息发出已超过 24 小时，不能移到其他项目' }
  return { ok: true }
}

/** 被移走的用户消息：seq → 目标项目名。 */
export function movedInputs(events: readonly FlagshipEvent[]): Map<number, string> {
  const out = new Map<number, string>()
  for (const e of events) if (e.kind === 'input_moved' && e.inputSeq !== undefined) out.set(e.inputSeq, e.movedTo ?? e.text)
  return out
}

/** 通知原收件人作废的注入文本。 */
export const inputMovedNotice = (seq: number, targetName: string): string => `${FLAGSHIP_EVENT} 用户消息 #${seq} 发错了项目，已移到 ${targetName}，请忽略它，已经开始的相关工作请停下并说明`
