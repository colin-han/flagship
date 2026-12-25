import type { FlagshipEvent } from './types'
import { deliveredWhileBusy, type Routing } from './routing'

/**
 * 主入口输入下方的处理状态（D-96 M3，纯显示，不改变投递）：
 * - routed：已转交给收件人（还没有回应，收件人也不忙）；
 * - working：收件人正忙，且这条输入之后还没有回应；
 * - busy：app 直接送达时收件人正忙，它还没停下来（TK-555）；
 * - processing：收件人只先回了一句（ack），还没给结果（seq = 那句话，TK-567）；
 * - replied：收件人发出了回应（seq = 回应事件，点击滚动过去）；
 * - created：已转成讨论 / 任务（ref = D-n / TK-n，点击打开详情）。
 */
export type InputStatus =
  | { kind: 'routed'; target: string }
  | { kind: 'working'; target: string }
  | { kind: 'busy'; target: string }
  | { kind: 'processing'; target: string; seq: number }
  | { kind: 'replied'; target: string; seq: number }
  | { kind: 'created'; target: string; ref: string; seq: number }

/** 算作「回应」的事件：发给用户的消息 / 提问卡片，以及建讨论 / 任务。 */
const RESPONSE_KINDS: ReadonlySet<FlagshipEvent['kind']> = new Set<FlagshipEvent['kind']>(['message_to_user', 'post_to_user', 'question_to_user', 'discussion_created', 'task_created'])

const toStatus = (e: FlagshipEvent, target: string): InputStatus => {
  if (e.kind === 'discussion_created' || e.kind === 'task_created') return e.ref ? { kind: 'created', target, ref: e.ref, seq: e.seq } : { kind: 'replied', target, seq: e.seq }
  if (e.kind === 'question_to_user' && e.ref) return { kind: 'created', target, ref: e.ref, seq: e.seq }
  return { kind: 'replied', target, seq: e.seq }
}

/**
 * 每条已转交输入关联到的回应事件（按 seq 升序，D-96 M3 / D-99 T2 共用同一套关联）：
 * 带 inputSeq 的回应精确归属；没带的退回启发式——最后一次转发之后、收件人发出的、没被前面输入认领过的第一条回应
 * （该输入已有显式回应时不再启发式认领）。没有转发记录的输入不在结果里。入参 events 需按 seq 升序。
 */
export function responsesByInput(events: readonly FlagshipEvent[], routing: Pick<Routing, 'routes'>, kinds: ReadonlySet<FlagshipEvent['kind']> = RESPONSE_KINDS): Map<number, FlagshipEvent[]> {
  const out = new Map<number, FlagshipEvent[]>()
  const explicit = new Map<number, FlagshipEvent[]>()
  for (const e of events) if (e.inputSeq !== undefined && kinds.has(e.kind)) explicit.set(e.inputSeq, [...(explicit.get(e.inputSeq) ?? []), e])
  const consumed = new Set<number>()
  const loose = events.filter((e) => e.inputSeq === undefined && kinds.has(e.kind))
  for (const input of events) {
    if (input.kind !== 'user_input') continue
    const last = routing.routes.get(input.seq)?.at(-1)
    if (!last) continue
    const exp = explicit.get(input.seq)
    if (exp) {
      out.set(input.seq, exp)
      continue
    }
    const next = (after: number, pick: (e: FlagshipEvent) => boolean): FlagshipEvent | undefined => loose.find((e) => e.seq > after && e.actor === last.target && !consumed.has(e.seq) && pick(e))
    const guess = next(last.seq, () => true)
    if (!guess) continue
    consumed.add(guess.seq)
    // 认到的是「先回一句」时，接着认它之后的第一条结果
    const result = guess.ack ? next(guess.seq, (e) => !e.ack) : undefined
    if (result) consumed.add(result.seq)
    out.set(input.seq, result ? [guess, result] : [guess])
  }
  return out
}

/**
 * 推导每条已转交输入的状态（没有转发记录的输入不在结果里，仍由原来的「分诊中 / 未送达」角标表达）。
 * - 收件人 = 最后一次转发的目标（handoff 后显示最新的那个）；
 * - 回应的关联：回应事件带 inputSeq 时精确匹配（取最新一条）；没带时退回启发式——最后一次转发之后、收件人发出的、
 *   没有指明回应别的输入、也没被前面的输入认领过的第一条回应；
 * - 没有回应：收件人在 busy 集合里 → working，否则 routed。
 * 入参 events 需按 seq 升序。
 */
export function deriveInputStatuses(events: readonly FlagshipEvent[], routing: Pick<Routing, 'routes'>, busy: ReadonlySet<string>): Map<number, InputStatus> {
  const out = new Map<number, InputStatus>()
  const responses = responsesByInput(events, routing)
  for (const input of events) {
    if (input.kind !== 'user_input') continue
    const last = routing.routes.get(input.seq)?.at(-1)
    if (!last) continue
    const target = last.target
    const all = responses.get(input.seq)
    const res = all?.findLast((e) => !e.ack) ?? all?.at(-1) // 同一输入多条回应时取最新的结果；只有「先回一句」时取最新一句
    const who = res?.inputSeq === undefined ? target : res.actor || target
    if (res) out.set(input.seq, res.ack ? { kind: 'processing', target: who, seq: res.seq } : toStatus(res, who))
    else out.set(input.seq, busy.has(target) ? { kind: deliveredWhileBusy(last) ? 'busy' : 'working', target } : { kind: 'routed', target })
  }
  return out
}
