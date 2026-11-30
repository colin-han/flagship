import type { Discussion, DiscussionStatus, Task } from '@shared/types'
import { stripForm } from '@shared/discussionForm'
import { markdownToPlainText } from './messageMenu'

/**
 * 详情面板与右栏列表的右键菜单（TK-302）：只汇集已有功能，菜单项写成纯函数，组件按 action 接到原有入口。
 * 危险操作（取消、归档等）一律不放进菜单。
 */
export type BoardMenuAction =
  | { type: 'copy'; text: string }
  | { type: 'open'; ref: string }
  | { type: 'pin'; id: string; pinned: boolean }
  | { type: 'set-status'; id: string; status: DiscussionStatus }
  | { type: 'unblock'; id: string }
  /** 讨论标为已读 / 未读（TK-306） */
  | { type: 'mark-read'; id: string; read: boolean }
  /** 把一段文字引用进回复框 / 留言框（草稿里追加 `> ` 引用） */
  | { type: 'quote'; text: string }
  | { type: 'history' }
  /** 文档行（TK-340）：Pin / 取消 Pin / 改名 / 在 Finder 中显示，由右栏组件自己处理 */
  | { type: 'artifact'; id: string; op: 'pin' | 'unpin' | 'rename' | 'reveal' }

export interface BoardMenuItem {
  key: string
  label: string
  action: BoardMenuAction
  separator?: boolean
}

const DISCUSSION_STATUSES: ReadonlyArray<[DiscussionStatus, string]> = [
  ['needs-user', '等待回答'],
  ['answered', '已回答'],
  ['discussing', '讨论中'],
  ['settled', '已定论']
]

/** 引用块：每行加 `> ` 前缀，末尾留空行方便接着写回复。 */
export function quoteMarkdown(text: string): string {
  const lines = text.trim().split('\n')
  return `${lines.map((l) => (l === '' ? '>' : `> ${l}`)).join('\n')}\n\n`
}

/** 把引用追加到已有草稿：草稿非空时先空一行。 */
export function appendQuote(draft: string, text: string): string {
  const base = draft.trimEnd()
  return `${base === '' ? '' : `${base}\n\n`}${quoteMarkdown(text)}`
}

/** 一段文字的"拷贝文字 / 拷贝为 Markdown"两项。 */
function copyItems(markdown: string, prefix = ''): BoardMenuItem[] {
  return [
    { key: `${prefix}copy-text`, label: '拷贝文字', action: { type: 'copy', text: markdownToPlainText(markdown) } },
    { key: `${prefix}copy-markdown`, label: '拷贝为 Markdown', action: { type: 'copy', text: markdown } }
  ]
}

/** 讨论详情里的一条记录（问题卡片 isQuestion=true 时多一个「查看修改记录」）。 */
export function discussionEntryItems(input: { body: string; isQuestion: boolean; edited: boolean }): BoardMenuItem[] {
  const md = stripForm(input.body).trim()
  const items = [...copyItems(md), { key: 'quote', label: '引用回复', action: { type: 'quote', text: md } satisfies BoardMenuAction }]
  if (input.isQuestion && input.edited) items.push({ key: 'history', label: '查看修改记录', action: { type: 'history' }, separator: true })
  return items
}

/** 任务详情里的留言：拷贝 + 回复（把该条留言引用进留言框）。 */
export function taskCommentItems(c: { n: number; body: string }): BoardMenuItem[] {
  return [...copyItems(c.body), { key: 'reply', label: '回复', action: { type: 'quote', text: `#${c.n} ${c.body}` } }]
}

/** 任务正文（含进展记录）：拷贝文字 / 拷贝为 Markdown。 */
export function taskBodyItems(body: string): BoardMenuItem[] {
  return copyItems(body)
}

/** 任务详情里的分支名、提交号等"一段文字"：拷贝。 */
export function copyValueItems(label: string, value: string): BoardMenuItem[] {
  return [{ key: 'copy-value', label: `拷贝${label}`, action: { type: 'copy', text: value } }]
}

/** 右栏讨论行：打开、Pin / 取消 Pin、标为已读 / 未读（传入已读信息时）、改状态（当前状态不列）、拷贝编号。 */
export function discussionRowItems(d: Pick<Discussion, 'id' | 'status' | 'pinned'>, read?: { hasAgentMessage: boolean; unread: boolean }): BoardMenuItem[] {
  return [
    { key: 'open', label: '打开', action: { type: 'open', ref: d.id } },
    { key: 'pin', label: d.pinned ? '取消 Pin' : 'Pin（置顶，不归档）', action: { type: 'pin', id: d.id, pinned: d.pinned !== true } },
    // 已读状态（TK-306）：有 agent 消息才有意义；未读时给「标为已读」，已读时给「标为未读」
    ...(read?.hasAgentMessage ? [{ key: 'mark-read', label: read.unread ? '标为已读' : '标为未读', action: { type: 'mark-read', id: d.id, read: read.unread } satisfies BoardMenuAction }] : []),
    ...DISCUSSION_STATUSES.filter(([s]) => s !== d.status).map(([s, label], i): BoardMenuItem => ({ key: `status-${s}`, label: `改状态：${label}`, action: { type: 'set-status', id: d.id, status: s }, ...(i === 0 ? { separator: true } : {}) })),
    { key: 'copy-id', label: '拷贝编号', action: { type: 'copy', text: d.id }, separator: true }
  ]
}

/** 右栏任务行：打开、解除挂起（仅挂起中）、拷贝编号、拷贝编号与标题。挂起 / 暂停需要填原因，在详情里操作，这里不重复。 */
export function taskRowItems(t: Pick<Task, 'id' | 'title' | 'status'>): BoardMenuItem[] {
  const items: BoardMenuItem[] = [{ key: 'open', label: '打开', action: { type: 'open', ref: t.id } }]
  if (t.status === 'blocked') items.push({ key: 'unblock', label: '解除挂起', action: { type: 'unblock', id: t.id } })
  items.push({ key: 'copy-id', label: '拷贝编号', action: { type: 'copy', text: t.id }, separator: true }, { key: 'copy-id-title', label: '拷贝编号与标题', action: { type: 'copy', text: `${t.id} ${t.title}` } })
  return items
}

/** 右栏阶段行：打开 Roadmap、拷贝编号。 */
export function phaseRowItems(phaseId: string, roadmapRef: string): BoardMenuItem[] {
  return [
    { key: 'open', label: '打开 Roadmap', action: { type: 'open', ref: roadmapRef } },
    { key: 'copy-id', label: '拷贝编号', action: { type: 'copy', text: phaseId }, separator: true }
  ]
}

/** 右栏文档行（TK-340）：打开、Pin / 取消 Pin、改名、在 Finder 中显示、拷贝路径。 */
export function artifactRowItems(doc: { id: string; pinned: boolean }): BoardMenuItem[] {
  return [
    { key: 'open', label: '打开', action: { type: 'open', ref: `artifact:${doc.id}` } },
    { key: 'pin', label: doc.pinned ? '取消 Pin' : 'Pin（置顶）', action: { type: 'artifact', id: doc.id, op: doc.pinned ? 'unpin' : 'pin' } },
    { key: 'rename', label: '改名…', action: { type: 'artifact', id: doc.id, op: 'rename' } },
    { key: 'reveal', label: '在 Finder 中显示', action: { type: 'artifact', id: doc.id, op: 'reveal' } },
    { key: 'copy-path', label: '拷贝路径', action: { type: 'copy', text: doc.id }, separator: true }
  ]
}
