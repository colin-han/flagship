import { useMemo } from 'react'
import type { AgentRequest } from '@shared/agentControl'
import { useStore } from '../store'
import { attentionItems } from '../attentionBar'

/**
 * 主入口输入框上方的「待你处理」摘要条（TK-457 / onboarding O-6）：讨论等你回答、Monitor 待批准、配置变更待确认、任务有新回复。
 * 点击打开第一项的详情（配置变更的确认弹窗会自动出现，不需要跳转）；没有待处理事项时不显示。
 */
export function AttentionBar({ agentRequests }: { agentRequests: readonly AgentRequest[] }): React.JSX.Element | null {
  const discussions = useStore((s) => s.discussions)
  const monitors = useStore((s) => s.monitors)
  const tasks = useStore((s) => s.tasks)
  const commentSeen = useStore((s) => s.commentSeen)
  const slug = useStore((s) => s.currentSlug)
  const openDetail = useStore((s) => s.openDetail)
  const items = useMemo(() => attentionItems({ discussions, monitors, agentRequests, tasks, commentSeen, slug }), [discussions, monitors, agentRequests, tasks, commentSeen, slug])
  if (items.length === 0) return null
  return (
    <div className="attention-bar" role="status" aria-label="待你处理" data-testid="attention-bar">
      <span className="attention-bar-title">待你处理</span>
      {items.map((it) =>
        it.ref ? (
          <button key={it.kind} type="button" className={`attention-chip attention-${it.kind}`} title={`${it.title}\n点击打开第一项`} onClick={() => openDetail(it.ref as string)} data-testid={`attention-${it.kind}`}>
            {it.label}
          </button>
        ) : (
          <span key={it.kind} className={`attention-chip attention-${it.kind}`} title={`${it.title}\n确认弹窗会逐个显示`} data-testid={`attention-${it.kind}`}>
            {it.label}
          </span>
        )
      )}
    </div>
  )
}
