import { useEffect, useMemo } from 'react'
import { useStore } from '../store'
import { attentionItem } from '../attentionBar'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { KbdHint } from './KbdHint'

/** 快捷键一句话提示显示的时长（毫秒）。 */
const HINT_MS = 2500

/**
 * 主入口输入框上方的「等你回答」提醒条（TK-457 / TK-464 / TK-648）：只提醒等待回答且有未读 agent 消息的话题。
 * 点击打开第一项的详情（打开即已读，条目随之消失）；栏上一直显示 ⌘D（逐个打开等你回答的话题）。
 * 没有未读的等待回答话题时不显示，只有 ⌘D 没有可打开的话题时，才短暂显示一句提示。
 */
export function AttentionBar(): React.JSX.Element | null {
  const discussions = useStore((s) => s.discussions)
  const discussionReads = useStore((s) => s.discussionReads)
  const openDetail = useStore((s) => s.openDetail)
  const questionHint = useStore((s) => s.questionHint)
  const setQuestionHint = useStore((s) => s.setQuestionHint)
  const item = useMemo(() => attentionItem({ discussions, discussionReads }), [discussions, discussionReads])
  useEffect(() => {
    if (questionHint === null) return
    const timer = window.setTimeout(() => setQuestionHint(null), HINT_MS)
    return () => window.clearTimeout(timer)
  }, [questionHint, setQuestionHint])
  if (!item && questionHint === null) return null
  return (
    <div className="attention-bar" role="status" aria-label="等你回答" data-testid="attention-bar">
      <span className="attention-bar-title">等你回答</span>
      {item ? (
        <button type="button" className="attention-chip" title={`${item.title}\n点击打开第一项`} onClick={() => openDetail(item.ref)} data-testid="attention-discussion">
          {item.label}
        </button>
      ) : (
        <span className="attention-hint" data-testid="question-hint">
          {questionHint}
        </span>
      )}
      <KbdHint keys={shortcutKeys('questionCycle')} always className="kbd-hint-inline" />
    </div>
  )
}
