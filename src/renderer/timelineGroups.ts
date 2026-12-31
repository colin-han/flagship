import type { FlagshipEvent } from '@shared/types'
import { eventAction, eventRef, type EventAction, type FailureKind } from '@shared/eventAction'
import { buildRouting } from '@shared/routing'
import { TASK_STATUS_LABEL } from './components/labels'

/** 默认展开的事件：用户输入、知会（message_to_user，含旧的 post_to_user）、提问卡片、agent 操控请求卡片（TK-356）与外部程序的消息（D-117）；其余事件在两条展开消息之间折成一组。 */
export function isExpandedKind(kind: FlagshipEvent['kind']): boolean {
  return kind === 'user_input' || kind === 'post_to_user' || kind === 'message_to_user' || kind === 'question_to_user' || kind === 'agent_request' || kind === 'cross_project' || kind === 'external_message'
}

export interface GroupSummary {
  count: number
  /** 组内第一条 / 最后一条事件的时间（ISO） */
  from: string
  to: string
  /** 按类别聚合的要点，每项一段 */
  segments: string[]
  /** 含需要关注的事件：摘要用警示色，且不自动展开（等价于 severity !== undefined） */
  alert: boolean
  /** 最严重的级别：error（红，真正的错误）> warn（橙，如未送达、连续多次打回，且尚未解决） */
  severity?: EventLevel
}

/**
 * 事件的告警级别：
 * - error（红）：真正的错误（会话启动失败、自检不一致、巡检异常、安装失败……）；
 * - warn（橙）：用户输入未送达；以及同一任务**连续被打回 3 次及以上**（且尚未合并）。普通的合并打回是常规流程（worker 会自行处理），不分级、不变色。
 * 已解决（未送达的输入后来被转发、打回的任务后来合并成功）和无害的（停止一个已不存在的会话）不算。
 */
export type EventLevel = 'error' | 'warn'

export interface EventLevelInfo {
  level: EventLevel
  /** 摘要里的来源分类 */
  category: 'error' | 'merge_rejected' | 'undelivered' | 'task_stalled'
  /** 摘要里的具体来源：错误类别 / 任务号 / 输入编号 */
  detail: string
}

export type TimelineItem =
  | { type: 'event'; event: FlagshipEvent }
  | {
      type: 'group'
      /** 组首个事件的 seq，作为展开状态的键 */
      key: number
      events: FlagshipEvent[]
      summary: GroupSummary
      /** 全时间线上每个事件的告警级别（展开后的行按同一级别着色，保证与摘要一致） */
      levels: ReadonlyMap<number, EventLevelInfo>
    }

const MAX_LISTED = 4
const TASK_ID = /TK-\d+/
const DISCUSSION_ID = /D-\d+/

/** 事件对任务状态的推断：推断不到返回 undefined（只列任务号）。 */
function taskStatusOf(e: FlagshipEvent): string | undefined {
  switch (e.kind) {
    case 'task_created':
      return 'todo'
    case 'merge_requested':
      return 'review'
    case 'merge_result':
    case 'task_updated': {
      const a = eventAction(e)
      if (a?.type === 'merge') return a.result === 'rejected' ? 'rejected' : a.intoParent ? '已合入父任务' : 'merged'
      // 确认接受即开工，状态没有变化；只有旧的「认领任务」记录带 shows
      if (a?.type === 'task_claim') return a.shows
      return a?.type === 'task_status' ? a.to : undefined
    }
    default:
      return undefined
  }
}

const FAILURE_LABEL: Partial<Record<FailureKind, string>> = {
  session_start: '会话启动失败',
  session_stop: '停止会话失败',
  inject: '消息注入失败',
  reconcile: '会话对账失败',
  poll: '轮询会话状态失败',
  sessions_file: '读取会话记录失败',
  install: '安装失败'
}

/** error 事件的来源分类（给摘要用，一眼看出错在哪）。 */
export function errorLabel(e: FlagshipEvent): string {
  if (e.kind === 'session_env_mismatch') return '环境自检不一致'
  const a = eventAction(e)
  if (a?.type === 'watchdog') return a.label
  const known = a?.type === 'failure' ? FAILURE_LABEL[a.what] : undefined
  if (known !== undefined) return known
  const first = e.text.split('\n')[0] as string
  return first.length > 16 ? `${first.slice(0, 16)}…` : first
}

/** 同一任务连续被打回这么多次（及以上）才标为 warn。 */
const REJECT_ALERT_COUNT = 3

/** 「已恢复」标记（本机看板 TK-28）：TK-27 在问题解除时写「…（已恢复）」结尾，兼容「已恢复」开头的历史写法。 */
export function isRecoveredNotice(e: FlagshipEvent): boolean {
  return e.kind === 'notice' && eventAction(e)?.type === 'recovered'
}

/** 同一 issueKey 的重复提示合并（本机看板 TK-28）：lead seq → 重复事件的 seq；lead seq → 合并进它的重复事件（按 seq 升序）。 */
export interface NoticeMerge {
  /** 被合并掉的 repeat 事件 seq → lead 的 seq（渲染时跳过，不再单独成行） */
  leadBy: ReadonlyMap<number, number>
  /** lead seq → 合并进它的重复事件；没有重复的 lead 不出现 */
  repeatsOf: ReadonlyMap<number, FlagshipEvent[]>
}

/**
 * 把一组（组内 seq 升序）事件里同一 issueKey 的 notice 合并：首条是 lead，其余合并进它；
 * 「已恢复」也合并进当前 lead 并收尾该 issueKey——之后再出现另起一行（是问题再次出现，不是同一次的延续）。
 * 没有 issueKey 的 notice 不参与合并。
 */
export function mergeNoticeRepeats(events: readonly FlagshipEvent[]): NoticeMerge {
  const leadBy = new Map<number, number>()
  const repeatsOf = new Map<number, FlagshipEvent[]>()
  const leadOf = new Map<string, FlagshipEvent>()
  const closed = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'notice' || e.issueKey === undefined || e.issueKey === '') continue
    const lead = closed.has(e.issueKey) ? undefined : leadOf.get(e.issueKey)
    if (lead === undefined) {
      leadOf.set(e.issueKey, e)
      closed.delete(e.issueKey)
      continue
    }
    leadBy.set(e.seq, lead.seq)
    const list = repeatsOf.get(lead.seq) ?? []
    list.push(e)
    repeatsOf.set(lead.seq, list)
    if (isRecoveredNotice(e)) closed.add(e.issueKey)
  }
  return { leadBy, repeatsOf }
}

/** 持续时长的口语表示：不足 1 分钟不显示；分钟 / 小时 / 天各只取整数部分。 */
function formatSpan(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return ''
  if (min < 60) return `持续 ${min} 分钟`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `持续 ${hour} 小时`
  return `持续 ${Math.floor(hour / 24)} 天`
}

/**
 * 合并行的摘要（本机看板 TK-28）：「持续 N 小时 · 第 n 次」——次数取最后一条 repeat 的累计（缺省按条数算），
 * 时长从 lead 到最后一条 repeat。没有重复（单次出现）返回空串，不显示这一行。
 */
export function repeatLabel(lead: FlagshipEvent, repeats: readonly FlagshipEvent[]): string {
  const last = repeats[repeats.length - 1]
  if (last === undefined) return ''
  const count = last.repeat?.count ?? repeats.length + 1
  const span = formatSpan(Date.parse(last.ts) - Date.parse(lead.ts))
  return [span, `第 ${count} 次`].filter((p) => p !== '').join(' · ')
}

const isHarmless = (e: FlagshipEvent): boolean => {
  const a = eventAction(e)
  return a?.type === 'failure' && a.what === 'harmless'
}

/** 合并结果事件的结论；不是合并结果返回 undefined。 */
const mergeOf = (e: FlagshipEvent): Extract<EventAction, { type: 'merge' }> | undefined => {
  const a = e.kind === 'merge_result' ? eventAction(e) : undefined
  return a?.type === 'merge' ? a : undefined
}

const toMerged = (e: FlagshipEvent): boolean => {
  const a = e.kind === 'task_updated' ? eventAction(e) : undefined
  return a?.type === 'task_status' && a.to === 'merged'
}

/**
 * 全时间线上每个事件的告警级别（只包含需要关注的事件）。需要看整条时间线才能判断"是否已解决"：
 * 合并被打回但该任务之后（或同组内）已合并 → 不计；未送达的用户输入之后已有转发记录 → 不计。入参需已按 seq 升序。
 */
export function classifyEvents(events: readonly FlagshipEvent[]): Map<number, EventLevelInfo> {
  const out = new Map<number, EventLevelInfo>()
  const all = [...events]
  const { routes } = buildRouting(all)
  // 每个任务最后一次合并成功的位置
  const mergedAt = new Map<string, number>()
  for (const e of all) {
    if (mergeOf(e)?.result === 'merged') {
      const id = eventRef(e, TASK_ID)
      if (id) mergedAt.set(id, e.seq)
    } else if (toMerged(e)) {
      const id = eventRef(e, TASK_ID)
      if (id) mergedAt.set(id, Math.max(mergedAt.get(id) ?? 0, e.seq))
    }
  }
  const rejections = new Map<string, number>() // 任务 → 自上次合并成功以来连续被打回的次数
  // 「已恢复」位置（本机看板 TK-28）：issueKey → 最后一次恢复标记的 seq；之前的同问题 error 不再告警
  const recoveredAt = new Map<string, number>()
  for (const e of all) {
    if (isRecoveredNotice(e) && e.issueKey !== undefined) recoveredAt.set(e.issueKey, Math.max(recoveredAt.get(e.issueKey) ?? 0, e.seq))
  }
  for (const e of all) {
    if (mergeOf(e)?.result === 'rejected') {
      const id = eventRef(e, TASK_ID) ?? '?'
      const n = (rejections.get(id) ?? 0) + 1
      rejections.set(id, n)
      if ((mergedAt.get(id) ?? 0) > e.seq) continue // 之后已合并：问题已解决
      // 普通打回是常规流程，不标色；连续 3 次及以上才提示。
      if (n >= REJECT_ALERT_COUNT) out.set(e.seq, { level: 'warn', category: 'merge_rejected', detail: id })
    } else if (mergeOf(e)?.result === 'merged') {
      rejections.delete(eventRef(e, TASK_ID) ?? '?')
    } else if (e.kind === 'error' && e.inputSeq !== undefined) {
      if (routes.has(e.inputSeq)) continue // 之后已被转发（如重发成功）
      out.set(e.seq, { level: 'warn', category: 'undelivered', detail: `#${e.inputSeq}` })
    } else if (e.kind === 'error') {
      if (isHarmless(e)) continue
      // 同一问题之后已「已恢复」（TK-27 写的 notice）：不再告警（本机看板 TK-28）
      if (e.issueKey !== undefined && (recoveredAt.get(e.issueKey) ?? 0) > e.seq) continue
      out.set(e.seq, { level: 'error', category: 'error', detail: errorLabel(e) })
    } else if (e.kind === 'task_stall_escalated') {
      // 负责人闲置、催办后仍无进展（TK-308）：警示，但不算错误
      out.set(e.seq, { level: 'warn', category: 'task_stalled', detail: e.ref ?? '?' })
    } else if (e.kind === 'session_env_mismatch') {
      out.set(e.seq, { level: 'error', category: 'error', detail: errorLabel(e) })
    }
  }
  return out
}

/** 摘要里的任务状态：与右栏、详情一致的中文文案（in_progress 显示为"执行中"）；未知状态原样。 */
function statusText(status: string): string {
  return (TASK_STATUS_LABEL as Record<string, string | undefined>)[status] ?? status
}

function listCapped(items: string[]): string {
  return items.length <= MAX_LISTED ? items.join('、') : `${items.slice(0, MAX_LISTED).join('、')} 等 ${items.length} 项`
}

/** 同一会话的重复通知折叠窗口：10 分钟内标题（首行 markdown 标题）相同的 message_to_user 只展开最新一条 */
export const NOTICE_FOLD_MS = 10 * 60_000

const isNotice = (e: FlagshipEvent): boolean => e.kind === 'message_to_user' || e.kind === 'post_to_user'

/** 通知的标题：第一个非空行，且必须是 markdown 标题（# 开头）才参与折叠；否则返回 undefined。 */
function noticeTitle(e: FlagshipEvent): string | undefined {
  const first = e.text.split('\n').find((l) => l.trim() !== '')?.trim()
  return first?.startsWith('#') ? first : undefined
}

/**
 * 被后一条同类通知取代的 message_to_user 的 seq：同一 actor、标题相同，且与下一条间隔不超过 NOTICE_FOLD_MS
 * （连锁成立：A→B→C 各自间隔 10 分钟内，则 A、B 都被折叠，只展开 C）。入参需按 seq 升序。
 */
export function foldedNotices(events: readonly FlagshipEvent[]): Set<number> {
  const folded = new Set<number>()
  const last = new Map<string, FlagshipEvent>()
  for (const e of events) {
    if (!isNotice(e)) continue
    const title = noticeTitle(e)
    if (!title) continue
    const key = `${e.actor}\u0000${title}`
    const prev = last.get(key)
    if (prev && Date.parse(e.ts) - Date.parse(prev.ts) <= NOTICE_FOLD_MS) folded.add(prev.seq)
    last.set(key, e)
  }
  return folded
}

/** 折叠组的一行摘要：条数、时间范围由调用方展示；这里聚合任务 / 讨论 / 合并 / 会话 / 错误要点。 */
export function summarizeGroup(events: FlagshipEvent[], levels: ReadonlyMap<number, EventLevelInfo> = classifyEvents(events)): GroupSummary {
  const tasks = new Map<string, string | undefined>()
  const discussions = new Map<string, { created: boolean; replies: number; status?: string; pin?: string }>()
  let merged = 0
  let rejected = 0
  let routed = 0
  let releases = 0
  let interventions = 0
  let sessions = 0
  let notices = 0
  let hints = 0
  let agentMessages = 0

  for (const e of events) {
    switch (e.kind) {
      case 'message_to_user':
      case 'post_to_user':
        notices++ // 只可能是被折叠的重复通知
        break
      case 'notice':
        hints++ // 降噪后的提示（本机看板 TK-28）：组头计数，但不是告警
        break
      case 'task_created':
      case 'task_updated':
      case 'merge_requested':
      case 'merge_result': {
        const id = eventRef(e, TASK_ID)
        if (id) tasks.set(id, taskStatusOf(e) ?? tasks.get(id))
        const m = mergeOf(e)
        if (m?.result === 'rejected') rejected++
        else if (m && !m.intoParent) merged++
        break
      }
      case 'discussion_created':
      case 'discussion_replied':
      case 'discussion_status':
      case 'discussion_pin': {
        const id = eventRef(e, DISCUSSION_ID)
        if (!id) break
        const d = discussions.get(id) ?? { created: false, replies: 0 }
        if (e.kind === 'discussion_created') d.created = true
        else if (e.kind === 'discussion_replied') d.replies++
        else {
          const a = eventAction(e)
          if (a?.type === 'discussion_pin') d.pin = a.pinned ? 'Pin' : '取消 Pin'
          else if (a?.type === 'discussion_status') d.status = a.to
        }
        discussions.set(id, d)
        break
      }
      case 'agent_message':
        agentMessages++
        break
      case 'release':
        releases++
        break
      case 'intervention':
        interventions++
        break
      case 'routed':
        routed++
        break
      case 'session_started':
      case 'session_status':
        sessions++
        break
      default:
        break
    }
  }

  const segments: string[] = []
  if (tasks.size > 0) {
    segments.push(`任务 ${listCapped([...tasks].map(([id, st]) => (st ? `${id} → ${statusText(st)}` : id)))}`)
  }
  if (discussions.size > 0) {
    const parts = [...discussions].map(([id, d]) => {
      const bits = [d.created ? '新建' : '', d.replies > 0 ? `回复 ×${d.replies}` : '', d.status ? `→ ${d.status}` : '', d.pin ?? ''].filter(Boolean)
      return bits.length > 0 ? `${id} ${bits.join(' ')}` : id
    })
    segments.push(`讨论 ${listCapped(parts)}`)
  }
  if (merged > 0 || rejected > 0) {
    segments.push(`合并 ${[merged > 0 ? `${merged} 成功` : '', rejected > 0 ? `${rejected} 打回` : ''].filter(Boolean).join(' / ')}`)
  }
  if (releases > 0) segments.push(`发布 ×${releases}`)
  if (interventions > 0) segments.push(`干预 ×${interventions}`)
  if (routed > 0) segments.push(`转发 ×${routed}`)
  if (agentMessages > 0) segments.push(`会话间消息 ×${agentMessages}`)
  if (sessions > 0) segments.push(`会话 ×${sessions}`)
  if (notices > 0) segments.push(`重复通知 ×${notices}（已折叠）`)
  if (hints > 0) segments.push(`提示 ×${hints}`)
  // 告警来源：按级别与分类聚合，写明具体是什么（错误类别 / 任务号 / 输入编号），不再只写"错误 N"。
  const flagged = events.flatMap((e) => {
    const info = levels.get(e.seq)
    return info ? [info] : []
  })
  const uniq = (xs: string[]): string[] => [...new Set(xs)]
  const errs = flagged.filter((f) => f.category === 'error')
  if (errs.length > 0) segments.push(`✖ 错误 ${errs.length}（${listCapped(uniq(errs.map((f) => f.detail)))}）`)
  const rej = flagged.filter((f) => f.category === 'merge_rejected')
  if (rej.length > 0) segments.push(`⚠ 连续打回 ${rej.length}（${listCapped(uniq(rej.map((f) => f.detail)))}）`)
  const und = flagged.filter((f) => f.category === 'undelivered')
  if (und.length > 0) segments.push(`⚠ 未送达 ${und.length}（${listCapped(uniq(und.map((f) => f.detail)))}）`)
  const stalled = flagged.filter((f) => f.category === 'task_stalled')
  if (stalled.length > 0) segments.push(`⚠ 任务停摆 ${stalled.length}（${listCapped(uniq(stalled.map((f) => f.detail)))}）`)
  const severity: EventLevel | undefined = errs.length > 0 ? 'error' : flagged.length > 0 ? 'warn' : undefined

  return {
    count: events.length,
    from: events[0]?.ts ?? '',
    to: events[events.length - 1]?.ts ?? '',
    segments,
    alert: severity !== undefined,
    severity
  }
}

/** 连续的事件合成的一个折叠组。 */
export function foldEvents(events: FlagshipEvent[], levels: ReadonlyMap<number, EventLevelInfo>): Extract<TimelineItem, { type: 'group' }> {
  return { type: 'group', key: events[0]?.seq ?? 0, events, summary: summarizeGroup(events, levels), levels }
}

/** 哪些在时间线里单独显示：沟通消息、提问卡片等，以及 pinned 命中的（如待批准的 Monitor 事件）；被更新的同题通知取代的不算。 */
export function standsAlone(events: readonly FlagshipEvent[], pinned?: (e: FlagshipEvent) => boolean): (e: FlagshipEvent & { message?: true }) => boolean {
  const folded = foldedNotices(events)
  return (e) => (e.message === true || isExpandedKind(e.kind) || pinned?.(e) === true) && !folded.has(e.seq)
}
