import { useEffect, useRef, useState } from 'react'
import { Who, useMentionDisplay } from '../useNames'
import { decorateMentions } from '../mentionLogic'
import type { QuestionVersion } from '@shared/discussionLog'
import { defaultExpanded, editedVersionOf, isEntryExpanded, isUserAuthor, lineDiff, parseDiscussionBody, previewText, relativeTime, scrollTargetIndex, setAllOverrides } from '@shared/discussionLog'
import { answeredForms, entryFormKey, parseForm, QUESTION_FORM_KEY, stripForm } from '@shared/discussionForm'
import { DiscussionForm } from './DiscussionForm'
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
export function DiscussionLog({ id, body, status, questionVersion = 1 }: { id: string; body: string; status: string; questionVersion?: number }): React.JSX.Element {
  const parsed = parseDiscussionBody(body)
  const mentionDisplay = useMentionDisplay()
  const now = useNow()
  const targetRef = useRef<HTMLDivElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const [, setRev] = useState(0)
  const rerender = (): void => setRev((v) => v + 1)
  const target = parsed ? scrollTargetIndex(parsed.entries, status) : -1
  // 问题陈述的历史版本（TK-131）：被改过（v2 起）才加载；selected = 正在查看的历史版本号，null = 面板收起
  // 加载结果带上 (讨论, 版本) 标记：切换讨论 / 版本变化后旧结果自动失效，不需要在 effect 里同步 setState
  const [loaded, setLoaded] = useState<{ key: string; items: QuestionVersion[] } | null>(null)
  const [selection, setSelection] = useState<{ key: string; version: number | 'open' } | null>(null)
  const [mode, setMode] = useState<'diff' | 'full'>('diff')
  const questionRef = useRef<HTMLElement>(null)
  const historyKey = `${id}:${questionVersion}`
  useEffect(() => {
    if (questionVersion <= 1) return
    let alive = true
    window.flagship
      .discussionQuestionHistory(id)
      .then((items) => alive && setLoaded({ key: historyKey, items }))
      .catch(() => alive && setLoaded({ key: historyKey, items: [] }))
    return () => {
      alive = false
    }
  }, [id, questionVersion, historyKey])
  const history = loaded?.key === historyKey ? loaded.items : []
  const sel = selection?.key === historyKey ? selection.version : null
  const selected = sel === 'open' ? (history.at(-1)?.version ?? null) : sel // null = 面板收起
  const panelOpen = sel !== null
  const setSelected = (v: number | null): void => setSelection(v === null ? null : { key: historyKey, version: v })
  const viewing = history.find((v) => v.version === selected)

  // 只在打开某个讨论时滚动一次；之后新回复不抢走用户的阅读位置。
  useEffect(() => {
    if (targetRef.current) targetRef.current.scrollIntoView({ block: 'start' })
    else endRef.current?.scrollIntoView({ block: 'end' })
  }, [id])

  if (!parsed) return <Markdown>{body}</Markdown>
  const answered = answeredForms(parsed.entries)
  /** 该位置带表单时渲染表单（已作答则只读回显），否则不渲染 */
  const formOf = (formKey: string, text: string): React.JSX.Element | null => {
    const questions = parseForm(text)
    if (!questions) return null
    return <DiscussionForm key={`${id}:${formKey}`} discussionId={id} formKey={formKey} questions={questions} answered={answered.get(formKey)} />
  }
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
      <section ref={questionRef} className="dcard dcard-question" data-testid="question-card">
        <header className="dcard-head">
          <span className="dcard-author">问题</span>
          {questionVersion > 1 ? (
            <button type="button" className="link-btn" data-testid="question-edited" title="问题陈述被修改过：点击查看历史版本" onClick={() => setSelection(panelOpen ? null : { key: historyKey, version: 'open' })}>
              已修改 · v{questionVersion}
            </button>
          ) : null}
        </header>
        <div className="dcard-body">
          <Markdown>{parsed.question === '' ? '（无问题陈述）' : stripForm(parsed.question) || '（无问题陈述）'}</Markdown>
          {formOf(QUESTION_FORM_KEY, parsed.question)}
        </div>
        {panelOpen ? (
          <div className="qhistory" data-testid="question-history">
            <ul className="qhistory-list">
              {history.map((v) => (
                <li key={v.version}>
                  <button type="button" className={`link-btn${v.version === selected ? ' active' : ''}`} onClick={() => setSelected(v.version)}>
                    v{v.version}
                  </button>{' '}
                  <span className="dcard-time">
                    {new Date(v.editedAt).toLocaleString()} · {v.editedBy}
                  </span>
                  <div className="qhistory-reason">{v.reason}</div>
                </li>
              ))}
              <li>
                <strong>v{questionVersion}</strong> <span className="dcard-time">（当前）</span>
              </li>
            </ul>
            {viewing ? (
              <div className="qhistory-view">
                <div className="dlog-tools">
                  <button type="button" className={`link-btn${mode === 'diff' ? ' active' : ''}`} onClick={() => setMode('diff')}>
                    与当前版本的差异
                  </button>
                  <button type="button" className={`link-btn${mode === 'full' ? ' active' : ''}`} onClick={() => setMode('full')}>
                    v{viewing.version} 全文
                  </button>
                </div>
                {mode === 'full' ? (
                  <Markdown>{viewing.question}</Markdown>
                ) : (
                  <pre className="qdiff" data-testid="question-diff">
                    {lineDiff(viewing.question, parsed.question).map((l, k) => (
                      <div key={k} className={`qdiff-${l.kind}`}>
                        {l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}
                        {l.text}
                      </div>
                    ))}
                  </pre>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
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
                <span className="caret">{expanded ? '▾' : '▸'}</span> {user ? '你' : <Who name={e.author} />}
              </span>
              <time className="dcard-time" title={e.at}>
                {relativeTime(e.at, new Date(now))}
              </time>
            </header>
            {expanded ? (
              <div className="dcard-body entry-body">
                <Markdown>{e.body === '' ? '（空）' : user ? decorateMentions(stripForm(e.body), mentionDisplay) || '（表单答复）' : stripForm(e.body) || '（表单答复）'}</Markdown>
                {formOf(entryFormKey(i), e.body)}
                {editedVersionOf(e.body) !== undefined ? (
                  <button
                    type="button"
                    className="link-btn"
                    data-testid="jump-to-diff"
                    onClick={() => {
                      // 该留言对应修改前的版本是 v<n-1>：打开历史面板并显示它与当前版本的差异，滚到问题卡片
                      setSelected((editedVersionOf(e.body) as number) - 1)
                      setMode('diff')
                      questionRef.current?.scrollIntoView({ block: 'start' })
                    }}
                  >
                    查看这次修改的差异
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="dcard-preview" onClick={() => toggle(i)}>
                {previewText(stripForm(e.body)) || (parseForm(e.body) ? '（表单）' : '（空）')}
              </div>
            )}
          </div>
        )
      })}
      <div ref={endRef} />
    </div>
  )
}
