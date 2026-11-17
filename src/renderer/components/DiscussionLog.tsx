import { useEffect, useRef, useState } from 'react'
import { isLongQuestion, isUserAuthor, parseDiscussionBody, relativeTime, scrollTargetIndex } from '@shared/discussionLog'
import { Markdown } from './Markdown'
import { useNow } from '../useNow'

/** 按作者名稳定地取一个色相，同一个会话在各处颜色一致。 */
export function authorHue(name: string): number {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360
  return h
}

/** 讨论正文：问题陈述一张卡片（可折叠）+ 每条记录一张卡片，用户回复有不同底色；打开时滚到待回答的提问。 */
export function DiscussionLog({ id, body, status }: { id: string; body: string; status: string }): React.JSX.Element {
  const parsed = parseDiscussionBody(body)
  const now = useNow()
  const targetRef = useRef<HTMLDivElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const target = parsed ? scrollTargetIndex(parsed.entries, status) : -1

  // 只在打开某个讨论时滚动一次；之后新回复不抢走用户的阅读位置。
  useEffect(() => {
    if (targetRef.current) targetRef.current.scrollIntoView({ block: 'start' })
    else endRef.current?.scrollIntoView({ block: 'end' })
  }, [id])

  if (!parsed) return <Markdown>{body}</Markdown>
  const long = isLongQuestion(parsed.question)

  return (
    <div className="dlog" data-testid="discussion-log">
      <section className="dcard dcard-question" data-testid="question-card">
        <header className="dcard-head">
          <span className="dcard-author">问题</span>
          {long ? (
            <button type="button" className="link-btn" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
              {expanded ? '收起' : '展开'}
            </button>
          ) : null}
        </header>
        <div className={`dcard-body${long && !expanded ? ' clamped' : ''}`}>
          <Markdown>{parsed.question === '' ? '（无问题陈述）' : parsed.question}</Markdown>
        </div>
      </section>
      {parsed.entries.length === 0 ? <div className="empty-hint">还没有讨论记录</div> : null}
      {parsed.entries.map((e, i) => {
        const user = isUserAuthor(e.author)
        return (
          <div key={i} ref={i === target ? targetRef : undefined} className={`dcard${user ? ' dcard-user' : ''}`} data-testid="entry-card" data-author={e.author}>
            <header className="dcard-head">
              <span className="dcard-author" style={user ? undefined : { color: `hsl(${authorHue(e.author)} 60% 68%)` }}>
                {user ? '你' : e.author}
              </span>
              <time className="dcard-time" title={e.at}>
                {relativeTime(e.at, new Date(now))}
              </time>
            </header>
            <div className="dcard-body entry-body">
              <Markdown>{e.body === '' ? '（空）' : e.body}</Markdown>
            </div>
          </div>
        )
      })}
      <div ref={endRef} />
    </div>
  )
}
