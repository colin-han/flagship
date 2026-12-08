import { Fragment } from 'react'
import { findRefs } from '../refLinks'
import { useStore } from '../store'
import { useRefIndex } from '../useNames'

/**
 * 纯文本里的对象引用（TK-459）：与 Markdown 里的引用链接同一套识别，用于不经过 Markdown 渲染的文本
 * （Monitor 批次原文、计划任务运行记录的原因等）。只链接存在的对象，点击在详情面板打开。
 */
export function RefText({ text }: { text: string }): React.JSX.Element {
  const index = useRefIndex()
  const matches = findRefs(text, index)
  if (matches.length === 0) return <>{text}</>
  const parts: React.JSX.Element[] = []
  let pos = 0
  for (const m of matches) {
    if (m.start > pos) parts.push(<Fragment key={`t${pos}`}>{text.slice(pos, m.start)}</Fragment>)
    const ref = m.target.ref
    parts.push(
      <a
        key={`r${m.start}`}
        href={`#${ref}`}
        className="ref-link"
        title={m.target.title}
        data-ref={ref}
        onClick={(e) => {
          e.preventDefault()
          useStore.getState().openDetail(ref)
        }}
      >
        {text.slice(m.start, m.end)}
      </a>
    )
    pos = m.end
  }
  if (pos < text.length) parts.push(<Fragment key={`t${pos}`}>{text.slice(pos)}</Fragment>)
  return <>{parts}</>
}
