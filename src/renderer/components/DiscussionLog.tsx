import { useEffect, useMemo, useRef, useState } from 'react'
import { Who, useMentionDisplay } from '../useNames'
import { decorateMentions } from '../mentionLogic'
import { answeredForms, copyableBody, defaultExpanded, editedVersionOf, entryFormKey, isEntryExpanded, isUserAuthor, parseDiscussionBody, parseForm, previewText, QUESTION_FORM_KEY, questionComments, questionEditedReason, relativeTime, scrollTargetIndex, setAllOverrides, shortTime, stripForm } from '@flagship/board-core'
import type { TopicSource } from '@shared/discussionRepo'
import { topicChanges } from '../topicDiff'
import { useTopicVersions } from '../useTopicVersions'
import { MarkedMarkdown } from './MarkedMarkdown'
import { OldVersionBanner, TopicBaselineSelect, TopicCompare, TopicVersionBody, TopicVersionCopy } from './TopicVersionViews'
import { DiscussionForm } from './DiscussionForm'
import { CopyButton } from './CopyButton'
import { Markdown } from './Markdown'
import { useNow } from '../useNow'
import { useStore } from '../store'
import { appendQuote, discussionEntryItems } from '../boardMenu'
import { MenuZone } from './BoardMenu'

/** 按作者名稳定地取一个色相，同一个会话在各处颜色一致。 */
export function authorHue(name: string): number {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360
  return h
}

/** 各讨论里用户手动展开 / 折叠过的记录（按讨论 id，仅内存：切换讨论再回来保持，重启即丢）。 */
const manualToggles = new Map<string, Map<number, boolean>>()

/** 讨论正文：问题陈述一张卡片（可折叠）+ 每条记录一张卡片，用户回复有不同底色；打开时滚到待回答的提问。 */
export function DiscussionLog({
  id,
  body,
  status,
  questionVersion = 1,
  htmlTopic,
  topicSlot,
  afterTopic,
  topicSource,
  onShowChange
}: {
  id: string
  body: string
  status: string
  questionVersion?: number
  /** html 主题（D-73）：主题由 topicSlot / 钉在顶部的组件渲染，这里不再画「主题」卡片 */
  htmlTopic?: boolean
  /** 讨论记录之前插入的内容（流式 html 主题块与历史面板） */
  topicSlot?: React.ReactNode
  /** 主题与讨论记录之间的内容（审查讨论的改动区）；有它时打开讨论停在顶部，先看改动 */
  afterTopic?: React.ReactNode
  /** 当前主题版本的来源（D-74，绑定仓库文件的讨论）：版本列表里标出来自仓库提交 / 草稿 / 已入库 */
  topicSource?: TopicSource
  /** html / 文本主题下点「查看改动」：主题不在本组件里渲染，由详情面板处理 */
  onShowChange?(baseline: number): void
}): React.JSX.Element {
  const parsed = parseDiscussionBody(body)
  const mentionDisplay = useMentionDisplay()
  const now = useNow()
  const targetRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const [, setRev] = useState(0)
  const rerender = (): void => setRev((v) => v + 1)
  const target = parsed ? scrollTargetIndex(parsed.entries, status) : -1
  // 主题的版本、对比基准（TK-131 / TK-297 / TK-570）
  const d = useStore((st) => st.discussions.find((x) => x.id === id))
  const topic = useTopicVersions(id, questionVersion, 'md', parsed?.question ?? '', topicSource)
  const [jump, setJump] = useState(0)
  const questionRef = useRef<HTMLElement>(null)
  const shownOf = (question: string): string => stripForm(question) || '（无问题陈述）'
  const shown = shownOf(parsed?.question ?? '')
  const before = topic.baseline !== null && topic.formatOf(topic.baseline) === 'md' ? topic.history.find((h) => h.version === topic.baseline)?.question : undefined
  const changes = useMemo(() => (htmlTopic || before === undefined ? undefined : topicChanges(shownOf(before), shown)), [htmlTopic, before, shown])
  const latest = topic.revisions.at(-1)
  // 右键菜单里的「引用回复」：把该条记录引用进回复框并聚焦
  const quoteIntoReply = (text: string): void => {
    const st = useStore.getState()
    st.setDraft(id, appendQuote(st.drafts[id] ?? '', text))
    st.requestFocus(id)
  }
  /** 讨论记录里的「查看改动」：基准设为那次修改之前的版本，滚到第一处标记 */
  const openRevision = (before: number): void => {
    topic.setBaseline(before)
    topic.setViewing(null)
    topic.setComparing(true)
    if (htmlTopic) return onShowChange?.(before)
    setJump((v) => v + 1)
    questionRef.current?.scrollIntoView({ block: 'start' })
  }

  // 只在打开某个讨论时滚动一次；之后新回复不抢走用户的阅读位置。
  const startAtTop = afterTopic !== undefined
  useEffect(() => {
    if (startAtTop) return
    if (targetRef.current) targetRef.current.scrollIntoView({ block: 'start' })
    else endRef.current?.scrollIntoView({ block: 'end' })
  }, [id, startAtTop])

  if (!parsed) return <Markdown>{body}</Markdown>
  const answered = answeredForms(parsed.entries)
  /** 该位置带表单时渲染表单（已作答则只读回显），否则不渲染 */
  const formOf = (formKey: string, text: string): React.JSX.Element | null => {
    const questions = parseForm(text)
    if (!questions) return null
    return <DiscussionForm key={`${id}:${formKey}`} discussionId={id} formKey={formKey} questions={questions} answered={answered.get(formKey)} />
  }
  // 提问评论（D-73）：已回答的收起成一行摘要，未回答的保持展开并高亮
  const comments = questionComments(body)
  const commentAt = new Map(comments.filter((c) => c.index >= 0).map((c) => [c.index, c]))
  const overrides = manualToggles.get(id) ?? new Map<number, boolean>()
  const defaults = defaultExpanded(parsed.entries, status)
  const open = (i: number): boolean => {
    const c = commentAt.get(i)
    if (c) return overrides.get(i) ?? !c.answered
    return isEntryExpanded(i, defaults, overrides)
  }
  const setOverrides = (m: Map<number, boolean>): void => {
    manualToggles.set(id, m)
    rerender()
  }
  const toggle = (i: number): void => setOverrides(new Map(overrides).set(i, !open(i)))
  const allOpen = parsed.entries.every((_, i) => open(i))

  return (
    <div ref={rootRef} className="dlog" data-testid="discussion-log">
      {topicSlot}
      {htmlTopic ? null : <MenuZone
        build={() => discussionEntryItems({ body: parsed.question, isQuestion: true, edited: questionVersion > 1 })}
        extra={(a) => (a.type === 'quote' ? (quoteIntoReply(a.text), true) : a.type === 'history' ? (topic.setMenuOpen(true), true) : false)}
      >
      <section ref={questionRef} className="dcard dcard-question" data-testid="question-card">
        <header className="dcard-head">
          <span className="dcard-author">主题</span>
          <button type="button" className="topic-version" data-testid="topic-version" disabled={questionVersion <= 1} title={questionVersion > 1 ? '查看历史版本与对比' : '还没有历史版本'} aria-expanded={topic.menuOpen} onClick={() => topic.setMenuOpen(true)}>
            v{questionVersion}
          </button>
          {latest ? <time className="dcard-time" title={latest.editedAt}>{shortTime(latest.editedAt)}</time> : null}
          <span className="topic-spacer" />
          {d ? <TopicBaselineSelect d={d} topic={topic} /> : null}
          {d ? <TopicVersionCopy d={d} topic={topic} version={topic.viewing ?? questionVersion} currentMd={parsed.question} label="复制主题" /> : null}
        </header>
        {questionVersion > 1 ? (
          <div className="qedited" data-testid="question-edited">
            <span className="qedited-text">
              主题已更新 {questionVersion - 1} 次
              {latest ? (
                <>
                  {' · 最近：'}
                  {shortTime(latest.editedAt)} <Who name={latest.editedBy} plain />：{latest.reason}
                </>
              ) : null}
            </span>
          </div>
        ) : null}
        {topic.viewing !== null ? <OldVersionBanner version={topic.viewing} onBack={() => topic.setViewing(null)} /> : null}
        <div className="dcard-body">
          {topic.viewing !== null ? (
            <div data-testid="old-version-body">
              {topic.formatOf(topic.viewing) === 'md' ? (
                <Markdown>{shownOf(topic.history.find((h) => h.version === topic.viewing)?.question ?? '')}</Markdown>
              ) : d ? (
                <TopicVersionBody d={d} topic={topic} version={topic.viewing} />
              ) : null}
            </div>
          ) : (
            <>
              <MarkedMarkdown text={shown} changes={changes} jump={jump} />
              {formOf(QUESTION_FORM_KEY, parsed.question)}
            </>
          )}
        </div>
        {d ? <TopicCompare d={d} topic={topic} currentMd={parsed.question} /> : null}
      </section>
      </MenuZone>}
      {afterTopic}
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
        const editedV = editedVersionOf(e.body)
        // 自动生成的「已修改问题陈述」留言：渲染成一行系统提示，点击跳到问题卡片并打开那次修改（TK-297）
        if (editedV !== undefined) {
          return <SysNote key={i} author={e.author} reason={questionEditedReason(e.body) ?? ''} at={e.at} now={now} onJump={() => openRevision(editedV - 1)} />
        }
        const qc = commentAt.get(i)
        return (
          <MenuZone key={i} build={() => discussionEntryItems({ body: e.body, isQuestion: false, edited: false })} extra={(a) => (a.type === 'quote' ? (quoteIntoReply(a.text), true) : false)}>
          <div ref={i === target ? targetRef : undefined} className={`dcard${user ? ' dcard-user' : ''}${expanded ? '' : ' dcard-folded'}${qc ? (qc.answered ? ' dcard-qc-answered' : ' dcard-qc-pending') : ''}`} data-testid={qc ? 'question-comment' : 'entry-card'} data-qc={qc ? (qc.resolution ?? 'pending') : undefined} data-entry-index={i} data-author={e.author} data-expanded={expanded}>
            {/* 复制按钮放在可折叠标题行之外：嵌在 role="button" 里读屏会忽略它 */}
            <div className="dcard-headrow">
              <header className="dcard-head dcard-head-toggle" role="button" tabIndex={0} aria-expanded={expanded} onClick={() => toggle(i)} onKeyDown={(ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), toggle(i))}>
                <span className="dcard-author" style={user ? undefined : { color: `hsl(${authorHue(e.author)} 60% 68%)` }}>
                  <span className="caret">{expanded ? '▾' : '▸'}</span> {user ? '你' : <Who name={e.author} />}
                </span>
                <time className="dcard-time" title={e.at}>
                  {relativeTime(e.at, new Date(now))}
                </time>
              </header>
                {copyableBody(e.body) !== '' ? <CopyButton text={copyableBody(e.body)} label="复制这条回复" className="copy-head" /> : null}
            </div>
            {expanded ? (
              <div className="dcard-body entry-body">
                <Markdown>{e.body === '' ? '（空）' : user ? decorateMentions(stripForm(e.body), mentionDisplay) || '（表单答复）' : stripForm(e.body) || '（表单答复）'}</Markdown>
                {formOf(entryFormKey(i), e.body)}
              </div>
            ) : (
              <div className="dcard-preview" data-testid={qc ? 'question-comment-summary' : undefined} onClick={() => toggle(i)}>
                {qc?.resolution === 'answered' ? `✓ 已回答 ${qc.questions.length} 题：${qc.summary ?? ''}` : null}
                {qc?.resolution === 'replied' ? '已在后续回复中答复' : null}
                {qc?.resolution === 'superseded' ? '已被新的提问取代' : null}
                {qc?.answered ? null : previewText(stripForm(e.body)) || (parseForm(e.body) ? '（表单）' : '（空）')}
              </div>
            )}
          </div>
          </MenuZone>
        )
      })}
      <div ref={endRef} />
    </div>
  )
}

/** 自动生成的「更新了主题」系统提示行：说明默认单行截断，悬停看全文，点击展开（TK-483） */
function SysNote({ author, reason, at, now, onJump }: { author: string; reason: string; at: string; now: number; onJump: () => void }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const toggle = (): void => setExpanded((v) => !v)
  return (
    <div className="dlog-sysnote" data-testid="question-edit-note" data-author={author}>
      <span aria-hidden>✎</span>
      <span
        className={`dlog-sysnote-text${expanded ? ' expanded' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        title={expanded ? undefined : reason}
        onClick={toggle}
        onKeyDown={(ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), toggle())}
      >
        <Who name={author} plain /> 更新了主题：{reason}
      </span>
      <time className="dcard-time" title={at}>
        {relativeTime(at, new Date(now))}
      </time>
      <button type="button" className="link-btn" data-testid="jump-to-diff" onClick={onJump}>
        查看改动
      </button>
    </div>
  )
}
