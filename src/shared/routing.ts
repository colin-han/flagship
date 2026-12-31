import { eventAction, isBusyNote } from './eventAction'
import type { FlagshipEvent } from './types'

/** 一次转发：triage 把某条用户输入转给了某个会话。 */
export interface Route {
  target: string
  summary: string
  /** 送达时收件人正忙：时间线显示「已送达，X 正在忙」而不是「处理中」 */
  busy?: boolean
  /** routed 事件的 seq */
  seq: number
}

export interface Routing {
  /** user_input 的 seq → 它被转发的记录（按时间顺序） */
  routes: Map<number, Route[]>
  /** 已关联到用户输入、不再单独显示（也不进入折叠分组）的 routed 事件 seq */
  hidden: Set<number>
  /** 还在"分诊中"的 user_input：没有转发记录，且之后没有出现过任何 routed 事件 */
  pending: Set<number>
  /** 未送达的 user_input：没有转发记录，且最近一次发送（原始或重发）之后已被判定为超时（有对应的告警 error 事件） */
  undelivered: Set<number>
}

const DIRECT_BUSY = '已送达（收件人正忙）'
const DIRECT = '直接送达'
/** app 直接送达用户消息的说明，记在送达记录上（TK-560）；busy = 送达时收件人正忙；why = 收件人是怎么选出来的（Jev 路由、回复直达等，TK-616）。 */
export const directSummary = (busy: boolean, why?: string): string => (why === undefined ? (busy ? DIRECT_BUSY : DIRECT) : busy ? `${DIRECT_BUSY} · ${why}` : why)
/** 还没启用时间线数据库的项目：直接送达仍记一条 routed 事件（TK-555）。 */
export const directRouteText = (target: string, busy: boolean, why?: string): string => `→ ${target}: ${directSummary(busy, why)}`

/** app 直接送达某条用户消息的记录：主入口直达的，以及写进讨论 / 任务的；其余送达另有 routed 事件。 */
export const directRoutes = (e: Pick<FlagshipEvent, 'seq' | 'deliveredTo' | 'entryNo'>): Route[] =>
  (e.deliveredTo ?? []).filter((d) => d.note !== undefined || e.entryNo !== undefined).map((d) => ({ target: d.session, summary: d.note ?? DIRECT, seq: e.seq, ...(d.note !== undefined && isBusyNote(d.note) ? { busy: true } : {}) }))

/** routed 事件的转发记录：收件人与是否正忙取自 action；摘要是显示文字去掉 `→ <目标>: ` 开头（认不出收件人时整段）。 */
export function parseRoute(e: FlagshipEvent): Route {
  const a = eventAction(e)
  if (a?.type !== 'route') return { target: '', summary: e.text, seq: e.seq }
  return { target: a.target, summary: e.text.replace(`→ ${a.target}: `, ''), seq: e.seq, ...(a.busy ? { busy: true } : {}) }
}

/**
 * 关联转发与用户输入：
 * - app 直接送达的看消息上的送达记录（TK-560）；
 * - 带 inputSeq 的 routed 归属对应的 user_input；
 * - 旧事件（没有 inputSeq，也没有 ref）按"之后第一条 routed 归属前一条 user_input"兜底；
 * - 带 ref（讨论 id）的 routed 是讨论回复的转发，保持原样（留在分组里）。
 * 入参需已按 seq 升序。
 */
export function buildRouting(events: FlagshipEvent[]): Routing {
  const inputs = new Set(events.filter((e) => e.kind === 'user_input').map((e) => e.seq))
  const routes = new Map<number, Route[]>()
  const hidden = new Set<number>()
  const add = (input: number, e: FlagshipEvent): void => {
    const list = routes.get(input)
    if (list) list.push(parseRoute(e))
    else routes.set(input, [parseRoute(e)])
    hidden.add(e.seq)
  }
  let legacyInput: number | undefined // 最近一条还没被旧式 routed 认领的 user_input
  for (const e of events) {
    if (e.kind === 'user_input') {
      legacyInput = e.seq
      const direct = directRoutes(e)
      if (direct.length > 0) routes.set(e.seq, direct)
    } else if (e.kind === 'routed') {
      if (e.inputSeq !== undefined) {
        if (inputs.has(e.inputSeq)) add(e.inputSeq, e)
      } else if (e.ref === undefined && legacyInput !== undefined) {
        add(legacyInput, e)
        legacyInput = undefined
      }
    }
  }
  // 分诊中：没有转发记录，且它之后没有任何 routed 事件（之后已有转发说明它不是"还在排队"，而是历史遗留）。
  const lastRouted = events.reduce((max, e) => (e.kind === 'routed' || (e.kind === 'user_input' && directRoutes(e).length > 0) ? Math.max(max, e.seq) : max), 0)
  const pending = new Set([...inputs].filter((seq) => !routes.has(seq) && seq > lastRouted))
  return { routes, hidden, pending, undelivered: new Set(undeliveredSeqs(events, routes)) }
}

/** 输入超过多久没有被转发就判定为未送达。 */
export const UNDELIVERED_MS = 2 * 60 * 1000
/** 只检查最近这段时间内的输入（更早的历史不再告警，避免首次启用时刷屏）。 */
export const UNDELIVERED_WINDOW_MS = 60 * 60 * 1000

/** 按 inputSeq 预先索引重发与告警事件，把"每条输入扫一遍全部事件"的 O(n²) 降为线性（TK-259）。 */
interface AttemptIndex {
  /** 输入 seq → 最近一次重发事件（seq 最大者） */
  resent: Map<number, FlagshipEvent>
  /** 输入 seq → 最近一条"未送达"告警 error 事件的 seq */
  alerted: Map<number, number>
}

function indexAttempts(events: FlagshipEvent[]): AttemptIndex {
  const resent = new Map<number, FlagshipEvent>()
  const alerted = new Map<number, number>()
  for (const e of events) {
    if (e.inputSeq === undefined) continue
    if (e.kind === 'input_resent') {
      const prev = resent.get(e.inputSeq)
      if (!prev || e.seq > prev.seq) resent.set(e.inputSeq, e)
    } else if (e.kind === 'error') {
      alerted.set(e.inputSeq, Math.max(alerted.get(e.inputSeq) ?? 0, e.seq))
    }
  }
  return { resent, alerted }
}

/** 某条输入最近一次"发送"：原始 user_input，或其后最近一次 input_resent。 */
function lastAttempt(idx: AttemptIndex, input: FlagshipEvent): FlagshipEvent {
  const r = idx.resent.get(input.seq)
  return r && r.seq > input.seq ? r : input
}

/** 最近一次发送之后已经写过"未送达"告警（error 事件带 inputSeq）。 */
function alertedAfter(idx: AttemptIndex, input: FlagshipEvent, attempt: FlagshipEvent): boolean {
  return (idx.alerted.get(input.seq) ?? 0) > attempt.seq
}

function undeliveredSeqs(events: FlagshipEvent[], routes: Map<number, Route[]>): number[] {
  const idx = indexAttempts(events)
  return events
    .filter((e) => e.kind === 'user_input' && !routes.has(e.seq))
    .filter((e) => alertedAfter(idx, e, lastAttempt(idx, e)))
    .map((e) => e.seq)
}

/**
 * 需要写"未送达"告警的输入：没有转发记录、最近一次发送距今超过 timeoutMs、且之后还没告警过；
 * 只看最近 windowMs 内的输入。入参需已按 seq 升序。
 */
export function findUndelivered(
  events: FlagshipEvent[],
  now: number,
  timeoutMs: number = UNDELIVERED_MS,
  windowMs: number = UNDELIVERED_WINDOW_MS
): FlagshipEvent[] {
  const { routes } = buildRouting(events)
  const idx = indexAttempts(events)
  return events.filter((e) => {
    if (e.kind !== 'user_input' || routes.has(e.seq)) return false
    if (e.targetRef !== undefined && e.mentions === undefined) return false // 直接投递到讨论 / 任务的消息（TK-230）不经 triage，没有转发记录
    const sent = Date.parse(e.ts)
    if (Number.isNaN(sent) || now - sent > windowMs) return false
    const attempt = lastAttempt(idx, e)
    const t = Date.parse(attempt.ts)
    if (Number.isNaN(t) || now - t < timeoutMs) return false
    return !alertedAfter(idx, e, attempt)
  })
}

/** triage 回合结束后给它补调用转发 / 回复工具的宽限期（TK-518）。 */
export const TRIAGE_FALLBACK_GRACE_MS = 30_000

/** 不算「对输入 #n 的处理」的事件：输入本身、重发记录、未送达告警。 */
const NOT_HANDLING: ReadonlySet<string> = new Set(['user_input', 'input_resent', 'error'])

/**
 * 写给 triage、triage 回合结束后仍没转发的用户输入（TK-518，app 据此兜底转给 architect）：
 * 满足全部条件才算——输入写给 triage（writtenAt 有值，仍在排队的由调用方让它返回 undefined）已满宽限期、triage 已连续 idle 满宽限期，
 * 且没有任何关联 inputSeq 的处理记录（routed / input_moved / message_to_user / question_to_user / 讨论 / 任务等，重发与告警不算）；
 * 带 @ 指名 / 调整对象的输入（triage 只照 [to: …] 原样转发，不在此兜底）、直接投递到讨论 / 任务的消息、更早的历史不算。入参需已按 seq 升序。
 */
export function findTriageUnforwarded(
  events: readonly FlagshipEvent[],
  o: { now: number; idleSince: number; writtenAt: (seq: number) => number | undefined; graceMs?: number; windowMs?: number }
): FlagshipEvent[] {
  const grace = o.graceMs ?? TRIAGE_FALLBACK_GRACE_MS
  if (o.now - o.idleSince < grace) return []
  const handled = new Set<number>()
  for (const e of events) if (e.inputSeq !== undefined && !NOT_HANDLING.has(e.kind)) handled.add(e.inputSeq)
  const windowMs = o.windowMs ?? UNDELIVERED_WINDOW_MS
  return events.filter((e) => {
    if (e.kind !== 'user_input' || handled.has(e.seq) || directRoutes(e).length > 0) return false
    if ((e.mentions?.length ?? 0) > 0 || (e.configTargets?.length ?? 0) > 0) return false
    if (e.targetRef !== undefined) return false
    const sent = Date.parse(e.ts)
    if (Number.isNaN(sent) || o.now - sent > windowMs) return false
    const w = o.writtenAt(e.seq)
    return w !== undefined && o.now - w >= grace
  })
}

/** 角标状态：pending = 用户 @ 指名、等 triage 转发确认（淡色）；confirmed = 已有关联的转发记录（实色）；undelivered = 超时仍未转发（橙色）。 */
export type BadgeState = 'pending' | 'confirmed' | 'undelivered'

export interface RouteBadge {
  /** 目标会话名 */
  target: string
  state: BadgeState
  summary?: string
}

/**
 * 用户消息气泡右上角的目标角标：
 * - 用户 @ 指名的目标立即显示（不依赖 triage）：已有该目标的转发记录为 confirmed，否则 pending；
 *   这条输入整体未送达（没有任何转发且已超时）时，未确认的目标为 undelivered；
 * - triage 转发给了未被 @ 的会话，也显示为 confirmed（排在 @ 目标之后）。
 */
export function routeBadges(mentions: readonly string[] | undefined, routes: readonly Route[], undelivered: boolean): RouteBadge[] {
  const out: RouteBadge[] = []
  for (const target of mentions ?? []) {
    const r = routes.find((x) => x.target === target)
    out.push(r ? { target, state: 'confirmed', summary: r.summary } : { target, state: routes.length === 0 && undelivered ? 'undelivered' : 'pending' })
  }
  const mentioned = new Set(mentions ?? [])
  for (const r of routes) if (!mentioned.has(r.target)) out.push({ target: r.target, state: 'confirmed', summary: r.summary })
  return out
}
