import type { AgentRequest } from '@shared/agentControl'
import type { MonitorView } from '@shared/monitor'
import type { Discussion, Task } from '@shared/types'
import { unreadReplies } from '@shared/comments'
import { sortDiscussions } from './attention'
import { seenKey } from './commentLogic'
import { monitorRef } from './components/labels'

/**
 * 主入口「待你处理」摘要条（TK-457 / onboarding O-6）的纯逻辑：把分散在右栏、左栏、弹窗里的待处理事项按类聚合计数。
 * 只做聚合与跳转，不改各类事项的处理流程。
 */

export type AttentionKind = 'discussion' | 'monitor' | 'agent' | 'comment'

export interface AttentionItem {
  kind: AttentionKind
  count: number
  /** 按钮文字，如「2 个讨论等你回答」 */
  label: string
  /** 点击打开的详情（openDetail 的 ref）；配置变更确认没有 ref（确认弹窗会自动出现） */
  ref?: string
  /** 悬停提示：逐项列出 */
  title: string
}

export interface AttentionInput {
  discussions: readonly Discussion[]
  monitors: readonly MonitorView[]
  agentRequests: readonly AgentRequest[]
  tasks: readonly Task[]
  commentSeen: Readonly<Record<string, number>>
  slug: string | null
}

const MAX_TITLE_LINES = 8

function titleOf(lines: readonly string[]): string {
  const shown = lines.slice(0, MAX_TITLE_LINES)
  return lines.length > MAX_TITLE_LINES ? [...shown, `…还有 ${lines.length - MAX_TITLE_LINES} 项`].join('\n') : shown.join('\n')
}

/** 各类待处理事项；没有的类别不出现，顺序固定：讨论 → Monitor → 配置变更 → 任务回复。 */
export function attentionItems(x: AttentionInput): AttentionItem[] {
  const out: AttentionItem[] = []
  // 讨论等你回答：与右栏同序（needs-user 内按最近更新），点击打开第一个
  const ds = sortDiscussions(x.discussions.filter((d) => d.status === 'needs-user'))
  if (ds.length > 0) out.push({ kind: 'discussion', count: ds.length, label: `${ds.length} 个讨论等你回答`, ref: ds[0].id, title: titleOf(ds.map((d) => `${d.id} ${d.title}`)) })
  // Monitor 待批准：批准前 watch 脚本不会启动
  const ms = x.monitors.filter((m) => !m.config.approved && !m.config.archived)
  if (ms.length > 0) out.push({ kind: 'monitor', count: ms.length, label: `${ms.length} 个 Monitor 待批准`, ref: monitorRef(ms[0].name), title: titleOf(ms.map((m) => m.label)) })
  // agent 配置变更（C-n）待确认：确认弹窗按队列自动出现，这里只计数
  const rs = x.agentRequests.filter((r) => r.status === 'pending').sort((a, b) => a.seq - b.seq)
  if (rs.length > 0) out.push({ kind: 'agent', count: rs.length, label: `${rs.length} 个配置变更待确认`, title: titleOf(rs.map((r) => `${r.id} ${r.tool}（${r.callerLabel}）`)) })
  // 任务留言有未读的 agent 回复：点击打开第一个（打开详情即标记已读）
  const ts = x.tasks.filter((t) => unreadReplies(t, x.commentSeen[seenKey(x.slug, t.id)] ?? 0) > 0)
  if (ts.length > 0) out.push({ kind: 'comment', count: ts.length, label: `${ts.length} 个任务有新回复`, ref: ts[0].id, title: titleOf(ts.map((t) => `${t.id} ${t.title}`)) })
  return out
}
