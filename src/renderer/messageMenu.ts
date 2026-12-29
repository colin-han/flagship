import type { FlagshipEvent } from '@shared/types'
import { entryBody, type TimelineEntry } from '@shared/timeline'
import { isReplyable } from '@shared/reply'
import { copyableBody } from '@flagship/board-core'

/** 消息菜单里最多列几个引用（TK-n / D-n / P-n）的"打开详情"。 */
export const MAX_REF_ITEMS = 3

export type MessageMenuAction =
  | { type: 'copy-text' }
  | { type: 'copy-markdown' }
  | { type: 'reply' }
  | { type: 'move' }
  | { type: 'detach-follow-up' }
  | { type: 'resend' }
  | { type: 'open-ref'; ref: string }
  | { type: 'open-session'; name: string }
  | { type: 'ack-issue' }

/** 带复制按钮的（TK-569）：沟通消息、提问和 agent 之间的消息；状态事件不加。 */
const COPYABLE_KINDS: ReadonlySet<FlagshipEvent['kind']> = new Set(['question_to_user', 'agent_message', 'user_input', 'message_to_user', 'post_to_user'])

/** 时间线消息复制按钮的内容，与右键菜单「拷贝为 Markdown」一致；不带按钮的、没有内容的返回 undefined。 */
export function eventCopyMarkdown(event: Pick<TimelineEntry, 'kind' | 'text' | 'body' | 'message'>): string | undefined {
  return event.message || COPYABLE_KINDS.has(event.kind) ? copyableBody(entryBody(event)) || undefined : undefined
}

export interface MessageMenuItem {
  key: string
  label: string
  action: MessageMenuAction
  /** 前面画分隔线 */
  separator?: boolean
}

export interface MessageMenuInput {
  event: Pick<FlagshipEvent, 'kind' | 'actor' | 'text' | 'ref' | 'followUpOf'> & { message?: true }
  /** 已被移走的消息：不再提供回复 / 移动 / 重发 */
  moved: boolean
  /** 能移到其他项目（canMoveInput 通过、不带目标对象，与行内按钮同一条件） */
  canMove: boolean
  /** 超时未转发、可重新发送（与行内"重新发送"按钮同一条件） */
  resendable: boolean
  /** 本项目会话名（含 Monitor）：发送者在其中时提供"打开会话" */
  sessionNames: readonly string[]
  /** 会话名 → 显示名（菜单文案用） */
  labelOf?: (name: string) => string
  /** 告警的问题标识（本机看板 TK-28）：error / notice 事件带它才有「知道了，以后不提醒」 */
  issueKey?: string
  /** 详情面板里：回复是把原文引用进输入框，显示为「引用回复」 */
  quote?: boolean
}

const REF_RE = /\b(?:TK|D|P)-\d+\b/g

/** 消息里引用的任务 / 讨论 / 阶段编号：事件自带的 ref 优先，其次正文里按出现顺序，去重，最多 MAX_REF_ITEMS 个。 */
export function messageRefs(event: Pick<FlagshipEvent, 'text' | 'ref'>): string[] {
  const out: string[] = []
  const add = (r: string): void => {
    if (!out.includes(r)) out.push(r)
  }
  if (event.ref && /^(?:TK|D|P)-\d+$/.test(event.ref)) add(event.ref)
  for (const m of event.text.matchAll(REF_RE)) add(m[0])
  return out.slice(0, MAX_REF_ITEMS)
}

/**
 * 把 markdown 转成纯文本（"拷贝文字"）：去掉代码围栏、标题 / 引用 / 列表前缀、加粗斜体与行内代码标记，
 * 链接保留文字、图片保留 alt。只做常见语法，不追求完整解析。
 */
export function markdownToPlainText(md: string): string {
  return md
    .replace(/^ {0,3}(`{3,}|~{3,}).*$/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^ {0,3}#{1,6}\s+/gm, '')
    .replace(/^ {0,3}>\s?/gm, '')
    .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(?<![*\w])([*_])(?!\s)(.+?)(?<!\s)\1(?![*\w])/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 时间线消息右键菜单的条目（TK-301）：只汇集已有功能。
 * 所有消息：拷贝文字、拷贝为 Markdown、回复（可回复的类型）；
 * 用户消息：移到其他项目…（TK-137）、重新发送（未送达，TK-31）；
 * 引用了任务 / 讨论 / 阶段：每个引用一项打开详情（最多 3 项）；
 * 发送者是本项目会话：打开该会话；
 * 带 issueKey 的 error / notice：知道了，以后不提醒（本机看板 TK-28）。
 */
export function messageMenuItems(input: MessageMenuInput): MessageMenuItem[] {
  const { event, moved } = input
  const copy: MessageMenuItem[] = [
    { key: 'copy-text', label: '拷贝文字', action: { type: 'copy-text' } },
    { key: 'copy-markdown', label: '拷贝为 Markdown', action: { type: 'copy-markdown' } }
  ]
  if ((event.message || isReplyable(event)) && !moved) copy.push({ key: 'reply', label: input.quote ? '引用回复' : '回复', action: { type: 'reply' } })

  const user: MessageMenuItem[] = []
  if (event.kind === 'user_input' && !moved) {
    if (event.followUpOf !== undefined) user.push({ key: 'detach-follow-up', label: '移出这个会话', action: { type: 'detach-follow-up' } })
    if (input.canMove) user.push({ key: 'move', label: '移到其他项目…', action: { type: 'move' } })
    if (input.resendable) user.push({ key: 'resend', label: '重新发送', action: { type: 'resend' } })
  }

  const open: MessageMenuItem[] = messageRefs(event).map((ref) => ({ key: `ref:${ref}`, label: `打开 ${ref}`, action: { type: 'open-ref', ref } }))
  if (input.sessionNames.includes(event.actor)) open.push({ key: 'session', label: `打开会话 ${input.labelOf?.(event.actor) ?? event.actor}`, action: { type: 'open-session', name: event.actor } })

  // 「知道了，以后不提醒」（本机看板 TK-28）：只有带 issueKey 的告警类事件才有；独立成组放在最后
  const ack: MessageMenuItem[] =
    input.issueKey !== undefined && (event.kind === 'error' || event.kind === 'notice')
      ? [{ key: 'ack-issue', label: '知道了，以后不提醒', action: { type: 'ack-issue' } }]
      : []

  const groups = [copy, user, open, ack].filter((g) => g.length > 0)
  return groups.flatMap((g, i) => (i === 0 ? g : [{ ...g[0]!, separator: true }, ...g.slice(1)]))
}
