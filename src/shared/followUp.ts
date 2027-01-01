import { movedInputs } from './moveInput'
import type { FlagshipEvent } from './types'

/**
 * 接着上一条说的独立消息（TK-609，docs/requirements/unified-timeline.md §13）：Architect 只说「是接着说的」，
 * 接着哪一条由这里确定。on / off = agent 标记与撤销，remove = 用户移出（之后 agent 再标记也不生效）。
 */
export type FollowUpAction = 'on' | 'off' | 'remove'

export interface FollowUpDecision {
  /** 标记有变化时的新值；null = 去掉标记，undefined = 不改 */
  of?: number | null
  block?: true
  /** 给 agent 的说明 */
  note: string
}

/** 主入口发的独立消息：不在某个话题、任务、阶段里说。 */
const standalone = (e: FlagshipEvent): boolean => e.kind === 'user_input' && e.targetRef === undefined

/** 用户自己已经指明了对象的消息，不接受标记。 */
const chosenByUser = (e: FlagshipEvent): boolean => e.replyTo !== undefined || (e.mentions?.length ?? 0) > 0 || (e.configTargets?.length ?? 0) > 0

/** events 需按 seq 升序。 */
export function decideFollowUp(events: readonly FlagshipEvent[], seq: number, action: FollowUpAction): FollowUpDecision {
  const at = events.findIndex((e) => e.seq === seq)
  const input = events[at]
  if (!input || input.kind !== 'user_input') return { note: `#${seq} 不是主入口的用户消息，followUp 已忽略` }
  if (action === 'remove') return { of: null, block: true, note: `已把 #${seq} 移出会话` }
  if (action === 'off') return input.followUpOf === undefined ? { note: `#${seq} 没有归组标记` } : { of: null, note: `已撤销 #${seq} 的归组` }
  if (input.followUpBlocked) return { note: `用户已把 #${seq} 移出会话，followUp 不生效` }
  if (!standalone(input) || chosenByUser(input)) return { note: `#${seq} 是用户点「回复」、@ 了对象或在详情里发的，以用户的选择为准，followUp 不生效` }
  const moved = movedInputs(events)
  for (let i = at - 1; i >= 0; i--) {
    const e = events[i] as FlagshipEvent
    if (standalone(e) && !moved.has(e.seq)) return { of: e.seq, note: `#${seq} 已归入上一条 #${e.seq} 所在的会话` }
  }
  return { note: `#${seq} 之前没有主入口消息，followUp 已忽略` }
}
