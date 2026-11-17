import { useEffect, useRef, useState } from 'react'
import { defaultExpanded, isEntryExpanded, isUserAuthor, parseDiscussionBody, previewText, relativeTime, scrollTargetIndex, setAllOverrides } from '@shared/discussionLog'
import { Markdown } from './Markdown'
import { useNow } from '../useNow'

/** 按作者名稳定地取一个色相，同一个会话在各处颜色一致。 */
export function authorHue(name: string): number {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360
  return h
}

/** 各讨论里用户手动展开 / 折叠过的记录（按讨论 id，仅内存：切换讨论再回来保持，重启即丢）。 */
const manualToggles = new Map<string, Map<number, boolean>>()

/** 讨论正文：问题陈述一张卡片（可折叠）+ 每条记录一张卡片，用户回复有不同底色；打开时滚到待回答的提问。 */
export function DiscussionLog({ id, body, status }: { id: string; body: string; status: string }): React.JSX.Element {
  const parsed = parseDiscussionBody(body)
  const now = useNow()
  const targetRef = useRef<HTMLDivElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const [, setRev] = useState(0)
  const rerender = (): void => setRev((v) => v + 1)
  const target = parsed ? scrollTargetIndex(parsed.entries, status) : -1

  // 只在打开某个讨论时滚动一次；之后新回复不抢走用户的阅读位置。
  useEffect(() => {
    if (targetRef.current) targetRef.current.scrollIntoView({ block: 'start' })
    else endRef.current?.scrollIntoView({ block: 'end' })
  }, [id])

  if (!parsed) return <Markdown>{body}</Markdown>
  const overrides = manualToggles.get(id) ?? new Map<number, boolean>()
  const defaults = defaultExpanded(parsed.entries, status)
  const open = (i: number): boolean => isEntryExpanded(i, defaults, overrides)
  const setOverrides = (m: Map<number, boolean>): void => {
    manualToggles.set(id, m)
    rerender()
  }
  const toggle = (i: number): void => setOverrides(new Map(overrides).set(i, !open(i)))
  const allOpen = parsed.entries.every((_, i) => open(i))

  return (
    <div className="dlog" data-testid="discussion-log">
      <section className="dcard dcard-question" data-testid="question-card">
        <header className="dcard-head">
          <span className="dcard-author">问题</span>
        </header>
        <div className="dcard-body">
          <Markdown>{parsed.question === '' ? '（无问题陈述）' : parsed.question}</Markdown>
        </div>
      </section>
      {parsed.entries.length === 0 ? <div className="empty-hint">还没有讨论记录</div> : null}
      {parsed.entries.length > 1 ? (
        <div className="dlog-tools">
          <button type="button" className="link-btn" onClick={() => setOverrides(setAllOverrides(parsed.entries.length, !allOpen))}>
            {allOpen ? '全部折叠' : '全部展开'}
          </button>
        </div>
      ) : null}
      {parsed.entries.map((e, i) => {
        const user = isUserAuthor(e.author)
        const expanded = open(i)
        return (
          <div key={i} ref={i === target ? targetRef : undefined} className={`dcard${user ? ' dcard-user' : ''}${expanded ? '' : ' dcard-folded'}`} data-testid="entry-card" data-author={e.author} data-expanded={expanded}>
            <header className="dcard-head dcard-head-toggle" role="button" tabIndex={0} aria-expanded={expanded} onClick={() => toggle(i)} onKeyDown={(ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), toggle(i))}>
              <span className="dcard-author" style={user ? undefined : { color: `hsl(${authorHue(e.author)} 60% 68%)` }}>
                <span className="caret">{expanded ? '▾' : '▸'}</span> {user ? '你' : e.author}
              </span>
              <time className="dcard-time" title={e.at}>
                {relativeTime(e.at, new Date(now))}
              </time>
            </header>
            {expanded ? (
              <div className="dcard-body entry-body">
                <Markdown>{e.body === '' ? '（空）' : e.body}</Markdown>
              </div>
            ) : (
              <div className="dcard-preview" onClick={() => toggle(i)}>
                {previewText(e.body) || '（空）'}
              </div>
            )}
          </div>
        )
      })}
      <div ref={endRef} />
    </div>
  )
}
