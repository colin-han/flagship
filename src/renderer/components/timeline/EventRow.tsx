import { useCallback, useEffect, useRef, useState } from 'react'
import { diagramAt, HostedDiagramMenu, useCopyDiagram } from '../useCopyDiagram'
import { editedVersionOf, isUserAuthor, questionEditedReason, stripForm } from '@flagship/board-core'
import type { InputStatus } from '@shared/inputStatus'
import { canMoveInput } from '@shared/moveInput'
import { isReplyable } from '@shared/reply'
import { entryBody, type TimelineEntry } from '@shared/timeline'
import type { FlagshipEvent } from '@shared/types'
import { barFade, formatEventTime, kindClass } from '../../eventStyle'
import { decorateMentions } from '../../mentionLogic'
import { eventCopyMarkdown } from '../../messageMenu'
import { monitorEventAction } from '../../monitorLogic'
import type { Route } from '../../routing'
import { useStore } from '../../store'
import { eventAction, stripRecovered } from '@shared/eventAction'
import { isRecoveredNotice, repeatLabel, type EventLevel } from '../../timelineGroups'
import { anchorOffsetFor, tickMenuAnchor, type MenuAnchorOffset } from '../../timelineFollow'
import { cornerObjects, shownText } from '../../timelineLayout'
import { highlightParts } from '../../timelineView'
import { useHumanize, useMentionDisplay, Who } from '../../useNames'
import { AgentRequestCard } from '../AgentConfirmDialog'
import { SentAttachments } from '../Attachments'
import { CopyButton } from '../CopyButton'
import { CrossProjectCard } from '../CrossProjectCard'
import { eventRefTarget, monitorRef } from '../labels'
import { Markdown } from '../Markdown'
import { MessageMenu } from '../MessageMenu'
import { InputStatusLine, ObjectTags, RouteBadges } from './badges'
import { Clamp } from './Clamp'
import { useTimelineView } from './context'
import { MoveToProject } from './MoveToProject'
import { QuestionBody, QuestionCard, useQuestion } from './Question'

/** 由主时间线算出、各行按需要显示的状态 */
export interface RowState {
  routes?: Route[]
  pending?: boolean
  undelivered?: boolean
  movedTo?: string
  now?: number
  /** 所在会话分组里最新一条消息的时间：色条据此变淡（D-141） */
  newest?: string
  inputStatus?: InputStatus
  /** 排在某条输入下面的回应 */
  inConversation?: boolean
  /** 组内的追问输入（TK-482） */
  followUp?: boolean
}

const isRejectedMerge = (e: FlagshipEvent): boolean => {
  const a = e.kind === 'merge_result' ? eventAction(e) : undefined
  return a?.type === 'merge' && a.result === 'rejected'
}

function Highlighted({ text }: { text: string }): React.JSX.Element {
  const { query } = useTimelineView()
  return <>{query.trim() === '' ? text : highlightParts(text, query).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : p.text))}</>
}

/** 右键菜单（TK-301）：打开期间跟随所在行；选中了文字、或在输入控件里时交给原生菜单。 */
function useRowMenu(): { rowRef: React.RefObject<HTMLDivElement | null>; menu: { x: number; y: number } | null; diagram: SVGSVGElement | null; close(): void; handlers: Pick<React.HTMLAttributes<HTMLDivElement>, 'onContextMenu' | 'onMouseDownCapture'> } {
  const { menuOpened, menuClosed } = useTimelineView()
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  /** 右键点在图上时的那张图：菜单里加「复制图片」 */
  const [diagram, setDiagram] = useState<SVGSVGElement | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  // 菜单打开期间跟随所在行（本机看板 TK-35）：记下相对行的偏移，逐帧按行的当前位置重算锚点
  const menuOffset = useRef<MenuAnchorOffset | null>(null)
  const menuAnchor = useRef<{ x: number; y: number } | null>(null)
  const menuOpenRef = useRef(false)
  const close = useCallback((): void => {
    if (!menuOpenRef.current) return
    menuOpenRef.current = false
    menuOffset.current = null
    menuAnchor.current = null
    setMenu(null)
    // 解除贴底暂停；用户仍是贴底状态时补一次「滚到最新」（菜单打开期间新事件已渲染但未自动滚）
    menuClosed()
  }, [menuClosed])
  // 行被卸载（分页 / 过滤 / 分组重排）而菜单还开着：把贴底暂停的计数还回去，避免自动滚动被永久暂停
  useEffect(() => () => {
    if (menuOpenRef.current) menuClosed()
  }, [menuClosed])
  const menuOpen = menu !== null
  useEffect(() => {
    if (!menuOpen) return
    let raf = 0
    const tick = (): void => {
      const row = rowRef.current
      const off = menuOffset.current
      if (row && off) {
        const next = tickMenuAnchor(off, row.getBoundingClientRect(), menuAnchor.current)
        if (next) {
          menuAnchor.current = next
          setMenu(next)
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [menuOpen])
  // macOS 上右键会先选中光标下的词：在 mousedown 捕获阶段记下「右键前是否已有选区」，据此判断用户是不是在选中文字上右键
  const hadSelection = useRef(false)
  const onMouseDownCapture = (e: React.MouseEvent): void => {
    if (e.button === 2) hadSelection.current = (window.getSelection()?.toString().trim() ?? '') !== ''
  }
  const onContextMenu = (e: React.MouseEvent): void => {
    const svg = diagramAt(e.target)
    if (hadSelection.current && !svg) return
    setDiagram(svg)
    if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return
    e.preventDefault()
    window.getSelection()?.removeAllRanges()
    const rect = rowRef.current?.getBoundingClientRect()
    if (rect) menuOffset.current = anchorOffsetFor(e.clientX, e.clientY, rect)
    menuAnchor.current = { x: e.clientX, y: e.clientY }
    menuOpenRef.current = true
    menuOpened()
    setMenu(menuAnchor.current)
  }
  return { rowRef, menu, diagram, close, handlers: { onContextMenu, onMouseDownCapture } }
}

/** agent 发给用户的消息：回复按钮显示为「追问」，发出后直达发送者（D-96 M4） */
const AGENT_REPLY_KINDS: ReadonlySet<FlagshipEvent['kind']> = new Set<FlagshipEvent['kind']>(['message_to_user', 'post_to_user', 'question_to_user'])

interface RowProps {
  event: TimelineEntry
  state?: RowState
  level?: EventLevel
  /** 同一 issueKey 合并进来的重复提示（本机看板 TK-28） */
  repeats?: readonly FlagshipEvent[]
}

/** 时间线里的一条：消息、提问或事件。主时间线和各详情面板共用。 */
export function EventRow(p: RowProps): React.JSX.Element {
  return p.event.topicUpdate ? <TopicUpdateRow event={p.event} now={p.state?.now} /> : <Row {...p} />
}

/** 自动生成的「更新了主题」：说明默认单行截断，悬停看全文，点击展开（TK-483） */
function TopicUpdateRow({ event, now }: { event: TimelineEntry; now?: number }): React.JSX.Element {
  const view = useTimelineView()
  const [expanded, setExpanded] = useState(false)
  const toggle = (): void => {
    view.hold()
    setExpanded((v) => !v)
  }
  const reason = questionEditedReason(entryBody(event)) ?? ''
  const version = editedVersionOf(entryBody(event))
  return (
    <div className={`topic-update${view.highlight === event.seq ? ' reply-highlight' : ''}`} id={`${view.idPrefix}${event.seq}`} data-row={event.seq} data-seq={event.seq} data-testid="question-edit-note" data-author={event.actor}>
      <span aria-hidden>✎</span>
      <span className={`topic-update-text${expanded ? ' expanded' : ''}`} role="button" tabIndex={0} aria-expanded={expanded} title={expanded ? undefined : reason} onClick={toggle} onKeyDown={(ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), toggle())}>
        <Who name={event.actor} plain /> 更新了主题：{reason}
      </span>
      <time className="event-time" title={new Date(event.ts).toLocaleString('zh-CN', { hour12: false })}>{formatEventTime(event.ts, now)}</time>
      {view.onRevision && version !== undefined ? (
        <button type="button" className="link-btn" data-testid="jump-to-diff" onClick={() => view.onRevision?.(version - 1)}>
          查看改动
        </button>
      ) : null}
    </div>
  )
}

function Row({ event, state = {}, level, repeats }: RowProps): React.JSX.Element {
  const view = useTimelineView()
  const { routes = [], movedTo, now } = state
  const openDetail = useStore((s) => s.openDetail)
  const sessions = useStore((s) => s.sessions)
  const monitors = useStore((s) => s.monitors)
  const mentionDisplay = useMentionDisplay()
  const humanize = useHumanize()
  // 「知道了」（本机看板 TK-28）：点了之后该行立即改为非告警显示（文案保留），之后同一问题的重复报告由主进程按 notice 写
  const [acked, setAcked] = useState(false)
  const { rowRef, menu, diagram, close, handlers } = useRowMenu()
  const diagramCopy = useCopyDiagram()
  const jumpIdx = useRef(0)
  const asked = useQuestion(event)

  const repeatList = repeats ?? []
  const lastRepeat = repeatList.at(-1)
  const recovered = isRecoveredNotice(event) || (lastRepeat !== undefined && isRecoveredNotice(lastRepeat))
  const monitorAction = monitorEventAction(event, monitors)
  const repliedBy = view.replies.get(event.seq) ?? []
  const fromUser = event.kind === 'user_input'
  const isMessage = event.message === true || event.kind === 'question_to_user'
  const card = event.kind === 'question_to_user' || event.kind === 'agent_request' || (event.kind === 'cross_project' && event.ref?.startsWith('X-') === true)
  // 只有讨论 / 任务编号与已知会话名可点开详情；其余引用显示为纯文本。消息属于哪些对象由角落的标签显示。
  const target = event.ref && !isMessage ? eventRefTarget(event.ref, sessions.map((s) => s.name), monitors.map((m) => m.name)) : null
  const ownNo = event.objects?.find((o) => o.object === view.scope)?.no
  const inScope = view.scope !== undefined

  const canMove = !inScope && fromUser && !event.targetRef && movedTo === undefined && now !== undefined && canMoveInput([event], event.seq, now).ok
  const resendable = fromUser && movedTo === undefined && state.undelivered === true && routes.length === 0
  const copyText = eventCopyMarkdown(event)
  const colorClass = isMessage && !fromUser ? (isUserAuthor(event.actor) ? 'ev-user' : event.kind === 'question_to_user' || asked ? 'ev-question' : 'ev-post') : kindClass(event.kind, level, { acked, noticeLevel: event.level, recovered })
  const fade = barFade(event.ts, state.newest, colorClass, asked?.question.answered)
  const cls = [
    'event',
    colorClass,
    asked && !asked.question.answered ? 'waiting' : '',
    movedTo !== undefined ? 'moved' : '',
    state.inConversation ? 'in-conversation' : '',
    state.followUp ? 'follow-up' : '',
    view.highlight === event.seq ? 'reply-highlight' : '',
    view.currentHit === event.seq ? 'search-current' : view.hits.has(event.seq) ? 'search-hit' : ''
  ]
  const oneLine = (): React.JSX.Element => {
    const text = humanize(event.text)
    // 「已恢复」行（本机看板 TK-28）：主行显示「已恢复 · 原文摘要」（自带恢复标记时去掉重复的标记）
    const first = text.split('\n')[0] as string
    return (
      <div className="event-text event-oneline" title={text}>
        <Highlighted text={recovered ? `已恢复 · ${stripRecovered(first)}` : first} />
      </div>
    )
  }
  const body = (): React.JSX.Element => {
    if (event.kind === 'question_to_user') return <QuestionCard event={event} />
    if (event.kind === 'agent_request') return <AgentRequestCard event={event} />
    if (card) return <CrossProjectCard event={event} />
    if (event.kind === 'external_message') return <div className="event-text event-external">{humanize(event.text)}</div>
    if (event.kind === 'routed') return <div className="event-text">{humanize(event.text)}</div>
    if (asked) return <QuestionBody event={event} {...asked} />
    if (event.message || event.kind === 'agent_message') {
      const text = stripForm(shownText(event)) || (entryBody(event).trim() === '' ? '（空）' : '（表单答复）')
      return (
        <Clamp>
          <div className="event-md">
            <Markdown>{isUserAuthor(event.actor) ? decorateMentions(text, mentionDisplay) : text}</Markdown>
          </div>
        </Clamp>
      )
    }
    return oneLine()
  }

  return (
    <div
      id={`${view.idPrefix}${event.seq}`}
      ref={rowRef}
      {...handlers}
      className={cls.filter(Boolean).join(' ')}
      data-row={event.seq}
      data-seq={event.seq}
      data-author={event.actor}
      {...(inScope && isMessage ? { 'data-testid': asked ? 'question-comment' : 'entry-card', 'data-entry-index': ownNo === undefined ? undefined : ownNo - 1, 'data-qc': asked ? (asked.question.resolution ?? 'pending') : undefined } : {})}
    >
      {fade > 0 ? <span className="event-fade" style={{ opacity: fade }} aria-hidden /> : null}
      {/* 分组模式下已并入原消息分组的追问：原消息就在附近，不再重复显示引用摘要（TK-484）；未并组的回复仍显示 */}
      {event.replyTo && !state.followUp ? (
        <button type="button" className="reply-quote" data-testid="reply-quote" title="跳到原消息" onClick={() => view.jumpTo(event.replyTo?.seq ?? 0)}>
          <span className="reply-quote-actor">↩ <Who name={event.replyTo.actor} plain /></span> <span className="reply-quote-text">{event.replyTo.excerpt}</span>
        </button>
      ) : null}
      <div className="event-head">
        <span className="event-time" title={new Date(event.ts).toLocaleString('zh-CN', { hour12: false })}>{formatEventTime(event.ts, now)}</span>
        <span className="event-actor">
          {inScope && isUserAuthor(event.actor) ? '你' : <Who name={event.actor} />}
          {event.kind === 'agent_message' && event.to ? <> → <Who name={event.to} /></> : null}
        </span>
        {isMessage && event.body !== undefined ? null : <span className="event-kind">{event.kind}</span>}
        {ownNo !== undefined && view.scope?.startsWith('TK-') ? <span className="hint">#{ownNo}</span> : null}
        {inScope && event.delivery ? <span className="hint" data-testid="comment-delivery">{event.delivery}</span> : null}
        {isRejectedMerge(event) ? <span className="tag tag-neutral">打回</span> : null}
        {fromUser && event.movedFrom ? <span className="route-badge moved-from">从 {event.movedFrom} 移来</span> : null}
        {fromUser && movedTo !== undefined ? <span className="route-badge moved-to">已移到 {movedTo}</span> : null}
        {canMove ? <MoveToProject seq={event.seq} /> : null}
        {/* 右侧组：整体靠右（唯一的 margin-left:auto），分诊转发标记永远是最右一个（TK-241） */}
        <span className="event-head-right">
          {repliedBy.length > 0 ? (
            <button
              type="button"
              className="reply-count"
              data-testid="reply-count"
              title="依次跳到这些回复"
              onClick={() => {
                view.jumpTo(repliedBy[jumpIdx.current % repliedBy.length] as number)
                jumpIdx.current += 1
              }}
            >
              {repliedBy.length} 条回复
            </button>
          ) : null}
          {copyText ? <CopyButton text={copyText} label={inScope && isMessage ? '复制这条回复' : '复制这条消息'} className="copy-head" /> : null}
          {(event.message || isReplyable(event)) && movedTo === undefined ? (
            <button type="button" className="reply-btn" data-testid="reply-btn" title={inScope ? '引用到下面的输入框' : AGENT_REPLY_KINDS.has(event.kind) ? '追问：直接发给这条消息的发送者，不再经过分诊' : '回复这条消息'} onClick={() => view.onReply(event)}>
              ↩ {!inScope && AGENT_REPLY_KINDS.has(event.kind) ? '追问' : '回复'}
            </button>
          ) : null}
          {monitorAction ? (
            <button type="button" className="btn small monitor-event-btn" data-testid="monitor-event-btn" onClick={() => openDetail(monitorRef(monitorAction.name))}>
              {monitorAction.label}
            </button>
          ) : null}
          {target && event.ref !== view.scope ? (
            <button type="button" className="event-ref" onClick={() => openDetail(target)}>
              {event.ref}
            </button>
          ) : event.ref && !isMessage && event.ref !== view.scope ? (
            <span className="event-ref-text">{event.ref}</span>
          ) : null}
          {/* 「已由 TK-n 跟踪」弱标记（本机看板 TK-28）：可点开任务 / 讨论 */}
          {(event.trackedBy ?? []).map((id) => (
            <button key={id} type="button" className="route-badge tracked-by" data-testid="tracked-by" title={`${id} 在处理这个问题，点击打开`} onClick={() => openDetail(id)}>
              已由 {id} 跟踪
            </button>
          ))}
          {isMessage ? <ObjectTags objects={cornerObjects(event, view.scope)} seq={event.seq} /> : null}
          {fromUser && event.targetRef === 'Roadmap' ? <span className="route-badge target-badge">→ Roadmap</span> : null}
          {fromUser && movedTo === undefined ? <RouteBadges seq={event.seq} mentions={event.mentions} configTargets={event.configTargets} routes={routes} pending={state.pending === true} undelivered={state.undelivered === true} /> : null}
        </span>
      </div>
      {event.attachments && event.attachments.length > 0 ? <SentAttachments attachments={event.attachments} /> : null}
      {fromUser && movedTo === undefined && state.inputStatus ? <InputStatusLine status={state.inputStatus} /> : null}
      {/* 图的右键菜单并进本行的消息菜单（TK-738） */}
      <HostedDiagramMenu.Provider value>{body()}</HostedDiagramMenu.Provider>
      {repeatList.length > 0 ? (
        <div className="notice-repeat" data-testid="notice-repeat" title={repeatList.map((r) => `${formatEventTime(r.ts)} ${humanize(r.text).split('\n')[0]}`).join('\n')}>
          {repeatLabel(event, repeatList)}（{[event, ...repeatList].map((r) => formatEventTime(r.ts)).join('、')}）
        </div>
      ) : null}
      {menu ? (
        <MessageMenu
          anchor={menu}
          extra={diagram ? [{ key: 'copy-image', label: '复制图片', testId: 'diagram-copy-image', onClick: () => diagramCopy.copy(diagram, menu) }] : undefined}
          event={event}
          moved={movedTo !== undefined}
          canMove={canMove}
          resendable={resendable}
          issueKey={acked ? undefined : event.issueKey}
          quote={view.scope !== undefined}
          onAckIssue={() => setAcked(true)}
          onReply={view.onReply}
          onClose={close}
        />
      ) : null}
      {diagramCopy.hint}
    </div>
  )
}
