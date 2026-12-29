import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DISPLAY_NAME_MAX, validateDisplayName, workerRef } from '@shared/workerIdentity'
import { composerKeyAction, composerKeyOf, isMacPlatform, sendButtonTitle, sendKeyHint } from '../composerLogic'
import { MultilineHint, useMultilineHint } from './MultilineHint'
import type { Discussion, DiscussionStatus, SessionConfig, SessionRuntime, Task } from '@shared/types'
import { useStore } from '../store'
import { copyValueItems, taskBodyItems } from '../boardMenu'
import { quoteInto } from '../quoteInto'
import { MenuZone } from './BoardMenu'
import { commentDraftKey } from '../commentLogic'
import { canComment, dependencyState, isDiscussionUnread, latestCommentN, parseDiscussionBody, pendingQuestionCount, questionComments, scrollTargetIndex, tasksLinkedTo, type QuestionVersion, IN_MAIN_LABEL, unmergedToMain } from '@flagship/board-core'
import { COMMENTS_CLOSED_TEXT } from '@shared/comments'
import { isTaskDone } from '../attention'
import { REJECTION_LABEL } from '@shared/rejection'
import { showsRejection } from '../rejectionLogic'
import { defaultModelOf } from '../settingsLogic'
import { Markdown } from './Markdown'
import { DiscussionTopic, type TopicHandle } from './DiscussionTopic'
import { DetailTimeline } from './timeline/DetailTimeline'
import type { TimelineHandle } from './timeline/Timeline'
import { ReviewPanel } from './ReviewPanel'
import { ReviewActions } from './ReviewActions'
import { useReview } from '../useReview'
import { ConclusionCard, DiscussionLinkedTasks, TaskLinkedDiscussions } from './DiscussionLinks'
import { HtmlTopicBlock, TextTopicBlock, useTopicInfo } from './HtmlTopic'
import { TopicCompare } from './TopicVersionViews'
import { useTopicVersions } from '../useTopicVersions'
import { RepoBindingBar, RepoCompare } from './RepoDocViews'
import { PopMenu, type PopMenuItem } from './PopMenu'
import { canCompareWithRepo } from '../repoDocLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { sessionConfigOf, sessionDetailSections } from '../workerForm'
import {
  detailKindOf,
  DISCUSSION_STATUS_LABEL,
  discussionStatusLabel,
  helpAnchorOf,
  MEMORY_REF_PREFIX,
  NEW_MONITOR_REF,
  MONITOR_REF_PREFIX,
  NEW_WORKER_REF,
  WORKER_REF_PREFIX
} from './labels'
import { DrawerTabBar, EffectTag, useDrawerTab, type DrawerTab } from './DrawerTabs'
import { MemoryPanel } from './MemoryPanel'
import { HelpPanel } from './HelpPanel'
import { RoadmapPanel } from './RoadmapPanel'
import { phaseOptions, taskPhaseNote } from '../phaseLogic'
import { GitDetail } from './GitDetail'
import { FileDetail } from './FileDetail'
import { fileRefTitle, parseFileRef } from '@shared/fileRefs'
import { parseGitRef } from '../gitLogic'
import { formatMergedAt, formatNotBefore, shortCommit } from '../taskDisplay'
import { effectiveReleaseBranch } from '@shared/release'
import { TASK_STATUS_LABEL } from './labels'
import { taskStatusText } from '../mainView'
import { MainConfirmCard, MainTaskLine, ParentTaskLine, SubtaskList } from './MainTaskSection'
import {
  DRAWER_DEFAULT_RATIO,
  DRAWER_RATIO_KEY,
  canDockBesideBoard,
  canGoBack,
  canGoForward,
  detailPinTarget,
  discussionPanelTitle,
  isFocusInDrawer,
  loadDrawerRatio,
  pinnedWidthLimit,
  ratioOfWidth,
  shouldCloseOnOutsideMouseDown,
  widthFromPointer,
  widthFromRatio
} from '../drawerLogic'
import type { DetailNav } from '../drawerLogic'
import { CommitCopy, TaskChangesSection } from './TaskChangesSection'
import { WorkerConfigForm, type WorkerConfigValue } from './WorkerConfigForm'
import { modelView } from '../modelView'
import { scheduleBadge } from '../scheduleLogic'
import { TaskBlockEditor } from './TaskBlockEditor'
import { TaskFold } from './TaskFold'
import { TaskTimingEditor } from './TaskTimingEditor'
import { timingHold } from '../taskTimingLogic'
import { TaskDispatchEditor } from './TaskDispatchEditor'
import { TaskResourceSection } from './TaskResourceSection'
import { useNow } from '../useNow'
import { SchedulerDetail } from './SchedulerDetail'
import { NewMonitorForm, MonitorPanel } from './MonitorPanel'
import { KbdHint } from './KbdHint'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { isAppActor } from '@shared/actors'
import { useFocusRequest } from '../useFocusRequest'
import { Who, useHumanize, useLabel, useOtherDisplayNames } from '../useNames'
import { useTypingPing } from '../useTypingPing'
import { useDetailAttachments } from '../useDetailAttachments'
import { AttachmentStrip } from './Attachments'
import { isNextQuestionKey, isPrevQuestionKey, nextQuestionId, prevQuestionId, splitDiscussions } from '../discussionArchive'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const person = (name: string): React.JSX.Element => (isAppActor(name) ? <>系统</> : <Who name={name} />)

function Field({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <span className="field-value">{children}</span>
    </div>
  )
}

function DiscussionDetail({ d }: { d: Discussion }): React.JSX.Element {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const draft = useStore((s) => s.drafts[d.id] ?? '')
  useTypingPing(draft)
  const setDraftFor = useStore((s) => s.setDraft)
  const setDraft = (text: string): void => setDraftFor(d.id, text)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const subscribers = d.subscribers.filter((n) => !isAppActor(n))
  const dirty = draft.trim() !== '' || busy
  // 审查讨论（D-122）：没结束时，底部输入框写整体意见，与按行意见一起提交
  const review = useReview(d)
  const reviewing = d.review === true && d.status !== 'settled' && d.status !== 'closed'
  const blockingProps = useRestartBlocker(`discussion-reply:${d.id}`, dirty)
  const discussions = useStore((st) => st.discussions)
  const events = useStore((st) => st.events)
  const openDetail = useStore((st) => st.openDetail)
  const now = useNow()
  const questionOrder = useMemo(() => splitDiscussions(discussions, events, now).active, [discussions, events, now])
  const nextId = useMemo(() => nextQuestionId(questionOrder, d.id), [questionOrder, d.id])
  const prevId = useMemo(() => prevQuestionId(questionOrder, d.id), [questionOrder, d.id])
  // 待回答提示条（TK-396）：与「绑定仓库文件」同一行，点击滚到第一条待回答的提问
  const scrollRef = useRef<HTMLDivElement>(null)
  const timelineRef = useRef<TimelineHandle>(null)
  const topicRef = useRef<TopicHandle>(null)
  const tasks = useStore((st) => st.tasks)
  const linked = useMemo(() => tasksLinkedTo(d.id, tasks).map((t) => t.id), [tasks, d.id])
  const query = useMemo(() => ({ of: d.id, ...(linked.length > 0 ? { eventsOf: linked } : {}) }), [d.id, linked])
  // 打开时：审查讨论停在顶部先看改动；等你回答的停在那条提问；其余到最新一条
  const [start] = useState(() => {
    const entries = parseDiscussionBody(d.body)?.entries ?? []
    if (d.review || entries.length === 0) return 'stay' as const
    return d.status === 'needs-user' ? { no: scrollTargetIndex(entries, d.status) + 1 } : ('bottom' as const)
  })
  const comments = useMemo(() => questionComments(d.body), [d.body])
  const pendingComments = comments.filter((c) => !c.answered)
  const pendingCount = pendingQuestionCount(comments)
  const jumpToPending = useCallback((): void => {
    const first = pendingComments[0]
    if (!first) return
    if (first.index < 0) scrollRef.current?.querySelector('[data-testid="question-card"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    else timelineRef.current?.jumpToNo(first.index + 1, { mark: false })
  }, [pendingComments])

  // 草稿存在 store（按讨论 id），切换不会丢。
  const gotoNext = useCallback((): void => {
    if (nextId !== undefined) openDetail(nextId)
  }, [nextId, openDetail])
  const gotoPrev = useCallback((): void => {
    if (prevId !== undefined) openDetail(prevId)
  }, [prevId, openDetail])

  // Cmd+Shift+↓ / ↑：面板（讨论详情）打开期间生效，含回复框内；捕获阶段处理，面板未打开时不挂载即不拦截。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (isNextQuestionKey(e)) {
        e.preventDefault()
        e.stopPropagation()
        gotoNext()
      } else if (isPrevQuestionKey(e)) {
        e.preventDefault()
        e.stopPropagation()
        gotoPrev()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [gotoNext, gotoPrev])

  // html 主题（D-73）：流式放进滚动区、固定 16:9 钉在顶部；历史版本并排对比
  const topicInfo = useTopicInfo(d)
  const slug = useStore((s) => s.currentSlug) ?? ''
  const [compareOpen, setCompareOpen] = useState(false)
  const version = d.questionVersion ?? 1
  // html / 文本主题不在讨论正文组件里渲染，版本与对比基准在这里管（TK-570）
  const topic = useTopicVersions(d.id, version, d.topicFormat ?? 'md', '', d.topicSource)
  const [jump, setJump] = useState(0)
  const topicUpdatedAt = topic.history.length > 0 ? (topic.history[topic.history.length - 1] as QuestionVersion).editedAt : d.createdAt
  const htmlTopicNode =
    d.topicFormat === 'html' ? (
      <>
        {topicInfo ? <HtmlTopicBlock d={d} info={topicInfo} slug={slug} updatedAt={topicUpdatedAt} topic={topic} /> : <div className="hint">主题加载中…</div>}
      </>
    ) : d.topicFormat === 'text' ? (
      <TextTopicBlock d={d} updatedAt={topicUpdatedAt} topic={topic} jump={jump} />
    ) : null
  const historyNode = d.topicFormat === 'html' || d.topicFormat === 'text' ? <TopicCompare d={d} topic={topic} /> : null
  const pinnedTopic = topicInfo?.layout === 'fixed-16:9'

  const replyRef = useRef<HTMLTextAreaElement>(null)
  const replyHint = useMultilineHint()
  useFocusRequest(d.id, replyRef)
  const att = useDetailAttachments(d.id, draft, setDraft, replyRef)

  // 整体意见也边写边存：关窗口、重启 app 后还在；存的是带图片路径的完整文字
  const overallSaved = useRef<string | null>(null)
  const overallTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savedOverall = review.view?.overallDraft
  useEffect(() => {
    if (!reviewing || savedOverall === undefined || overallSaved.current !== null) return
    overallSaved.current = savedOverall
    if (savedOverall !== '' && (useStore.getState().drafts[d.id] ?? '') === '') setDraftFor(d.id, savedOverall)
  }, [reviewing, savedOverall, d.id, setDraftFor])
  const overallText = draft.trim() === '' ? '' : att.build()
  useEffect(() => {
    if (!reviewing || overallSaved.current === null || overallSaved.current === overallText) return
    const save = (): void => {
      overallTimer.current = undefined
      overallSaved.current = overallText
      window.flagship.reviewSaveOverall(d.id, overallText).catch((e: unknown) => setError(`保存意见草稿失败：${errMsg(e)}`))
    }
    overallTimer.current = setTimeout(save, 400)
    return () => clearTimeout(overallTimer.current)
  }, [reviewing, overallText, d.id])

  // 关闭（作废）必须写原因：选「已关闭」先展开原因输入，确认后才提交（TK-469）
  const [closing, setClosing] = useState<string | null>(null)
  const changeStatus = async (status: DiscussionStatus, reason?: string): Promise<void> => {
    setError(null)
    try {
      await window.flagship.setDiscussionStatus(d.id, status, reason)
      setClosing(null)
      await refreshBoard()
    } catch (e) {
      setError(`修改状态失败：${errMsg(e)}`)
    }
  }

  // 状态修改菜单：当前状态置灰（active），其余四项直接设置
  const statusMenuBtn = useRef<HTMLButtonElement>(null)
  const [statusMenu, setStatusMenu] = useState<{ x: number; y: number } | null>(null)
  const [metaOpen, setMetaOpen] = useState(false)
  const openStatusMenu = (): void => {
    const r = statusMenuBtn.current?.getBoundingClientRect()
    setStatusMenu(r ? { x: r.left, y: r.bottom + 2 } : { x: 0, y: 0 })
  }
  // 审查讨论只能放弃（关闭），或把放弃了的重新打开；已合入由 app 写入，不能手动改
  const statusChoices: DiscussionStatus[] = d.review ? (reviewing ? ['closed'] : d.status === 'closed' && review.view?.outcome?.kind !== 'converted' ? ['discussing'] : []) : (Object.keys(DISCUSSION_STATUS_LABEL) as DiscussionStatus[])
  const statusMenuItems: PopMenuItem[] = statusChoices.map((s) => ({
    key: s,
    label: `${s === d.status ? '✓ ' : ''}标为「${discussionStatusLabel({ status: s, review: d.review })}」`,
    active: s === d.status,
    testId: `discussion-status-${s}`,
    onClick: () => {
      if (s === d.status) return
      if (s === 'closed') setClosing('')
      else void changeStatus(s)
    }
  }))

  const submitCount = review.pending + (draft.trim() === '' ? 0 : 1)
  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (busy || (reviewing ? submitCount === 0 : !body)) return
    setBusy(true)
    setError(null)
    try {
      const full = att.build() // 带图片时，路径以 Markdown 附在末尾（TK-168）
      if (reviewing) {
        clearTimeout(overallTimer.current)
        await review.flush()
        await window.flagship.reviewSubmit(d.id, body === '' ? '' : full)
        overallSaved.current = ''
        review.reset()
      } else await window.flagship.replyDiscussion(d.id, full)
      att.done()
      setDraft('')
      await refreshBoard()
    } catch (e) {
      setError(`回复失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="drawer-meta">
        <div className="discussion-meta-bar" data-testid="discussion-meta-bar">
          {/* 状态只读徽标；修改状态要经「⋯」菜单，避免误改（TK-454） */}
          <span className={`tag tag-${d.status}`} data-testid="discussion-status">{review.view?.outcome?.kind === 'converted' && d.status === 'closed' ? `已转为任务 ${review.view.outcome.taskId}` : discussionStatusLabel(d)}</span>
          <button ref={statusMenuBtn} type="button" className="btn small" aria-haspopup="menu" aria-label="讨论操作菜单" title="修改状态" data-testid="discussion-status-menu-btn" disabled={statusChoices.length === 0} onClick={openStatusMenu}>
            ⋯
          </button>
          <button type="button" className="btn small meta-toggle" aria-expanded={metaOpen} data-testid="discussion-meta-toggle" onClick={() => setMetaOpen((v) => !v)}>
            {metaOpen ? '收起详情 ▴' : '详情 ▾'}
          </button>
        </div>
        {closing !== null ? (
          <form className="discussion-close-form" data-testid="discussion-close-form" onSubmit={(e) => { e.preventDefault(); if (closing.trim() !== '') void changeStatus('closed', closing) }}>
            <input
              autoFocus
              value={closing}
              placeholder="关闭原因（必填）：不再讨论、没有结论"
              data-testid="discussion-close-reason"
              onChange={(e) => setClosing(e.target.value)}
            />
            <button type="submit" className="btn small" disabled={closing.trim() === ''} data-testid="discussion-close-confirm">确认关闭</button>
            <button type="button" className="btn small" onClick={() => setClosing(null)}>取消</button>
          </form>
        ) : null}
        {error ? <div className="composer-error">{error}</div> : null}
        {statusMenu ? <PopMenu anchor={statusMenu} items={statusMenuItems} onClose={() => setStatusMenu(null)} /> : null}
        {metaOpen ? (
          <>
            <div className="drawer-people" data-testid="drawer-people">
              <Field label="发起">{person(d.createdBy)}</Field>
              {subscribers.length > 0 ? <Field label="参与">{subscribers.map((n, i) => (
                <Fragment key={n}>{i > 0 ? '、' : null}<Who name={n} /></Fragment>
              ))}</Field> : null}
            </div>
            {d.linkedDocs.length > 0 ? <Field label="关联文档">{d.linkedDocs.join('、')}</Field> : null}
          </>
        ) : null}
      </div>
      {/* 审查讨论不能绑定仓库文件：没有待回答的提问时整条不显示 */}
      {d.review && pendingComments.length === 0 ? null : <RepoBindingBar d={d} compareOpen={compareOpen} onToggleCompare={() => setCompareOpen((v) => !v)} banner={pendingComments.length > 0 ? { count: pendingComments.length, total: pendingCount, onJump: jumpToPending } : undefined} />}
      {pinnedTopic ? htmlTopicNode : null}
      <div className="drawer-scroll" ref={scrollRef}>
        {compareOpen && canCompareWithRepo(d) ? <RepoCompare d={d} onClose={() => setCompareOpen(false)} /> : null}
        <DiscussionLinkedTasks d={d} />
        <ConclusionCard d={d} />
        <div className="dlog" data-testid="discussion-log">
        <DiscussionTopic
          ref={topicRef}
          id={d.id}
          body={d.body}
          questionVersion={d.questionVersion ?? 1}
          htmlTopic={d.topicFormat === 'html' || d.topicFormat === 'text'}
          topicSlot={
            <>
              {pinnedTopic ? null : htmlTopicNode}
              {historyNode}
            </>
          }
          afterTopic={d.review ? <ReviewPanel review={review} open={reviewing} /> : undefined}
          topicSource={d.topicSource}
          onShowChange={(baseline) => {
            topic.setBaseline(baseline)
            topic.setComparing(true)
            setJump((v) => v + 1)
          }}
        />
          <DetailTimeline ref={timelineRef} scrollerRef={scrollRef} scope={d.id} query={query} start={start} onReply={(text) => quoteInto(d.id, d.id, text)} onRevision={(before) => topicRef.current?.openRevision(before)} empty={<div className="empty-hint">还没有讨论记录</div>} />
        </div>
      </div>
      <div className="drawer-reply">
        <AttachmentStrip images={att.images} onRemove={att.remove} />
        <div className="composer-field">
          <MultilineHint hint={replyHint} />
          <textarea
            {...blockingProps}
            {...att.handlers}
            ref={replyRef}
            rows={4}
            value={draft}
            placeholder={reviewing ? '整体意见（与按行意见一起提交；支持 Markdown，可粘贴图片，Enter 提交，Shift+Enter 换行）' : '回复（支持 Markdown，可粘贴图片，Enter 发送，Shift+Enter 换行）'}
            onChange={(e) => att.onTextChange(e.target.value)}
            onKeyDown={(e) => {
              replyHint.noteKey(composerKeyOf(e), draft)
              const action = composerKeyAction(composerKeyOf(e), false, draft) // 单行 Enter 发送，多行 ⌘/Ctrl+Enter 发送（TK-255）
              if (action === 'send' || action === 'swallow') e.preventDefault()
              if (action === 'send') void send()
            }}
          />
        </div>
        <div className="drawer-reply-bar">
          {error || att.error ? <span className="composer-error">{error ?? att.error}</span> : <span />}
          {review.view && (reviewing || review.view.outcome?.kind === 'merged') ? <ReviewActions view={review.view} pending={submitCount} /> : null}
          <button type="button" className="btn primary" title={sendButtonTitle(draft, isMacPlatform())} disabled={busy || (reviewing ? submitCount === 0 : draft.trim() === '')} data-testid={reviewing ? 'review-submit' : undefined} onClick={() => void send()}>
            {reviewing ? (submitCount > 0 ? `提交 ${submitCount} 条意见` : '提交意见') : '发送'} <span className="send-hint" data-testid="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
          </button>
        </div>
      </div>
    </>
  )
}

/** 最近一次打回的结构化原因：类型标签、冲突文件、可折叠的检查输出。 */
function RejectionCard({ t }: { t: Task }): React.JSX.Element | null {
  const r = t.lastRejection
  if (!r || !showsRejection(t)) return null
  return (
    <div className="drawer-rejection" data-testid="rejection-card">
      <div className="rejection-head">
        <span className="tag tag-neutral">打回：{REJECTION_LABEL[r.reason]}</span>
        <span className="hint">{new Date(r.at).toLocaleString('zh-CN', { hour12: false })}</span>
      </div>
      {r.conflicts && r.conflicts.length > 0 ? (
        <ul>
          {r.conflicts.map((f) => (
            <li key={f} className="mono">
              {f}
            </li>
          ))}
        </ul>
      ) : null}
      {r.note ? <div className="rejection-note">{r.note}</div> : null}
      {r.checkOutput ? (
        <details>
          <summary>检查输出</summary>
          <pre className="rejection-output">{r.checkOutput}</pre>
        </details>
      ) : null}
    </div>
  )
}

function TaskDetail({ t }: { t: Task }): React.JSX.Element {
  const humanize = useHumanize()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const query = useMemo(() => ({ of: t.id }), [t.id])
  // 打开详情就算看过留言：清除右栏的未读回复角标
  const markSeen = useStore((s) => s.markCommentsSeen)
  const latest = latestCommentN(t)
  useEffect(() => {
    if (latest > 0) markSeen(t.id, latest)
  }, [t.id, latest, markSeen])
  const releaseBranch = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)))
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [markError, setMarkError] = useState<string | null>(null)
  const hasRelease = releaseBranch !== undefined
  const schedule = scheduleBadge(t, useNow())
  const allTasks = useStore((s) => s.tasks)
  const openDetail = useStore((s) => s.openDetail)
  const dep = t.dependsOn?.length ? dependencyState(t, allTasks) : undefined
  const depStatusText = (id: string, status: Task['status']): string => {
    const x = allTasks.find((a) => a.id === id)
    return x && unmergedToMain(x, allTasks) ? IN_MAIN_LABEL : TASK_STATUS_LABEL[status]
  }
  const phases = useStore((s) => s.phases)
  const phaseNote = taskPhaseNote(t, phases)
  const [phaseError, setPhaseError] = useState<string | null>(null)
  const changePhase = (value: string): void => {
    setPhaseError(null)
    window.flagship
      .setTaskPhase(t.id, value === '' ? null : value)
      .then(() => refreshBoard())
      .catch((e: unknown) => setPhaseError(`修改阶段失败：${errMsg(e)}`))
  }
  return (
    <>
      <div className="task-summary" data-testid="task-summary">
        <div className="task-summary-chips">
          <span className={`tag ${t.status === 'blocked' ? 'tag-blocked' : 'tag-neutral'}`} data-testid="task-status">{taskStatusText(t, allTasks, hasRelease)}</span>
          <span className="tag tag-neutral" data-testid="task-priority" title="优先级">{t.priority}</span>
          {t.level ? <span className="tag tag-neutral" data-testid="task-level" title="难度级别">L{t.level}</span> : null}
          {t.selfAssigned ? <span className="tag tag-neutral" data-testid="task-self-assigned" title="architect 自己执行，不进派单">architect 执行</span> : null}
          <span className="task-summary-who" title="负责人">{t.assignee ? <Who name={t.assignee} /> : '未认领'}</span>
          {phases.length > 0 || t.phase ? (
            <span className="task-summary-phase" data-testid="task-phase">
              <select value={t.phase ?? ''} onChange={(e) => changePhase(e.target.value)} aria-label="所属阶段">
                {phaseOptions(phases, t.phase).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              {phaseNote ? <span className={`tag ${phaseNote.kind === 'future' ? 'tag-waiting tag-neutral' : 'tag-neutral'}`} data-testid="task-phase-note"> {phaseNote.text}</span> : null}
              {phaseError ? <span className="field-error"> {phaseError}</span> : null}
            </span>
          ) : null}
        </div>
        {dep ? (
          <div className="task-summary-line" data-testid="dep-list">
            <span className="field-label">⛓ 依赖</span>
            {dep.items.map((i, n) => (
              <span key={i.id}>
                {n > 0 ? '、' : ''}
                <a href="#" className="mono" onClick={(e) => { e.preventDefault(); openDetail(i.id) }}>
                  {i.id}
                </a>
                （{i.status === undefined ? '不存在' : depStatusText(i.id, i.status)}）
              </span>
            ))}
            {dep.satisfied ? ' · 已满足' : dep.cancelled.length > 0 ? ` · 阻塞：${dep.cancelled.join('、')} 已取消，需 architect 裁决` : ` · 等待 ${dep.unmet.join('、')}`}
          </div>
        ) : null}
        <ParentTaskLine t={t} />
        <MainTaskLine t={t} />
        <TaskLinkedDiscussions t={t} />
        <TimingHoldLine key={t.updatedAt} t={t} />
        {t.status === 'todo' && t.pausedReason ? (
          <div className="task-summary-line" data-testid="task-paused">
            <span className="tag tag-waiting tag-neutral">已暂停</span>
            <span title={t.pausedReason}>
              {t.pausedReason}
              {t.notBefore ? `（${formatNotBefore(t.notBefore)} 之前不派）` : ''}
            </span>
          </div>
        ) : null}
      </div>
      <div className="drawer-scroll" data-testid="task-scroll" ref={scrollerRef}>
        <RejectionCard t={t} />
        {t.conflicts && t.conflicts.length > 0 && !showsRejection(t) ? (
          <div className="drawer-conflicts" data-testid="task-conflicts">
            <div className="field-label">冲突文件</div>
            <ul>
              {t.conflicts.map((f) => (
                <li key={f} className="mono">
                  {f}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {t.reviewNote ? (
          <details className="task-review-note" data-testid="task-review-note">
            <summary>审查意见（不阻塞合并）</summary>
            <Markdown>{humanize(t.reviewNote)}</Markdown>
          </details>
        ) : null}
        {t.status === 'merged' && hasRelease && t.mergeUnknown && !unmergedToMain(t, allTasks) ? (
          <div className="drawer-review-note">
            <div className="field-label">无法判定合并提交</div>
            <div className="hint">这个任务合并时没有记录提交，也回填不到，无法自动判断是否已发布。</div>
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setMarkError(null)
                window.flagship
                  .markTaskReleased(t.id)
                  .then(() => refreshBoard())
                  .catch((e: unknown) => setMarkError(errMsg(e)))
              }}
            >
              标为已完成
            </button>
            {markError ? <div className="composer-error">{markError}</div> : null}
          </div>
        ) : null}
        <MainConfirmCard t={t} />
        <SubtaskList t={t} />
        <MenuZone build={() => taskBodyItems(t.body)}>
          <div data-testid="task-body">
            <Markdown>{humanize(t.body)}</Markdown>
          </div>
        </MenuZone>
        <div className="task-folds">
          <TaskFold title="更多信息" summary={t.branch} testId="task-more">
            <div className="task-meta-grid">
              <Field label="分支">
                {t.branch ? (
                  <MenuZone build={() => copyValueItems('分支名', t.branch ?? '')}>
                    <span className="mono">{t.branch}</span>
                  </MenuZone>
                ) : (
                  '—'
                )}
              </Field>
              <Field label="发起">{person(t.createdBy)}</Field>
              {schedule ? (
                <Field label="执行时段">
                  <span title={schedule.title}>{schedule.text}</span>
                </Field>
              ) : null}
              {t.mergeCommit ? <Field label="合并提交"><CommitCopy hash={t.mergeCommit} short={shortCommit(t.mergeCommit)} />{t.mergedAt ? `（${formatMergedAt(t.mergedAt)}）` : ''}</Field> : null}
              {t.releasedAt && releaseBranch ? <Field label={`发布到 ${releaseBranch}`}>{formatMergedAt(t.releasedAt)}</Field> : null}
            </div>
          </TaskFold>
          <TaskFold title="调整" summary="挂起 · 派单级别 · 执行时段" testId="task-adjust">
            <TaskBlockEditor key={`block:${t.id}:${t.updatedAt}`} t={t} />
            <TaskDispatchEditor key={`dispatch:${t.id}:${t.updatedAt}`} t={t} />
            <TaskTimingEditor key={`${t.id}:${t.updatedAt}`} t={t} />
          </TaskFold>
          <TaskResourceSection t={t} />
          <TaskChangesSection
            taskId={t.id}
            status={t.status}
            branch={t.branch}
            mergeCommit={t.mergeCommit}
            version={t.updatedAt}
            {...(t.main ? { title: '整体改动（相对主工作分支）' } : t.parentId ? { title: '本子任务的改动' } : {})}
          />
        </div>
        <div className="task-comments" data-testid="task-comments">
          <div className="field-label">留言与动态</div>
          <DetailTimeline scrollerRef={scrollerRef} scope={t.id} query={query} start="stay" onReply={(text) => quoteInto(commentDraftKey(t.id), t.id, text)} />
        </div>
      </div>
      <TaskCommentInput t={t} />
    </>
  )
}

/** 留言已关闭时的提示与未发送草稿（TK-239）：草稿只读显示，可复制并清除或直接清除；有草稿时它承载重启阻塞的定位键，聚焦落在「清除草稿」。 */
export function ClosedCommentDraft({
  draft,
  blockingProps,
  attachments,
  onCopyClear,
  onClear
}: {
  draft: string
  blockingProps: Record<string, string | undefined>
  attachments?: React.ReactNode
  onCopyClear(): void
  onClear(): void
}): React.JSX.Element {
  const hasDraft = draft.trim() !== ''
  return (
    <div className="drawer-reply" {...(hasDraft ? blockingProps : {})}>
      <span className="hint" data-testid="comment-closed">
        {COMMENTS_CLOSED_TEXT}
      </span>
      {hasDraft ? (
        <div className="closed-draft" data-testid="closed-comment-draft">
          <div className="hint">任务已进入审查 / 已结束，留言已关闭，这段未发送的内容不会自动发送：</div>
          <pre className="closed-draft-text" data-testid="closed-comment-draft-text">{draft}</pre>
          {attachments}
          <div className="drawer-reply-bar">
            <span />
            <span className="closed-draft-actions">
              <button type="button" className="btn" data-testid="closed-draft-copy" onClick={onCopyClear}>
                复制并清除
              </button>
              <button type="button" className="btn primary" data-blocker-focus="true" data-testid="closed-draft-clear" onClick={onClear}>
                清除草稿
              </button>
            </span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** 留言输入框：草稿存 store（切换不丢，登记重启阻塞），Enter 发送（多行模式 ⌘↩）；提交合并后关闭。 */
function TaskCommentInput({ t }: { t: Task }): React.JSX.Element {
  const key = commentDraftKey(t.id)
  const draft = useStore((s) => s.drafts[key] ?? '')
  const setDraftFor = useStore((s) => s.setDraft)
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const blockingProps = useRestartBlocker(`task-comment:${t.id}`, draft.trim() !== '' || busy)
  const open = canComment(t.status)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const commentHint = useMultilineHint()
  const architectSession = useStore((s) => s.sessions.find((x) => x.role === 'architect')?.name)
  const labelOfName = useLabel()
  const architect = architectSession ? labelOfName(architectSession).text : undefined
  // 没有负责人的可留言任务（TK-508）：留言由 architect 处理
  const unassigned = t.status === 'todo' || t.status === 'blocked' || !t.assignee
  useFocusRequest(t.id, inputRef, open)
  const att = useDetailAttachments(key, draft, (text) => setDraftFor(key, text), inputRef)
  if (!open) {
    const clearDraft = (): void => {
      att.done()
      setDraftFor(key, '')
    }
    return (
      <ClosedCommentDraft
        draft={draft}
        blockingProps={blockingProps}
        attachments={<AttachmentStrip images={att.images} onRemove={att.remove} />}
        onCopyClear={() => {
          void navigator.clipboard.writeText(att.build()).catch(() => undefined)
          clearDraft()
        }}
        onClear={clearDraft}
      />
    )
  }
  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || busy) return
    setBusy(true)
    setError(null)
    try {
      await window.flagship.addTaskComment(t.id, att.build()) // 带图片时，路径以 Markdown 附在末尾（TK-168）
      att.done()
      setDraftFor(key, '')
      await refreshBoard()
    } catch (e) {
      setError(`留言失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="drawer-reply">
      <AttachmentStrip images={att.images} onRemove={att.remove} />
      <div className="composer-field">
        <MultilineHint hint={commentHint} />
        <textarea
          {...blockingProps}
          {...att.handlers}
          ref={inputRef}
          rows={3}
          value={draft}
          placeholder={unassigned ? `留言（任务尚未分配，将交给 ${architect ?? 'Architect'} 处理；Enter 发送，Shift+Enter 换行）` : '留言给负责的 worker（Enter 发送，Shift+Enter 换行）'}
          onChange={(e) => att.onTextChange(e.target.value)}
          onKeyDown={(e) => {
            commentHint.noteKey(composerKeyOf(e), draft)
            const action = composerKeyAction(composerKeyOf(e), false, draft) // 单行 Enter 发送，多行 ⌘/Ctrl+Enter 发送（TK-255）
            if (action === 'send' || action === 'swallow') e.preventDefault()
            if (action === 'send') void send()
          }}
        />
      </div>
      <div className="drawer-reply-bar">
        {error || att.error ? <span className="composer-error">{error ?? att.error}</span> : <span />}
        <button type="button" className="btn primary" title={sendButtonTitle(draft, isMacPlatform(), '留言')} disabled={busy || draft.trim() === ''} onClick={() => void send()}>
          留言 <span className="send-hint" data-testid="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
        </button>
      </div>
    </div>
  )
}

function NewWorkerForm(): React.JSX.Element {
  const closeDetail = useStore((st) => st.closeDetail)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const defaultModel = useStore((st) => defaultModelOf(st.settings))
  const existingNames = useOtherDisplayNames()

  const submit = async (v: WorkerConfigValue): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.addWorker({
        model: v.model,
        modelProvider: v.modelProvider,
        ...(v.name ? { name: v.name } : {}),
        ...(v.tier ? { tier: v.tier } : {}),
        ...(v.contextLimit ? { contextLimit: v.contextLimit } : {}),
        ...(v.profileSlot ? { profileSlot: v.profileSlot } : {})
      })
      closeDetail()
    } catch (e) {
      setError(`新增失败：${errMsg(e)}`)
      setBusy(false)
    }
  }

  return (
    <div className="drawer-scroll">
      <p className="hint">新增 worker 会分配编号 W-n、创建它的 worktree 并启动会话。</p>
      <WorkerConfigForm
        initial={{ model: defaultModel, modelProvider: 'claude-official' }}
        submitLabel="新增并启动"
        busy={busy}
        nameMode={{ existingNames }}
        onSubmit={(v) => void submit(v)}
      />
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}

/** 概览里的显示名编辑（D-56）：W-n 只读，显示名可改（worker / Monitor / 计划任务合起来项目内唯一，规则见 validateDisplayName）。 */
function DisplayNameField({ role, config }: { role: string; config: SessionConfig }): React.JSX.Element {
  const [value, setValue] = useState(config.displayName ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const trimmed = value.trim()
  const problem = validateDisplayName(trimmed, useOtherDisplayNames({ role }))
  const unchanged = trimmed === (config.displayName ?? '')
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.updateSession(role, { displayName: trimmed })
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Field label="编号">
        <span className="mono" data-testid="worker-ref">{workerRef(config.workerId ?? 0)}</span>
      </Field>
      <Field label="显示名">
        <span className="display-name-edit">
          <input value={value} maxLength={DISPLAY_NAME_MAX} aria-invalid={!unchanged && problem !== undefined} data-testid="display-name-input" onChange={(e) => setValue(e.target.value)} />{' '}
          <button type="button" className="btn small" disabled={busy || unchanged || problem !== undefined} data-testid="display-name-save" onClick={() => void save()}>
            保存
          </button>
          {!unchanged && problem ? <em className="field-error"> {problem}</em> : null}
          {error ? <em className="field-error"> {error}</em> : null}
        </span>
      </Field>
    </>
  )
}

/** agent 设置（TK-282，D-52）：右侧抽屉内顶部分区标签切换——概览 / 模型与运行 / Memory / worktree / 危险操作。 */
function WorkerDetail({ s, current }: { s: SessionRuntime; current?: Task }): React.JSX.Element {
  const select = useStore((st) => st.select)
  const closeDetail = useStore((st) => st.closeDetail)
  const sessionAction = useStore((st) => st.sessionAction)
  const project = useStore((st) => st.projects.find((p) => p.slug === st.currentSlug))
  const config = sessionConfigOf(project, s.role)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingRestart, setPendingRestart] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [setupBusy, setSetupBusy] = useState(false)
  const [setupMsg, setSetupMsg] = useState<string | null>(null)
  const sections = sessionDetailSections(config)
  const removable = sections.remove
  useRestartBlocker(`worker-detail:${s.role}`, busy)
  const hasTier = sections.tier
  const hasWorktree = config !== undefined && config.cwd !== 'repo' && project?.worktreeSetup !== undefined
  const tabs: DrawerTab[] = [
    { id: 'overview', label: '概览' },
    ...(config ? [{ id: 'model', label: '模型与运行' }] : []),
    { id: 'memory', label: 'Memory' },
    ...(hasWorktree ? [{ id: 'worktree', label: 'worktree' }] : []),
    ...(removable ? [{ id: 'danger', label: '危险操作' }] : [])
  ]
  const [tab, setTab] = useDrawerTab(tabs)

  const save = async (v: WorkerConfigValue): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const patch = {
        ...(v.model !== config?.model ? { model: v.model } : {}),
        ...(v.modelProvider !== config?.modelProvider ? { modelProvider: v.modelProvider } : {}),
        ...(hasTier && (v.tier ?? null) !== (config?.tier ?? null) ? { tier: v.tier ?? null } : {}),
        ...((v.contextLimit ?? null) !== (config?.contextLimit ?? null) ? { contextLimit: v.contextLimit ?? null } : {}),
        // 绑定槽位（TK-278）：null = 清除绑定（写死模型）
        ...((v.profileSlot ?? null) !== (config?.profileSlot ?? null) ? { profileSlot: v.profileSlot ?? null } : {})
      }
      const { running } = await window.flagship.updateSession(s.role, patch)
      setPendingRestart(running)
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const rerunSetup = async (): Promise<void> => {
    setSetupBusy(true)
    setSetupMsg(null)
    try {
      const r = await window.flagship.rerunWorktreeSetup(s.role)
      setSetupMsg(r.ok ? '初始化完成' : `初始化失败：${r.error ?? '未知错误'}`)
    } catch (e) {
      setSetupMsg(`重新运行失败：${errMsg(e)}`)
    } finally {
      setSetupBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.removeWorker(s.role)
      closeDetail()
    } catch (e) {
      setError(`删除失败：${errMsg(e)}`)
      setConfirmDelete(false)
      setBusy(false)
    }
  }

  return (
    <>
      <DrawerTabBar tabs={tabs} active={tab} onChange={setTab} testIdPrefix="agent" />
      {tab === 'overview' ? (
        <div className="drawer-scroll">
          <div className="drawer-meta">
            <Field label="角色">{s.role}</Field>
            {config && config.workerId !== undefined ? <DisplayNameField role={s.role} config={config} /> : null}
            <Field label="状态">{s.status}</Field>
            <Field label="模型">
              <span className="mono" title={modelView(s).title}>
                {modelView(s).text}
                {modelView(s).mismatch ? <span className="model-mismatch"> ⚠</span> : null}
              </span>
            </Field>
            <Field label="工作目录">
              <span className="mono">{s.cwd}</span>
            </Field>
            {sections.currentTask ? <Field label="当前任务">{current ? `${current.id} ${current.title}` : '无'}</Field> : null}
          </div>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              select(s.name)
              closeDetail()
            }}
          >
            打开会话
          </button>
          <p className="hint">模型 / Memory / worktree / 删除等在顶部分区切换。</p>
        </div>
      ) : null}
      {tab === 'model' && config ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>
              模型与运行 <EffectTag kind="restart" />
            </h4>
            <WorkerConfigForm
              key={`${config.model}|${config.modelProvider}|${config.tier ?? ''}|${config.contextLimit ?? ''}|${config.profileSlot ?? ''}`}
              initial={{
                model: config.model,
                modelProvider: config.modelProvider,
                ...(config.tier ? { tier: config.tier } : {}),
                ...(config.contextLimit !== undefined ? { contextLimit: config.contextLimit } : {}),
                ...(config.profileSlot ? { profileSlot: config.profileSlot } : {})
              }}
              hideTier={!hasTier}
              submitLabel="保存配置"
              busy={busy}
              requireChange
              onSubmit={(v) => void save(v)}
            />
            {pendingRestart ? (
              <div className="hint">
                配置已保存，会话正在运行，重启后生效；改了模型 / Model Provider 时，重启会以新会话启动、丢弃旧上下文（名下有进行中任务则等任务结束后再换）。{' '}
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    setPendingRestart(false)
                    void sessionAction(s.role, 'restart')
                  }}
                >
                  立即重启
                </button>
              </div>
            ) : null}
          </section>
          {error ? <div className="composer-error">{error}</div> : null}
        </div>
      ) : null}
      {tab === 'memory' ? <MemoryPanel key={s.role} role={s.role} /> : null}
      {tab === 'worktree' && hasWorktree ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>worktree 初始化</h4>
            <p className="hint">
              命令：<span className="mono">{project?.worktreeSetup?.command}</span>。对已存在的 worktree 重新执行（会话忙时也可以，脚本需自行保证幂等）。
            </p>
            {s.setupError ? <div className="composer-error">上次初始化失败：{s.setupError}</div> : null}
            <button type="button" className="btn" disabled={setupBusy} onClick={() => void rerunSetup()}>
              {setupBusy ? '运行中…' : '重新运行 worktree 初始化'}
            </button>
            {setupMsg ? <div className="hint">{setupMsg}</div> : null}
          </section>
        </div>
      ) : null}
      {tab === 'danger' && removable ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>删除</h4>
            <p className="hint">删除会停止该会话并移出团队名单；worktree 与分支会保留。有未完成任务的 worker 无法删除。</p>
            {confirmDelete ? (
              <div className="confirm-bar">
                <span>确认删除 {s.role}？</span>
                <button type="button" className="btn small danger" disabled={busy} onClick={() => void remove()}>
                  确认删除
                </button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setConfirmDelete(false)}>
                  取消
                </button>
              </div>
            ) : (
              <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
                删除 {s.role}
              </button>
            )}
            {error ? <div className="composer-error">{error}</div> : null}
          </section>
        </div>
      ) : null}
    </>
  )
}

/**
 * 自动已读（TK-306）：详情抽屉里打开着某个讨论、窗口可见时，把它标为读到最新的 agent 消息；
 * 打开期间来了新 agent 消息也立即标为已读。窗口不可见（最小化 / 被遮挡）时不标，回到可见再标。
 */
/** 面板里承担主滚动的元素：可滚动（overflow auto / scroll）且确有溢出的后代里最高的那个；找不到返回 null。 */
function mainScroller(panel: HTMLElement): HTMLElement | null {
  let best: HTMLElement | null = null
  for (const el of panel.querySelectorAll<HTMLElement>('*')) {
    if (el.scrollHeight <= el.clientHeight + 1 || el.clientHeight < 120) continue
    const oy = getComputedStyle(el).overflowY
    if ((oy === 'auto' || oy === 'scroll') && (best === null || el.clientHeight > best.clientHeight)) best = el
  }
  return best
}

/**
 * 后退 / 前进时恢复滚动位置（TK-459，尽力而为）：滚动时按历史下标记下主滚动元素的 scrollTop；
 * 后退 / 前进到某个下标后（nav.restore）在内容渲染后设回去，找不到滚动元素或内容不够高就停在顶部。
 * 新打开的对象（非 restore）清掉该下标的旧记录。
 */
function useDetailScrollMemory(panelRef: React.RefObject<HTMLDivElement | null>, open: boolean, nav: DetailNav): void {
  const saved = useRef(new Map<number, number>())
  useEffect(() => {
    const panel = panelRef.current
    if (!open || !panel) return
    const onScroll = (e: Event): void => {
      const t = e.target
      if (t instanceof HTMLElement && t.clientHeight >= 120) saved.current.set(useStore.getState().detailNav.index, t.scrollTop)
    }
    panel.addEventListener('scroll', onScroll, true)
    return () => panel.removeEventListener('scroll', onScroll, true)
  }, [open, panelRef])
  useEffect(() => {
    if (!open) {
      saved.current.clear()
      return
    }
    if (!nav.restore) {
      saved.current.delete(nav.index)
      return
    }
    const top = saved.current.get(nav.index)
    if (top === undefined) return
    let tries = 0
    let frame = 0
    const apply = (): void => {
      const panel = panelRef.current
      const el = panel ? mainScroller(panel) : null
      if (el) el.scrollTop = top
      if ((!el || Math.abs(el.scrollTop - top) > 1) && ++tries < 6) frame = requestAnimationFrame(apply)
    }
    frame = requestAnimationFrame(apply)
    return () => cancelAnimationFrame(frame)
  }, [open, nav, panelRef])
}

function useAutoMarkRead(detailRef: string | null): void {
  const unread = useStore((s) => {
    if (detailRef === null || detailKindOf(detailRef) !== 'discussion') return false
    const d = s.discussions.find((x) => x.id === detailRef)
    return d !== undefined && isDiscussionUnread(d, s.discussionReads)
  })
  const reportError = useStore((s) => s.reportError)
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible')
  useEffect(() => {
    const onVis = (): void => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  useEffect(() => {
    if (detailRef === null || !unread || !visible) return
    window.flagship.discussionMarkRead(detailRef).catch((e: unknown) => reportError(`标记已读失败：${e instanceof Error ? e.message : String(e)}`))
  }, [detailRef, unread, visible, reportError])
}

/** 标题栏图标（TK-354）：Pin 用图钉，已 Pin 实心、未 Pin 描边。 */
function PinIcon({ on }: { on: boolean }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 17v5" />
      <path d="M9 3h6l-1 6 3 4H7l3-4z" />
    </svg>
  )
}

/** 钉住（分屏）图标（TK-354）：矩形里右侧一栏；钉住时右栏实心。 */
function SplitIcon({ on }: { on: boolean }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" fill="none" />
      <rect x="15" y="4" width="6" height="16" fill={on ? 'currentColor' : 'none'} stroke="none" />
    </svg>
  )
}

/**
 * 详情面板。placement='float'：从右栏左侧浮动弹出（点击面板外收起）；placement='split'（钉住，TK-341）：与中栏左右并排（分屏），
 * 不因点击面板外收起，Esc 只把焦点移回左栏。App 按 detailPinned 决定把它渲染在哪个位置。
 */
export function DetailDrawer({ placement = 'float' }: { placement?: 'float' | 'split' }): React.JSX.Element | null {
  const split = placement === 'split'
  const detailRef = useStore((s) => s.detailRef)
  const pinned = useStore((s) => s.detailPinned)
  const setDetailPinned = useStore((s) => s.setDetailPinned)
  const focusRequest = useStore((s) => s.focusRequest)
  const clearFocus = useStore((s) => s.clearFocus)
  const discussions = useStore((s) => s.discussions)
  const tasks = useStore((s) => s.tasks)
  const sessions = useStore((s) => s.sessions)
  const schedulers = useStore((s) => s.schedulers)
  const closeDetail = useStore((s) => s.closeDetail)
  const open = detailRef !== null
  // 保存的是面板宽度占窗口宽度的比例；显示宽度随窗口缩放实时重算（钳制只影响显示，不改写比例）。
  const [ratio, setRatio] = useState<number>(() => loadDrawerRatio(localStorage, window.innerWidth))
  const [winWidth, setWinWidth] = useState<number>(() => window.innerWidth)
  // 中间区域宽度：够宽时面板贴着右栏左侧弹出（不遮挡右栏），宽度上限为中间区域宽度；否则退回覆盖方式。
  const [centerWidth, setCenterWidth] = useState<number>(Infinity)
  const beside = !split && canDockBesideBoard(centerWidth)
  const limit = split ? pinnedWidthLimit(centerWidth) : beside ? centerWidth : Infinity
  const width = widthFromRatio(ratio, winWidth, limit)
  const [resizing, setResizing] = useState(false)
  const resizingRef = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)

  const saveRatio = (r: number): void => {
    try {
      localStorage.setItem(DRAWER_RATIO_KEY, String(r))
    } catch {
      /* 忽略 */
    }
  }

  // 窗口缩放（rAF 节流）：只更新窗口宽度，不写存储。
  useEffect(() => {
    let frame = 0
    const onResize = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setWinWidth(window.innerWidth))
    }
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  // 量取中间区域宽度（窗口缩放、左栏变化时随 ResizeObserver 更新）
  useEffect(() => {
    if (!open) return
    const center = document.querySelector('.center')
    if (!center) return
    const measure = (): void => setCenterWidth(center.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(center)
    return () => ro.disconnect()
  }, [open])

  // 点击面板外（mousedown）或按 Esc 收起；分屏（钉住）时都不收起，Esc 只把焦点移回左栏（TK-341）
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (split) return
      const t = e.target instanceof Element ? e.target : null
      if (shouldCloseOnOutsideMouseDown(t, resizingRef.current, beside)) closeDetail()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || resizingRef.current) return
      const st = useStore.getState()
      if (split) {
        // 只在焦点位于面板内时接管 Esc（焦点在左栏时 Esc 照旧给主入口 / 终端）
        if (isFocusInDrawer(document.activeElement)) st.focusPane('left')
        return
      }
      // 收起后的焦点去向（TK-322）：只有 Esc 这条路径处理，点击面板外不改变焦点
      st.closeDetailRestoringFocus()
    }
    // 焦点在终端（xterm）里时，xterm 会吞掉 Esc keydown 并发给会话：捕获阶段先处理并拦下，Esc 只用来收起面板（不发给 claude）；分屏时不拦
    const onKeyCapture = (e: KeyboardEvent): void => {
      if (split || e.key !== 'Escape' || !(e.target instanceof Element) || e.target.closest('.xterm') === null) return
      e.stopPropagation()
      onKey(e)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    document.addEventListener('keydown', onKeyCapture, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('keydown', onKeyCapture, true)
    }
  }, [open, closeDetail, beside, split])

  // ⌥⌘→ 请求聚焦本面板而面板里没有对应输入框（git / roadmap / worker 等详情）：把焦点放到面板本身，并清除请求
  useEffect(() => {
    if (!open || focusRequest?.ref !== detailRef) return
    const frame = requestAnimationFrame(() => {
      if (useStore.getState().focusRequest?.ref !== detailRef) return // 输入框已经接手
      panelRef.current?.focus()
      if (detailRef !== null) clearFocus(detailRef)
    })
    return () => cancelAnimationFrame(frame)
  }, [open, focusRequest, detailRef, clearFocus])

  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const right = panelRef.current?.getBoundingClientRect().right ?? window.innerWidth
    resizingRef.current = true
    setResizing(true)
    let latest = ratio
    const onMove = (ev: MouseEvent): void => {
      latest = ratioOfWidth(widthFromPointer(ev.clientX, right, window.innerWidth, limit), window.innerWidth, limit)
      setRatio(latest)
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      saveRatio(latest)
      setResizing(false)
      // 延后复位，避免 mouseup 后紧随的事件被当作外部点击
      setTimeout(() => {
        resizingRef.current = false
      }, 0)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const resetWidth = (): void => {
    setRatio(DRAWER_DEFAULT_RATIO)
    saveRatio(DRAWER_DEFAULT_RATIO)
  }

  const toggleDetailPin = useStore((s) => s.toggleDetailPin)
  const detailNav = useStore((s) => s.detailNav)
  const detailGo = useStore((s) => s.detailGo)
  useAutoMarkRead(detailRef)
  useDetailScrollMemory(panelRef, open, detailNav)
  if (detailRef === null) return null
  const pinTarget = detailPinTarget(detailRef, discussions)

  let title: string
  let content: React.JSX.Element
  const kind = detailKindOf(detailRef)
  if (detailRef.startsWith(MEMORY_REF_PREFIX)) {
    const role = detailRef.slice(MEMORY_REF_PREFIX.length)
    title = `${role} 的 memory`
    content = <MemoryPanel key={role} role={role} />
  } else if (detailRef === NEW_WORKER_REF) {
    title = '新增 worker'
    content = <NewWorkerForm />
  } else if (kind === 'session') {
    const name = detailRef.slice(WORKER_REF_PREFIX.length)
    const session = sessions.find((s) => s.name === name)
    title = name
    content = session ? (
      <WorkerDetail s={session} current={tasks.find((t) => t.assignee === name && !isTaskDone(t))} />
    ) : (
      <div className="empty-hint">未找到该会话</div>
    )
  } else if (kind === 'help') {
    title = '帮助'
    content = <HelpPanel anchor={helpAnchorOf(detailRef)} />
  } else if (kind === 'roadmap') {
    title = 'Roadmap'
    content = <RoadmapPanel />
  } else if (kind === 'git') {
    const t = parseGitRef(detailRef)
    title = t === null ? detailRef : t.kind === 'remote' ? '主工作分支 ↔ 远端' : t.kind === 'release' ? '主工作分支 ↔ 发布分支' : t.rel ? `${t.session} / ${t.rel}` : t.session
    content = <GitDetail key={detailRef} gitRef={detailRef} />
  } else if (kind === 'file') {
    const fr = parseFileRef(detailRef)
    title = fr ? fileRefTitle(fr) : detailRef
    content = fr ? <FileDetail key={detailRef} fileRef={detailRef} /> : <div className="empty-hint">无法显示该文件</div>
  } else if (kind === 'task') {
    const task = tasks.find((t) => t.id === detailRef)
    title = task ? `${task.id} ${task.title}` : detailRef
    content = task ? <TaskDetail key={task.id} t={task} /> : <div className="empty-hint">未找到该任务</div>
  } else if (kind === 'monitor') {
    if (detailRef === NEW_MONITOR_REF) {
      title = '新增 monitor'
      content = <NewMonitorForm />
    } else {
      const wname = detailRef.slice(MONITOR_REF_PREFIX.length)
      title = `monitor ${wname}`
      content = <MonitorPanel key={wname} name={wname} />
    }
  } else if (kind === 'scheduler') {
    const sc = schedulers.find((x) => x.id === detailRef)
    title = sc ? `${sc.id} ${sc.title}` : detailRef
    content = sc ? <SchedulerDetail key={sc.id} sc={sc} /> : <div className="empty-hint">未找到该计划任务</div>
  } else if (kind === 'discussion') {
    const d = discussions.find((x) => x.id === detailRef)
    title = d ? discussionPanelTitle(d) : detailRef
    content = d ? <DiscussionDetail key={d.id} d={d} /> : <div className="empty-hint">未找到该讨论</div>
  } else {
    title = detailRef
    content = <div className="empty-hint">无法显示该引用的详情</div>
  }

  return (
    <div className={`drawer${beside ? ' drawer-beside' : ''}${split ? ' drawer-pinned' : ''}`} role="dialog" aria-label="详情" data-testid="detail-drawer" data-pinned={split ? 'true' : 'false'} ref={panelRef} tabIndex={-1} style={{ width }}>
      <div
        className="drawer-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整宽度，双击恢复默认"
        onMouseDown={startResize}
        onDoubleClick={resetWidth}
      />
      {resizing ? <div className="drawer-resize-shield" /> : null}
      <div className="drawer-head">
        {/* 后退 / 前进（TK-459）：浏览历史里的上一个 / 下一个对象，不可用时置灰；⌘← / ⌘→ 在输入框外生效 */}
        <button type="button" className="drawer-icon-btn drawer-nav-btn" data-testid="drawer-nav-back" aria-label="后退" title="后退到上一个对象（⌘←）" disabled={!canGoBack(detailNav)} onClick={() => detailGo('back')}>
          ←
          <KbdHint keys={shortcutKeys('detailBack')} className="kbd-hint-inline" />
        </button>
        <button type="button" className="drawer-icon-btn drawer-nav-btn" data-testid="drawer-nav-forward" aria-label="前进" title="前进到后退之前的对象（⌘→）" disabled={!canGoForward(detailNav)} onClick={() => detailGo('forward')}>
          →
          <KbdHint keys={shortcutKeys('detailForward')} className="kbd-hint-inline" />
        </button>
        {/* Pin（讨论）在标题左侧；钉住与关闭在右上角并排（TK-354），都只显示图标，文字放在 title / aria-label 里 */}
        {pinTarget ? (
          <button type="button" className={`drawer-icon-btn drawer-pin-toggle${pinTarget.pinned ? ' on' : ''}`} data-testid="drawer-pin-toggle" aria-pressed={pinTarget.pinned} aria-label={pinTarget.pinned ? '取消 Pin' : 'Pin'} title={pinTarget.pinned ? '取消 Pin（⇧⌘P）' : 'Pin：置顶，不会被归档（⇧⌘P）'} onClick={() => toggleDetailPin()}>
            <PinIcon on={pinTarget.pinned} />
            <KbdHint keys={shortcutKeys('togglePin')} className="kbd-hint-inline" />
          </button>
        ) : null}
        <span className="drawer-title">{title}</span>
        <span className="drawer-head-actions">
          <button
            type="button"
            className={`drawer-icon-btn drawer-pin${pinned ? ' on' : ''}`}
            data-testid="drawer-pin"
            aria-pressed={pinned}
            aria-label={pinned ? '取消钉住详情面板' : '钉住详情面板'}
            title={pinned ? '取消钉住：恢复浮动（⇧⌘\\）' : '钉住：与主入口 / 终端左右分屏，点击面板外不收起（⇧⌘\\；⌥⌘← / ⌥⌘→ 切换焦点）'}
            onClick={() => setDetailPinned(!pinned)}
          >
            <SplitIcon on={pinned} />
            <KbdHint keys={shortcutKeys('toggleSplit')} className="kbd-hint-inline" />
          </button>
          <button type="button" className="drawer-icon-btn" aria-label="关闭" title="关闭（Esc；⌘W 同时取消钉住）" onClick={closeDetail}>
            ✕
            <KbdHint keys={shortcutKeys('closeDetailWindow')} className="kbd-hint-inline" />
          </button>
        </span>
      </div>
      {content}
    </div>
  )
}

/** 任务详情顶部：被时间限制挡着时，一键解除并立即派单（D-146）。 */
function TimingHoldLine({ t }: { t: Task }): React.JSX.Element | null {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const hold = timingHold(t)
  if (!hold) return null
  const release = (): void => {
    setError(null)
    setSaving(true)
    window.flagship
      .updateTaskTiming(t.id, hold.patch)
      .then(() => refreshBoard())
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setSaving(false))
  }
  return (
    <div className="task-summary-line" data-testid="timing-hold">
      <span className="field-label">⏱ 定时</span>
      <span>{hold.text}</span>
      <button type="button" className="btn small" disabled={saving} onClick={release} title={[hold.patch.notBefore === null ? '清除「不早于」' : '', hold.patch.skipSchedule ? '执行时段只跳过这一次，执行时段保留' : ''].filter(Boolean).join('；') + '；马上进入派单'} data-testid="timing-release">
        立即开始
      </button>
      {error ? <span className="composer-error">{error}</span> : null}
    </div>
  )
}
