import type { Discussion } from '@shared/types'
import { isDiscussionUnread, type DiscussionReads } from '@flagship/board-core'
import { sortDiscussions } from './attention'

/**
 * 主入口输入框上方的「等你回答」提醒条（TK-457 / TK-464 / TK-648）：只提醒状态为等待回答（needs-user）且有未读 agent 消息的话题。
 * 其余话题（进行中、已定论等）的新消息不提醒；任务留言不能提问，不在这里（右栏任务条目有未读标记）。
 * 已读但还没回答的话题不在这里（右栏仍有「等待回答」标签）。Monitor 待批准与配置变更待确认各有自己的入口，不计入。
 * 只做聚合与跳转，不改各类事项的处理流程。
 */

export interface AttentionItem {
  /** 未读的等待回答话题数 */
  count: number
  /** 按钮文字：只有一个时为「D-n 标题」（过长截断），多个时为「N 个话题」 */
  label: string
  /** 点击打开的详情（openDetail 的 ref）：话题 id，即最近更新的那条 */
  ref: string
  /** 悬停提示：逐项列出 */
  title: string
}

export interface AttentionInput {
  discussions: readonly Discussion[]
  discussionReads: Readonly<DiscussionReads>
}

const MAX_TITLE_LINES = 8
const MAX_LABEL_CHARS = 28

function titleOf(lines: readonly string[]): string {
  const shown = lines.slice(0, MAX_TITLE_LINES)
  return lines.length > MAX_TITLE_LINES ? [...shown, `…还有 ${lines.length - MAX_TITLE_LINES} 项`].join('\n') : shown.join('\n')
}

/** 按字符（非字节）截断，超出加省略号。 */
function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

/** 等你回答的未读话题；没有返回 null。与右栏同序，点击打开第一个；打开即已读，条目随之消失。 */
export function attentionItem(x: AttentionInput): AttentionItem | null {
  const ds = sortDiscussions(x.discussions.filter((d) => d.status === 'needs-user' && isDiscussionUnread(d, x.discussionReads)))
  if (ds.length === 0) return null
  const [first] = ds
  return {
    count: ds.length,
    label: ds.length === 1 ? clip(`${first.id} ${first.title}`, MAX_LABEL_CHARS) : `${ds.length} 个话题`,
    ref: first.id,
    title: titleOf(ds.map((d) => `${d.id} ${d.title}`)),
  }
}
