import { useEffect, useRef, useState } from 'react'
import { Who, useMentionDisplay } from '../useNames'
import { decorateMentions } from '../mentionLogic'
import { answeredForms, copyableBody, defaultExpanded, diffRows, editedVersionOf, entryFormKey, isEntryExpanded, isUserAuthor, parseDiscussionBody, parseForm, previewText, QUESTION_FORM_KEY, questionComments, questionEditedReason, questionRevisions, relativeTime, scrollTargetIndex, setAllOverrides, shortTime, stripForm, type DiffRow, type QuestionVersion } from '@flagship/board-core'
import type { TopicSource } from '@shared/discussionRepo'
import { topicSourceLabel } from '../repoDocLogic'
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
  onHtmlRevision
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
  /** html 主题下点「查看改动」：打开历史面板并选中第 n 次修改 */
  onHtmlRevision?(n: number): void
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
  // 问题陈述的修改记录（TK-131 / TK-297）：被改过（版本号 > 1）才加载历史版本；
  // 加载结果带上 (讨论, 版本) 标记：切换讨论 / 版本变化后旧结果自动失效，不需要在 effect 里同步 setState
  const [loaded, setLoaded] = useState<{ key: string; items: QuestionVersion[] } | null>(null)
  // 查看的是哪一项：数字 = 第 n 次修改，'initial' = 最初版本，'current' = 当前版本；null = 面板收起
  const [selection, setSelection] = useState<{ key: string; sel: HistorySel } | null>(null)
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
  const sel = selection?.key === historyKey ? selection.sel : null // null = 面板收起
  const panelOpen = sel !== null
  const revisions = questionRevisions(history, parsed?.question ?? '', topicSource)
  const latest = revisions.at(-1)
  const select = (v: HistorySel | null): void => setSelection(v === null ? null : { key: historyKey, sel: v })
  // 右键菜单里的「引用回复」：把该条记录引用进回复框并聚焦
  const quoteIntoReply = (text: string): void => {
    const st = useStore.getState()
    st.setDraft(id, appendQuote(st.drafts[id] ?? '', text))
    st.requestFocus(id)
  }
  const openRevision = (n: number): void => {
    if (htmlTopic) return onHtmlRevision?.(n)
    select(n)
    setMode('diff')
    questionRef.current?.scrollIntoView({ block: 'start' })
  }
  // Esc 先收起修改记录（捕获阶段拦下，不让详情面板跟着关闭）
  useEffect(() => {
    if (!panelOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setSelection(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [panelOpen])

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
        extra={(a) => (a.type === 'quote' ? (quoteIntoReply(a.text), true) : a.type === 'history' ? (select(questionVersion - 1), true) : false)}
      >
      <section ref={questionRef} className="dcard dcard-question" data-testid="question-card">
        <header className="dcard-head">
          <span className="dcard-author">主题</span>
          <button type="button" className="topic-version" data-testid="topic-version" disabled={questionVersion <= 1} title={questionVersion > 1 ? '查看历史版本与对比' : '还没有历史版本'} aria-expanded={panelOpen} onClick={() => select(panelOpen ? null : questionVersion - 1)}>
            v{questionVersion}
          </button>
          {latest ? <time className="dcard-time" title={latest.editedAt}>{shortTime(latest.editedAt)}</time> : null}
          <span className="topic-spacer" />
          {copyableBody(parsed.question) !== '' ? <CopyButton text={copyableBody(parsed.question)} label="复制主题" className="copy-head" /> : null}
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
            <button type="button" className="btn small" data-testid="question-history-toggle" aria-expanded={panelOpen} onClick={() => select(panelOpen ? null : questionVersion - 1)}>
              {panelOpen ? '收起修改记录' : '查看修改记录'}
            </button>
          </div>
        ) : null}
        <div className="dcard-body">
          <Markdown>{parsed.question === '' ? '（无问题陈述）' : stripForm(parsed.question) || '（无问题陈述）'}</Markdown>
          {formOf(QUESTION_FORM_KEY, parsed.question)}
        </div>
        {panelOpen ? (
          <QuestionHistory revisions={revisions} currentSource={topicSource} initialSource={revisions[0]?.beforeSource} initial={revisions[0]?.before} current={parsed.question} total={questionVersion - 1} sel={sel} mode={mode} onSelect={select} onMode={setMode} loading={history.length === 0} />
        ) : null}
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

type HistorySel = number | 'initial' | 'current'

/** 版本来源的小标记（绑定仓库文件的讨论）：来自提交 abc1234 / 草稿 / 已入库；没有来源信息为 null。 */
const sourceMeta = (source: TopicSource | undefined): React.ReactNode => {
  const label = topicSourceLabel(source)
  return label ? <span className="qh-source" data-testid="qh-source">{` · ${label}`}</span> : null
}

/** 差异的一行：新增绿底、删除红色删除线；同一行内改了几个词（mod）时只标出变化的词。 */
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

export function DiffRowView({ row }: { row: DiffRow }): React.JSX.Element {
  if (row.kind === 'mod' && row.parts) {
    return (
      <div className="qdiff-row">
        {row.parts.map((p, k) => (p.kind === 'same' ? <span key={k}>{p.text}</span> : p.kind === 'add' ? <ins key={k} className="qdiff-add">{p.text}</ins> : <del key={k} className="qdiff-del">{p.text}</del>))}
      </div>
    )
  }
  if (row.kind === 'add') return <div className="qdiff-row"><ins className="qdiff-add">{row.text || ' '}</ins></div>
  if (row.kind === 'del') return <div className="qdiff-row"><del className="qdiff-del">{row.text || ' '}</del></div>
  return <div className="qdiff-row">{row.text || ' '}</div>
}

/**
 * 问题陈述的修改记录（TK-297）：按时间倒序的竖向时间线——当前版本 → 第 N 次修改 … 第 1 次修改 → 最初版本；
 * 选中某次修改默认显示「这次改了什么」（该次前后两版的差异，高亮新增 / 删除），可切到「这一版全文」。
 */
function QuestionHistory({
  revisions,
  currentSource,
  initialSource,
  initial,
  current,
  total,
  sel,
  mode,
  onSelect,
  onMode,
  loading
}: {
  revisions: ReturnType<typeof questionRevisions>
  currentSource: TopicSource | undefined
  initialSource: TopicSource | undefined
  initial: string | undefined
  current: string
  total: number
  sel: HistorySel
  mode: 'diff' | 'full'
  onSelect(v: HistorySel | null): void
  onMode(m: 'diff' | 'full'): void
  loading: boolean
}): React.JSX.Element {
  const rev = typeof sel === 'number' ? revisions.find((r) => r.n === sel) : undefined
  const item = (key: string, active: boolean, onClick: () => void, title: string, meta?: React.ReactNode, reason?: string, testid?: string): React.JSX.Element => (
    <li key={key} className={`qh-item${active ? ' active' : ''}`}>
      <button type="button" className="qh-btn" aria-current={active} data-testid={testid} onClick={onClick}>
        <span className="qh-dot" aria-hidden />
        <span className="qh-title">{title}</span>
        {meta ? <span className="qh-meta">{meta}</span> : null}
      </button>
      {reason ? <div className="qh-reason">{reason}</div> : null}
    </li>
  )
  return (
    <div className="qhistory" data-testid="question-history">
      <div className="qhistory-head">
        <strong>修改记录</strong>
        <button type="button" className="link-btn" data-testid="question-history-close" onClick={() => onSelect(null)}>
          关闭（Esc）
        </button>
      </div>
      {loading ? <div className="hint">加载中…</div> : null}
      <ol className="qh-list" data-testid="question-history-list">
        {item('current', sel === 'current', () => onSelect('current'), '当前版本', sourceMeta(currentSource), undefined, 'qh-current')}
        {[...revisions].reverse().map((r) =>
          item(
            `r${r.n}`,
            sel === r.n,
            () => onSelect(r.n),
            `第 ${r.n} 次修改`,
            <>
              {shortTime(r.editedAt)} · <Who name={r.editedBy} plain />
              {sourceMeta(r.afterSource)}
            </>,
            r.reason,
            `qh-rev-${r.n}`
          )
        )}
        {initial !== undefined ? item('initial', sel === 'initial', () => onSelect('initial'), '最初版本', sourceMeta(initialSource), undefined, 'qh-initial') : null}
      </ol>
      {rev ? (
        <div className="qhistory-view" data-testid="question-history-view">
          <div className="qhistory-tabs" role="tablist" aria-label="查看方式">
            <button type="button" role="tab" aria-selected={mode === 'diff'} className={`qh-tab${mode === 'diff' ? ' active' : ''}`} data-testid="qh-mode-diff" onClick={() => onMode('diff')}>
              这次改了什么
            </button>
            <button type="button" role="tab" aria-selected={mode === 'full'} className={`qh-tab${mode === 'full' ? ' active' : ''}`} data-testid="qh-mode-full" onClick={() => onMode('full')}>
              查看这一版全文
            </button>
          </div>
          {mode === 'diff' ? (
            <>
              <div className="qdiff-legend">
                <ins className="qdiff-add">新增</ins> <del className="qdiff-del">删除</del> · 第 {rev.n} 次修改前后两版的差异
                <CopyButton text={copyableBody(rev.after)} label={`复制第 ${rev.n} 次修改后的版本`} className="copy-head" />
              </div>
              <div className="qdiff" data-testid="question-diff">
                {diffRows(rev.before, rev.after).map((row, k) => (
                  <DiffRowView key={k} row={row} />
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="qdiff-legend">
                第 {rev.n} 次修改之后的全文{rev.n === total ? '（即当前版本）' : ''}
                <CopyButton text={copyableBody(rev.after)} label={`复制第 ${rev.n} 次修改后的版本`} className="copy-head" />
              </div>
              <Markdown>{rev.after}</Markdown>
            </>
          )}
        </div>
      ) : sel === 'initial' && initial !== undefined ? (
        <div className="qhistory-view" data-testid="question-history-view">
          <div className="qdiff-legend">
            最初版本全文
            <CopyButton text={copyableBody(initial)} label="复制最初版本" className="copy-head" />
          </div>
          <Markdown>{initial}</Markdown>
        </div>
      ) : sel === 'current' ? (
        <div className="qhistory-view" data-testid="question-history-view">
          <div className="qdiff-legend">当前版本全文（即上方卡片里的内容）</div>
          <Markdown>{current}</Markdown>
        </div>
      ) : null}
    </div>
  )
}
