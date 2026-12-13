import type { Discussion, Task } from '@shared/types'
import { unreadReplies } from '@flagship/board-core'
import { isDiscussionUnread, type DiscussionReads } from '@flagship/board-core'
import { sortDiscussions } from './attention'
import { seenKey } from './commentLogic'

/**
 * 主入口输入框上方的「新消息」摘要条（TK-457 / TK-464）：只聚合未读的信息——有未读 agent 消息的讨论、有未读回复的任务。
 * 已读但未回答的讨论不在这里（右栏仍有「等待回答」标签）。Monitor 待批准与配置变更待确认各有自己的入口，不计入。
 * 只做聚合与跳转，不改各类事项的处理流程。
 */

export type AttentionKind = 'discussion' | 'comment'

export interface AttentionItem {
  kind: AttentionKind
  count: number
  /** 按钮文字，如「2 个讨论有新消息」 */
  label: string
  /** 点击打开的详情（openDetail 的 ref）：讨论 id 或任务 id */
  ref: string
  /** 悬停提示：逐项列出 */
  title: string
}

export interface AttentionInput {
  discussions: readonly Discussion[]
  discussionReads: Readonly<DiscussionReads>
  tasks: readonly Task[]
  commentSeen: Readonly<Record<string, number>>
  slug: string | null
}

const MAX_TITLE_LINES = 8

function titleOf(lines: readonly string[]): string {
  const shown = lines.slice(0, MAX_TITLE_LINES)
  return lines.length > MAX_TITLE_LINES ? [...shown, `…还有 ${lines.length - MAX_TITLE_LINES} 项`].join('\n') : shown.join('\n')
}

/** 未读事项；没有的类别不出现，顺序固定：讨论 → 任务回复。 */
export function attentionItems(x: AttentionInput): AttentionItem[] {
  const out: AttentionItem[] = []
  // 有未读 agent 消息的讨论（不再按 needs-user 筛选）：与右栏同序，点击打开第一个；打开即已读，条目随之消失
  const ds = sortDiscussions(x.discussions.filter((d) => isDiscussionUnread(d, x.discussionReads)))
  if (ds.length > 0) out.push({ kind: 'discussion', count: ds.length, label: `${ds.length} 个讨论有新消息`, ref: ds[0].id, title: titleOf(ds.map((d) => `${d.id} ${d.title}`)) })
  // 任务留言有未读的 agent 回复：点击打开第一个（打开详情即标记已读）
  const ts = x.tasks.filter((t) => unreadReplies(t, x.commentSeen[seenKey(x.slug, t.id)] ?? 0) > 0)
  if (ts.length > 0) out.push({ kind: 'comment', count: ts.length, label: `${ts.length} 个任务有新回复`, ref: ts[0].id, title: titleOf(ts.map((t) => `${t.id} ${t.title}`)) })
  return out
}
