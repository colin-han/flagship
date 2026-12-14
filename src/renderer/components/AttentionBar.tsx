import { useMemo } from 'react'
import { useStore } from '../store'
import { attentionItems } from '../attentionBar'

/**
 * 主入口输入框上方的「新消息」摘要条（TK-457 / TK-464）：有未读 agent 消息的讨论、有未读回复的任务。
 * 点击打开第一项的详情（打开即已读，条目随之消失）；没有未读事项时不显示。
 */
export function AttentionBar(): React.JSX.Element | null {
  const discussions = useStore((s) => s.discussions)
  const discussionReads = useStore((s) => s.discussionReads)
  const tasks = useStore((s) => s.tasks)
  const commentSeen = useStore((s) => s.commentSeen)
  const slug = useStore((s) => s.currentSlug)
  const openDetail = useStore((s) => s.openDetail)
  const items = useMemo(() => attentionItems({ discussions, discussionReads, tasks, commentSeen, slug }), [discussions, discussionReads, tasks, commentSeen, slug])
  if (items.length === 0) return null
  return (
    <div className="attention-bar" role="status" aria-label="新消息" data-testid="attention-bar">
      <span className="attention-bar-title">新消息</span>
      {items.map((it) => (
        <button key={it.kind} type="button" className={`attention-chip attention-${it.kind}`} title={`${it.title}\n点击打开第一项`} onClick={() => openDetail(it.ref)} data-testid={`attention-${it.kind}`}>
          {it.label}
        </button>
      ))}
    </div>
  )
}
