/**
 * 从事件流（加少量讨论 / 审查 / 送达记录）里提取「用户发出的消息」和针对它的首个答复（TK-558）。
 * 纯函数，不做 IO；口径见 docs/requirements/run-status.md。
 */
import type { TaskStatus } from '../../shared/types'
import { isTaskClosed } from '@flagship/board-core'
import { eventAction, type EventAction } from '../../shared/eventAction'
import type { FlagshipEvent } from '../../shared/types'
import type { MessageSource, NoReplyReason, StatMessage } from '../../shared/runStats'
import { answeredSeq, responsesByInput } from '../../shared/inputStatus'
import { buildRouting } from '../../shared/routing'

/** 主入口里算「答复」的事件：发给用户的消息、提问，以及回应这条输入而开的讨论（给用户看 / 答的内容）。建任务不算。 */
export const REPLY_KINDS: ReadonlySet<FlagshipEvent['kind']> = new Set<FlagshipEvent['kind']>(['message_to_user', 'post_to_user', 'question_to_user', 'discussion_created'])

/** 超过这么久还没答复的不再列为「未答复」。 */
export const EXPIRE_MS = 7 * 24 * 60 * 60_000
/** 纯表单答复超过这么久没有回话，视为不需要答复。 */
export const FORM_GRACE_MS = 24 * 60 * 60_000
/** 靠时间推测的对应关系最多跨这么久：再晚的回话多半与这条消息无关。 */
export const GUESS_MAX_MS = 2 * 60 * 60_000
/** 讨论里隔了这么久才有的回话，对应关系标为推测。 */
export const DISCUSSION_SURE_MS = 24 * 60 * 60_000
/** user_input 与同时写进讨论 / 任务的那一份，时间差在此之内算同一条。 */
const DUAL_WRITE_MS = 5_000

const USER = 'user'
const APP_ACTORS: ReadonlySet<string> = new Set(['flagship', 'flagship-app', 'flagship-watchdog'])
const isAgent = (actor: string): boolean => actor !== USER && !APP_ACTORS.has(actor) && !actor.startsWith('scheduler:')

export interface Delivery {
  at: number
  /** 注入队列的 key：`input:<seq>` / `discussion-reply:D-n:<k>` / `task-comment:TK-n:<k>` */
  key: string
  session: string
}

export interface ReviewEntry {
  author: string
  at: number
  body: string
  resolve: boolean
}

export interface ReviewThreadInfo {
  discussion: string
  comment: string
  resolved: boolean
  entries: ReviewEntry[]
}

export interface MessageInput {
  project: string
  events: readonly FlagshipEvent[]
  deliveries: readonly Delivery[]
  threads: readonly ReviewThreadInfo[]
  /** 这条用户讨论留言是否只有表单答复（没有附带文字） */
  isFormOnly?: (discussionId: string, at: number) => boolean
  now: number
}

interface Draft extends StatMessage {
  /** 主入口输入的 seq（与讨论 / 任务合并后仍保留，用于 inputSeq 归属与送达记录） */
  inputSeq?: number
  /** 在事件流里的位置（讨论 / 任务消息按它找之后的答复） */
  seq: number
  commentNo?: number
  /** 新建讨论的那条事件 */
  created?: true
}

const clip = (s: string): string => {
  const line = s.replace(/<!--[\s\S]*?-->/g, '').trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}

const isDiscussionReply = (e: FlagshipEvent): boolean => eventAction(e)?.type === 'discussion_reply'
const commentOf = (e: FlagshipEvent): Extract<EventAction, { type: 'task_comment' }> | undefined => {
  const a = eventAction(e)
  return a?.type === 'task_comment' ? a : undefined
}

const isMergedResult = (e: FlagshipEvent): boolean => {
  const a = eventAction(e)
  return a?.type === 'merge' && a.result === 'merged'
}


export function extractMessages(input: MessageInput): StatMessage[] {
  const { project, events, now } = input
  const ts = (e: FlagshipEvent): number => Date.parse(e.ts)
  const moved = new Set(events.flatMap((e) => (e.kind === 'input_moved' && e.inputSeq !== undefined ? [e.inputSeq] : [])))

  // ---- 讨论 / 任务 / 审查里的用户留言 ----
  const drafts: Draft[] = []
  const titles = new Map(events.flatMap((e) => {
    const a = e.kind === 'discussion_created' && e.ref ? eventAction(e) : undefined
    return a?.type === 'discussion_create' ? [[e.ref as string, a.title] as const] : []
  }))
  const reviewTimes = input.threads.flatMap((t) => t.entries.filter((x) => x.author === USER).map((x) => ({ id: t.discussion, at: x.at })))
  const isReviewSubmit = (id: string, at: number): boolean => reviewTimes.some((r) => r.id === id && Math.abs(r.at - at) <= DUAL_WRITE_MS)
  for (const e of events) {
    if (e.actor !== USER || e.ref === undefined) continue
    const at = ts(e)
    if ((e.kind === 'discussion_replied' && isDiscussionReply(e)) || e.kind === 'discussion_created') {
      if (isReviewSubmit(e.ref, at)) continue
      drafts.push({ project, source: 'discussion', sentAt: at, ref: e.ref, preview: clip(`${e.ref} ${titles.get(e.ref) ?? ''}`), inferred: false, resultInferred: false, seq: e.seq, ...(e.kind === 'discussion_created' ? { created: true as const } : {}) })
    } else if (e.kind === 'task_commented') {
      const no = commentOf(e)?.no
      drafts.push({ project, source: 'task', sentAt: at, ref: e.ref, preview: `${e.ref} 留言 #${no ?? '?'}`, inferred: false, resultInferred: false, seq: e.seq, ...(no !== undefined ? { commentNo: no } : {}) })
    }
  }

  // ---- 主入口输入；同时写进讨论 / 任务的只算一条（现在只存一份，带 entryNo；以前存了两份，按时间认） ----
  for (const e of events) {
    if (e.kind !== 'user_input' || moved.has(e.seq)) continue
    const at = ts(e)
    const twin = e.targetRef === undefined ? undefined : drafts.find((d) => d.inputSeq === undefined && (e.entryNo === undefined || d.created) && d.ref === e.targetRef && (d.source === 'discussion' || d.source === 'task') && Math.abs(d.sentAt - at) <= DUAL_WRITE_MS)
    if (twin) {
      twin.inputSeq = e.seq
      twin.preview = clip(e.text)
      continue
    }
    const source: MessageSource = e.entryNo === undefined ? 'main' : e.targetRef?.startsWith('D-') ? 'discussion' : 'task'
    drafts.push({ project, source, sentAt: at, ref: e.targetRef && /^(D|TK)-\d+$/.test(e.targetRef) ? e.targetRef : `#${e.seq}`, preview: clip(e.text), inferred: false, resultInferred: false, seq: e.seq, inputSeq: e.seq })
  }

  // ---- 按行意见 ----
  const out: Draft[] = []
  for (const t of input.threads) {
    t.entries.forEach((entry, i) => {
      if (entry.author !== USER || entry.body.trim() === '') return
      const reply = t.entries.slice(i + 1).find((x) => x.author !== USER && !APP_ACTORS.has(x.author) && (x.body.trim() !== '' || x.resolve))
      out.push({ project, source: 'review', sentAt: entry.at, ref: t.discussion, preview: clip(entry.body), inferred: false, resultInferred: false, seq: 0, ...(reply ? { repliedAt: reply.at, resultAt: reply.at } : {}), ...(t.resolved && !reply ? { noReply: 'closed' as const } : {}) })
    })
  }

  // ---- 答复 ----
  // 时间线记了答复的是哪一条的（reply_to）；只有更早的历史才需要后面按位置、时间去对
  const linked = new Map<number, FlagshipEvent[]>()
  for (const e of events) {
    const to = answeredSeq(e)
    if (to === undefined || !isAgent(e.actor) || !(REPLY_KINDS.has(e.kind) || e.kind === 'task_commented' || (e.kind === 'discussion_replied' && isDiscussionReply(e)))) continue
    linked.set(to, [...(linked.get(to) ?? []), e])
  }
  const routing = buildRouting([...events])
  const guessed = responsesByInput(events, routing, REPLY_KINDS)
  const agentReplies = new Map<string, FlagshipEvent[]>()
  const commentReplies = new Map<string, FlagshipEvent[]>()
  const closedAt = new Map<string, number[]>()
  for (const e of events) {
    if (e.ref === undefined) continue
    if (e.kind === 'discussion_replied' && isAgent(e.actor) && isDiscussionReply(e)) agentReplies.set(e.ref, [...(agentReplies.get(e.ref) ?? []), e])
    else if (e.kind === 'task_commented' && isAgent(e.actor)) {
      const n = commentOf(e)?.replyTo
      if (n !== undefined) commentReplies.set(`${e.ref}#${n}`, [...(commentReplies.get(`${e.ref}#${n}`) ?? []), e])
    } else if (e.kind === 'discussion_status') {
      const a = eventAction(e)
      const s = a?.type === 'discussion_status' ? a.to : undefined
      if (s === 'settled' || s === 'closed') closedAt.set(e.ref, [...(closedAt.get(e.ref) ?? []), ts(e)])
    } else if (e.kind === 'task_updated') {
      const a = eventAction(e)
      const s = a?.type === 'task_status' ? a.to : undefined
      if (s && isTaskClosed({ status: s as TaskStatus })) closedAt.set(e.ref, [...(closedAt.get(e.ref) ?? []), ts(e)])
    } else if (e.kind === 'merge_result' && isMergedResult(e)) closedAt.set(e.ref, [...(closedAt.get(e.ref) ?? []), ts(e)])
  }

  // ---- 送达：时间线上的送达记录；更早的历史用 run-log 里的，按注入 key 对应 ----
  const deliveredAt = new Map(events.flatMap((e) => (e.deliveredTo ? [[e.seq, Math.min(...e.deliveredTo.map((d) => Date.parse(d.at)))] as const] : [])))
  const byKey = new Map<string, number>()
  const discussionDeliveries = new Map<string, number[]>()
  for (const d of [...input.deliveries].sort((a, b) => a.at - b.at)) {
    const dr = /^discussion-reply:(D-\d+):/.exec(d.key)
    if (dr) discussionDeliveries.set(dr[1] as string, [...(discussionDeliveries.get(dr[1] as string) ?? []), d.at])
    else if (!byKey.has(d.key)) byKey.set(d.key, d.at)
  }
  const used = new Map<string, number>()
  drafts.sort((a, b) => a.sentAt - b.sentAt)
  for (const m of drafts) {
    const own = m.inputSeq ?? m.seq
    let delivered = deliveredAt.get(own) ?? deliveredAt.get(m.seq) ?? byKey.get(`input:${own}`) ?? byKey.get(`input:${m.seq}`)
    if (m.source === 'task' && m.commentNo !== undefined) delivered ??= byKey.get(`task-comment:${m.ref}:${m.commentNo}`)
    if (m.source === 'discussion') {
      const list = discussionDeliveries.get(m.ref) ?? []
      let i = used.get(m.ref) ?? 0
      while (i < list.length && (list[i] as number) < m.sentAt - DUAL_WRITE_MS) i++
      if (delivered === undefined && i < list.length) {
        delivered = list[i]
        used.set(m.ref, i + 1)
      }
    }
    if (delivered !== undefined) m.deliveredAt = Math.max(delivered, m.sentAt)
  }

  /** 同一讨论里同一条回复答复了多条留言时，记下最早的那条，其余（没有送达记录的）标为推测。 */
  const answeredBy = new Set<number>()
  const resultBy = new Set<number>()
  type Candidate = { at: number; inferred: boolean }
  for (const m of drafts) {
    /** 针对这条消息的首个答复；resultOnly = 跳过「先回一句」。两种口径各算一次，规则相同。 */
    const find = (resultOnly: boolean, seen: Set<number>): Candidate | undefined => {
      const wanted = (e: FlagshipEvent): boolean => !resultOnly || !e.ack
      const all = linked.get(m.inputSeq ?? m.seq) ?? linked.get(m.seq)
      const direct = all?.find(wanted)
      // 按送达先后推断的：就在这个讨论或任务里答的算准，在别处答的标为推测
      const guess = direct?.inputSeq === undefined && direct?.answers?.guessed === true && direct.ref !== m.ref
      if (direct && !(guess && ts(direct) - m.sentAt > GUESS_MAX_MS)) return { at: ts(direct), inferred: guess }
      // 带 inputSeq 回过就不再推测（与主入口的处理状态一致）
      if (m.source === 'main' && !all && m.inputSeq !== undefined) {
        const guess = guessed.get(m.inputSeq)?.find((e) => e.inputSeq === undefined && wanted(e))
        if (guess && ts(guess) - m.sentAt <= GUESS_MAX_MS) return { at: ts(guess), inferred: true }
      }
      if (m.source === 'discussion') {
        // 还没送达的不算被答复：有送达记录时，答复必须晚于送达
        const r = agentReplies.get(m.ref)?.find((e) => e.seq > m.seq && wanted(e) && (m.deliveredAt === undefined || ts(e) >= m.deliveredAt))
        if (r) {
          const inferred = m.deliveredAt === undefined && (seen.has(r.seq) || ts(r) - m.sentAt > DISCUSSION_SURE_MS)
          seen.add(r.seq)
          return { at: ts(r), inferred }
        }
      }
      if (m.source === 'task' && m.commentNo !== undefined) {
        const r = commentReplies.get(`${m.ref}#${m.commentNo}`)?.find(wanted)
        if (r) return { at: ts(r), inferred: false }
      }
      return undefined
    }
    const first = find(false, answeredBy)
    const result = find(true, resultBy)
    if (first) {
      m.repliedAt = Math.max(first.at, m.sentAt)
      m.inferred = first.inferred
    } else {
      const reason = noReplyReason(m, closedAt, input.isFormOnly, now)
      if (reason) m.noReply = reason
    }
    if (result) {
      m.resultAt = Math.max(result.at, m.sentAt)
      m.resultInferred = result.inferred
    } else if (first) {
      const reason = noReplyReason(m, closedAt, undefined, now)
      if (reason) m.noResult = reason
    }
  }

  for (const m of out) if (m.repliedAt === undefined && !m.noReply && now - m.sentAt > EXPIRE_MS) m.noReply = 'expired'
  return [...drafts, ...out]
    .map(toMessage)
    .sort((a, b) => a.sentAt - b.sentAt)
}

/** 去掉只在提取过程中用的字段。 */
function toMessage(d: Draft): StatMessage {
  const m: Partial<Draft> = { ...d }
  delete m.inputSeq
  delete m.seq
  delete m.commentNo
  delete m.created
  return m as StatMessage
}

function noReplyReason(m: Draft, closedAt: ReadonlyMap<string, number[]>, isFormOnly: MessageInput['isFormOnly'], now: number): NoReplyReason | undefined {
  if ((m.source === 'discussion' || m.source === 'task') && closedAt.get(m.ref)?.some((t) => t >= m.sentAt - DUAL_WRITE_MS)) return 'closed'
  if (m.source === 'discussion' && now - m.sentAt > FORM_GRACE_MS && isFormOnly?.(m.ref, m.sentAt)) return 'form'
  if (now - m.sentAt > EXPIRE_MS) return 'expired'
  return undefined
}
