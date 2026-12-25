import { TIER_LABEL, workerTier } from '@shared/dispatchRules'
import { Who, useHumanize, useMentionDisplay } from '../useNames'
import { OnboardingCard, useCardDismissed } from './OnboardingCard'
import { SetupChatCard } from './SetupChatCard'
import { START_EXAMPLES, showStartCard } from '../onboardingLogic'
import { useTypingPing } from '../useTypingPing'
import { isWorker } from '@shared/roles'
import { quotaQueuedText } from '@shared/quota'
import { createContext, Fragment, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ConfigTarget, FlagshipEvent } from '@shared/types'
import { questionComments } from '@flagship/board-core'
import { DiscussionForm } from './DiscussionForm'
import { MultilineHint, useMultilineHint } from './MultilineHint'
import { useStore } from '../store'
import { DISCUSSION_STATUS_LABEL, eventRefTarget, monitorRef } from './labels'
import { Markdown } from './Markdown'
import { useFocusRequest } from '../useFocusRequest'
import { shouldCloseDrawerOnMainFocus } from '../drawerLogic'
import { adjustSuffix, buildRouting, routeBadges, shortTarget, type Route } from '../routing'
import { deriveInputStatuses, responsesByInput, type InputStatus } from '@shared/inputStatus'
import { arrangeConversations, DEFAULT_MAIN_ENTRY_VIEW } from '@shared/conversationGroups'
import { groupTimeline, isRecoveredNotice, mergeNoticeRepeats, repeatLabel, type EventLevel, type TimelineItem } from '../timelineGroups'
import { actorsOf, EMPTY_FILTER, filterEvents, highlightParts, isFilterActive, itemIndexOfSeq, limitToInclude, loadLastSeen, PAGE_SIZE, saveLastSeen, searchEvents, stepHit, unreadSince, windowItems, type TimelineFilter } from '../timelineView'
import { TimelineToolbar } from './TimelineToolbar'
import { useRestartBlocker } from '../useRestartBlocker'
import { autoGrowHeight, composerKeyAction, composerKeyOf, composerPlaceholder, isMacPlatform, sendButtonTitle, sendKeyHint, insertAtCaret, removePlaceholder, shouldRestoreCaret, syncAttachments } from '../composerLogic'
import { canMoveInput, movedInputs } from '@shared/moveInput'
import { isReplyable, replyIndex, replyToOf } from '@shared/reply'
import { ProjectIconView } from './ProjectIconView'
import { useNow } from '../useNow'
import { pendingApprovalSeqs, monitorEventAction } from '../monitorLogic'
import { AttachmentStrip, SentAttachments } from './Attachments'
import { ingestFiles } from '../attachmentPaste'
import { MessageMenu } from './MessageMenu'
import { CopyButton } from './CopyButton'
import { eventCopyMarkdown } from '../messageMenu'
import { TIMELINE_HIDDEN_KINDS } from '@shared/misroute'
import { dropMissingImages, EMPTY_MAIN_DRAFT, type DraftImage, type DraftReply } from '../mainDraft'
import { applySkill, filterSkills, skillTrigger, skillWatermark, type SkillEntry, type SkillTrigger } from '@shared/skills'
import type { RepoFileSearch } from '@shared/discussionRepo'
import { objectKindOf, targetLabel, type MentionObject } from '@shared/mentionObject'
import { AgentRequestCard, AgentRequestsCtx } from './AgentConfirmDialog'
import { CrossProjectCard } from './CrossProjectCard'
import { useAgentRequests } from '../useAgentRequests'
import { AttentionBar } from './AttentionBar'
import { applyMention, decorateMentions, fileCandidates, mentionToken, removeMention, filterCandidates, MENTION_GROUP_LABEL, mentionTrigger, serializeMentions, tokenBeforeCaret, tokenTable, toCandidates, type MentionCandidate, type MentionTrigger } from '../mentionLogic'
import { anchorOffsetFor, createFollowGate, tickMenuAnchor, type FollowGate, type MenuAnchorOffset } from '../timelineFollow'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function kindClass(kind: FlagshipEvent['kind'], level?: EventLevel, opts: { acked?: boolean; noticeLevel?: 'warn' | 'info'; recovered?: boolean } = {}): string {
  // 告警级别来自 timelineGroups.classifyEvents：与折叠组摘要同一口径，展开后行的颜色必与组一致。
  // 「知道了」（本机看板 TK-28）与「已恢复」：文案保留，但不再用告警色。
  if (level && !opts.acked && !opts.recovered) return `ev-${level}`
  if (opts.recovered) return 'ev-recovered'
  if (opts.acked) return 'ev-info'
  if (kind === 'notice') return opts.noticeLevel === 'warn' ? 'ev-notice-warn' : 'ev-info'
  if (kind === 'user_input') return 'ev-user'
  if (kind === 'routed') return 'ev-routed'
  if (kind === 'post_to_user' || kind === 'message_to_user') return 'ev-post'
  if (kind === 'question_to_user') return 'ev-question'
  if (kind === 'agent_request') return 'ev-agent'
  return 'ev-info' // 已解决 / 无害的 error 与 merge_result（打回后已合并）不再标色
}

/** 只回收粘贴时创建的 blob URL（恢复出来的 data URL 不需要）。 */
function revokeUrl(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}

function formatTime(ts: string): string {
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleTimeString('zh-CN', { hour12: false })
}

/** 输入下方的处理状态行（D-96 M3）：已转交 / 处理中 / 已回复（点击滚动到回应）/ 已转成 D-n（点击打开详情）。 */
function InputStatusLine({ status }: { status: InputStatus }): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug)
  const openDetail = useStore((s) => s.openDetail)
  const reply = useContext(ReplyCtx)
  const who = shortTarget(status.target, slug)
  const common = { 'data-testid': 'input-status', 'data-status': status.kind, title: `${who}：${STATUS_TITLE[status.kind]}` } as const
  const jump = (s: { seq: number; ref?: string }): void => (s.ref === undefined ? reply.jumpTo(s.seq) : openDetail(s.ref))
  if (status.kind === 'replied') {
    return (
      <button type="button" className="input-status state-replied" {...common} onClick={() => jump(status)}>
        ✓ {who} 已回复 ↓
      </button>
    )
  }
  if (status.kind === 'processing') {
    return (
      <button type="button" className="input-status state-working" {...common} onClick={() => jump(status)}>
        ⏳ {who} 处理中 ↓
      </button>
    )
  }
  if (status.kind === 'created') {
    const ref = status.ref
    return (
      <button type="button" className="input-status state-created" {...common} onClick={() => openDetail(ref)}>
        ✓ 已转成 {ref}
      </button>
    )
  }
  return (
    <div className={`input-status state-${status.kind}`} {...common}>
      {status.kind === 'busy' ? `✓ 已送达，${who} 正在忙` : status.kind === 'working' ? `⏳ ${who} 处理中…` : `→ ${who} · 已转交`}
    </div>
  )
}

/** agent 发给用户的消息：回复按钮显示为「追问」，发出后直达发送者（D-96 M4） */
const AGENT_REPLY_KINDS: ReadonlySet<FlagshipEvent['kind']> = new Set<FlagshipEvent['kind']>(['message_to_user', 'post_to_user', 'question_to_user'])

const STATUS_TITLE: Record<InputStatus['kind'], string> = { routed: '已转交，等待处理', working: '收件人正忙，还没有给出回应', busy: '消息已写进会话，收件人做完当前这一步就会读到', processing: '只先回了一句，还没给结果，点击跳到那句话', replied: '已回复，点击跳到回应', created: '已转成讨论 / 任务，点击打开' }

/** 当前项目是否打开了「消息直达 Architect」（TK-555）。 */
const useDirectMode = (): boolean => useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)?.directToArchitect === true)

function RouteBadges({
  seq,
  mentions,
  configTargets,
  routes,
  pending,
  undelivered
}: {
  seq: number
  mentions?: string[]
  configTargets?: ConfigTarget[]
  routes: Route[]
  pending: boolean
  undelivered: boolean
}): React.JSX.Element | null {
  const slug = useStore((s) => s.currentSlug)
  const resend = useStore((s) => s.resendInput)
  const direct = useDirectMode()
  const notSent = direct ? '超过 2 分钟没有送达，会话可能还没准备好' : '超过 2 分钟没有被转发，triage 可能没有处理'
  const badges = routeBadges(mentions, routes, undelivered)
  const architect = useStore((s) => s.sessions.find((x) => x.role === 'architect')?.name)
  // triage 所属账号限额中、这条输入还没转发：它在待投递队列里排队，额度恢复后按序补送（TK-296）
  const triageQuota = useStore((s) => s.sessions.find((x) => x.role === 'triage')?.quota)
  const now = useNow()
  const queuedBadge =
    pending && routes.length === 0 && triageQuota ? (
      <span className="route-badge queued" data-testid="route-queued" title="triage 所属账号限额中，消息已进入队列，额度恢复后按顺序补送">
        {quotaQueuedText(triageQuota, now)}
      </span>
    ) : null
  // 没有 @ 指名也没有转发：沿用原来的"分诊中…"/"未送达"；超时未转发的输入（含 @ 指名的）都可重新发送。
  if (badges.length === 0) {
    if (queuedBadge) return <span className="route-badges">{queuedBadge}</span>
    if (undelivered) {
      return (
        <span className="route-badges">
          <span className="route-badge undelivered" title={notSent}>
            未送达
          </span>
          <button type="button" className="btn small" onClick={() => void resend(seq)}>
            重新发送
          </button>
        </span>
      )
    }
    return pending ? <span className="route-badge pending">{direct ? '送达中…' : '分诊中…'}</span> : null
  }
  const stuck = routes.length === 0 && undelivered && !queuedBadge
  return (
    <span className="route-badges">
      {queuedBadge}
      {badges.map((b) => (
        <span
          key={`${b.state}:${b.target}`}
          className={`route-badge state-${b.state}`}
          title={b.state === 'pending' ? (direct ? '正在送达' : '已 @ 指名，等 triage 转发后确认') : b.state === 'undelivered' ? notSent : b.summary}
        >
          → {shortTarget(b.target, slug)}
          {b.target === architect ? adjustSuffix(configTargets) : ''}
          {b.state === 'pending' ? (direct ? '（送达中）' : '（待确认）') : b.state === 'undelivered' ? '（未送达）' : ''}
        </span>
      ))}
      {stuck ? (
        <button type="button" className="btn small" onClick={() => void resend(seq)}>
          重新发送
        </button>
      ) : null}
    </span>
  )
}

/** 用户消息的目标对象角标（TK-230）：→ D-n / TK-n / P-n，点击打开详情（阶段没有详情面板时只显示）。 */
function TargetBadge({ ref_ }: { ref_: string }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const kind = objectKindOf(ref_)
  const clickable = kind === 'discussion' || kind === 'task'
  return clickable ? (
    <button type="button" className="route-badge target-badge" title={`打开 ${ref_}`} onClick={() => openDetail(ref_)}>
      → {ref_}
    </button>
  ) : (
    <span className="route-badge target-badge">→ {ref_}</span>
  )
}

function MentionPicker({
  items,
  active,
  onPick,
  onHover
}: {
  items: MentionCandidate[]
  active: number
  onPick(c: MentionCandidate): void
  onHover(i: number): void
}): React.JSX.Element {
  return (
    <div className="mention-picker" role="listbox" aria-label="选择要 @ 的会话或对象">
      {items.length === 0 ? <div className="mention-empty">没有匹配的会话、讨论、任务或阶段</div> : null}
      {items.map((c, i) => (
        <Fragment key={`${c.kind}:${c.name}`}>
          {i === 0 || items[i - 1].kind !== c.kind ? <div className="mention-group">{MENTION_GROUP_LABEL[c.kind]}</div> : null}
        <div
          role="option"
          aria-selected={i === active}
          className={`mention-item${i === active ? ' active' : ''}${c.disabled ? ' disabled' : ''}`}
          aria-disabled={c.disabled === true}
          // mousedown 而非 click：避免输入框先失焦
          onMouseDown={(e) => {
            e.preventDefault()
            onPick(c)
          }}
          onMouseEnter={() => onHover(i)}
        >
          {c.kind === 'discussion' || c.kind === 'task' || c.kind === 'phase' || c.kind === 'file' ? null : <span className={`dot dot-${c.status}`} />}
          <span className="mention-role">{c.display ?? c.role}</span>
          {c.ref && c.ref !== (c.display ?? c.role) ? <span className="worker-ref">({c.ref})</span> : null}
          {c.summary ? <span className="mention-summary">- {c.summary}</span> : null}
        </div>
        </Fragment>
      ))}
    </div>
  )
}

/** `/` 弹出的 skill 列表（TK-337）：与 @ 列表同一套样式，行内显示 `/名字`、描述（截断）、来源标签。 */
function SkillPicker({ items, active, onPick, onHover }: { items: SkillEntry[]; active: number; onPick(s: SkillEntry): void; onHover(i: number): void }): React.JSX.Element {
  return (
    <div className="mention-picker skill-picker" role="listbox" aria-label="选择要使用的 skill" data-testid="skill-picker">
      {items.map((sk, i) => (
        <div
          key={sk.name}
          role="option"
          aria-selected={i === active}
          className={`mention-item${i === active ? ' active' : ''}`}
          data-testid="skill-item"
          // mousedown 而非 click：避免输入框先失焦
          onMouseDown={(e) => {
            e.preventDefault()
            onPick(sk)
          }}
          onMouseEnter={() => onHover(i)}
        >
          <span className="mention-role">/{sk.name}</span>
          {sk.description ? <span className="mention-summary">{sk.description}</span> : null}
          <span className="skill-source">{sk.source}</span>
        </div>
      ))}
    </div>
  )
}

/** 输入框里 `/名字 ` 之后的灰色水印（TK-337）：叠在 textarea 上、不挡点击；前缀用透明字占位，字体 / 内边距取自同级 textarea 的计算样式。 */
function SkillWatermark({ text, prefix }: { text: string; prefix: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [style, setStyle] = useState<React.CSSProperties>({})
  useLayoutEffect(() => {
    const ta = ref.current?.parentElement?.querySelector('textarea')
    if (!ta) return
    const cs = getComputedStyle(ta)
    setStyle({
      font: cs.font,
      letterSpacing: cs.letterSpacing,
      lineHeight: cs.lineHeight,
      padding: `calc(${cs.paddingTop} + ${cs.borderTopWidth}) calc(${cs.paddingRight} + ${cs.borderRightWidth}) 0 calc(${cs.paddingLeft} + ${cs.borderLeftWidth})`
    })
  }, [])
  return (
    <div ref={ref} className="skill-watermark" aria-hidden="true" data-testid="skill-watermark" style={style}>
      <span className="skill-watermark-prefix">{prefix}</span>
      <span className="skill-watermark-text">{text}</span>
    </div>
  )
}

/** 回复相关的共享状态（TK-147）：消息行的"↩ 回复"、气泡引用块跳转、"N 条回复"，经 context 传给折叠组里的行。 */
interface ReplyCtxValue {
  onReply(e: FlagshipEvent): void
  jumpTo(seq: number): void
  /** 当前高亮的消息 seq（跳转后 2 秒） */
  highlight: number | null
  /** 原消息 seq → 回复它的 user_input seq（按时间顺序） */
  replies: ReadonlyMap<number, number[]>
}
const ReplyCtx = createContext<ReplyCtxValue>({ onReply: () => undefined, jumpTo: () => undefined, highlight: null, replies: new Map() })

/** 时间线搜索状态（TK-212）：命中行加标记，当前命中行加强调，单行摘要里高亮命中词。 */
interface SearchCtxValue {
  query: string
  hits: ReadonlySet<number>
  current: number | null
}
const SearchCtx = createContext<SearchCtxValue>({ query: '', hits: new Set(), current: null })

function Highlighted({ text, query }: { text: string; query: string }): React.JSX.Element {
  if (query.trim() === '') return <>{text}</>
  return (
    <>
      {highlightParts(text, query).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  )
}

/** 提问卡片：标题、提问者、讨论状态；待回答时可"去回答"（打开讨论详情），其余状态按讨论状态标注（已回答 / 讨论中 / 已定论）。 */
function QuestionCard({ event }: { event: FlagshipEvent }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const discussion = useStore((s) => s.discussions.find((d) => d.id === event.ref))
  const status = discussion?.status
  const answered = status !== undefined && status !== 'needs-user'
  // 表单（TK-223；D-73 起是单独的提问评论，旧讨论的表单在主题里）：待回答时直接在卡片里点选作答；已作答的不再占位（详情里只读回显）
  const pending = discussion ? questionComments(discussion.body).find((c) => !c.answered) : undefined
  return (
    <div className={`question-card${answered ? ' answered' : ''}`} data-testid="question-card">
      <div className="question-title">{event.text}</div>
      <div className="question-meta">
        <span>提问者：<Who name={event.actor} /></span>
        <span className={`tag tag-${status ?? 'needs-user'}`}>{DISCUSSION_STATUS_LABEL[status ?? 'needs-user']}</span>
        {event.ref && !answered ? (
          <button type="button" className="btn small primary" onClick={() => openDetail(event.ref as string)}>
            去回答
          </button>
        ) : null}
      </div>
      {pending && discussion && !answered ? <DiscussionForm discussionId={discussion.id} formKey={pending.key} questions={pending.questions} /> : null}
    </div>
  )
}

/** 用户消息气泡上的"移到其他项目…"：列出其他已打开项目，选定后原文移过去（TK-137）。 */
function MoveToProject({ seq }: { seq: number }): React.JSX.Element {
  const [others, setOthers] = useState<Array<{ slug: string; name: string }> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const open = (): void => {
    setError(null)
    window.flagship
      .listOpenProjects()
      .then((r) => setOthers(r.others.map((o) => ({ slug: o.slug, name: o.name }))))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }
  const move = (slug: string, name: string): void => {
    if (!window.confirm(`把这条消息移到「${name}」？这里会标记为已移走，已转发的收件人会收到作废通知。`)) return
    setOthers(null)
    window.flagship.moveUserInput(seq, slug).catch((e: unknown) => setError(`移动失败：${e instanceof Error ? e.message : String(e)}`))
  }
  return (
    <span className="move-to-project">
      {others === null ? (
        <button type="button" className="btn small" data-testid="move-input" onClick={open} title="消息发错了项目？一键移到另一个已打开的项目">
          移到其他项目…
        </button>
      ) : others.length === 0 ? (
        <span className="hint">没有其他已打开的项目 <button type="button" className="btn small" onClick={() => setOthers(null)}>知道了</button></span>
      ) : (
        <>
          {others.map((o) => (
            <button key={o.slug} type="button" className="btn small" onClick={() => move(o.slug, o.name)}>
              → {o.name}
            </button>
          ))}
          <button type="button" className="btn small" onClick={() => setOthers(null)}>
            取消
          </button>
        </>
      )}
      {error ? <span className="composer-error">{error}</span> : null}
    </span>
  )
}

/** 时间线右键菜单与贴底自动滚动的协同（本机看板 TK-35）：MainEntry 实现一次，各 EventRow 调用 */
interface TimelineMenuFollow {
  gate: FollowGate
  /** 菜单打开：暂停程序触发的贴底自动滚动（新事件照常渲染，只是不自动滚） */
  open(): void
  /** 菜单关闭：解除暂停；用户仍是贴底状态时补一次「滚到最新」 */
  close(): void
}

function EventRow({ event, routes, pending, undelivered, level, movedTo, now, inputStatus, inConversation, followUp, repeats, menuFollow }: { event: FlagshipEvent; routes?: Route[]; pending?: boolean; undelivered?: boolean; level?: EventLevel; movedTo?: string; now?: number; inputStatus?: InputStatus; inConversation?: boolean; /** 组内的追问输入（TK-482） */ followUp?: boolean; /** 同一 issueKey 合并进来的重复提示（本机看板 TK-28） */ repeats?: readonly FlagshipEvent[]; menuFollow: TimelineMenuFollow }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const sessions = useStore((s) => s.sessions)
  const monitors = useStore((s) => s.monitors)
  const monitorNames = monitors.map((w) => w.name)
  const mentionDisplay = useMentionDisplay()
  const humanize = useHumanize()
  // 「知道了」（本机看板 TK-28）：点了之后该行立即改为非告警显示（文案保留），之后同一问题的重复报告由主进程按 notice 写
  const [acked, setAcked] = useState(false)
  const repeatList = repeats ?? []
  const lastRepeat = repeatList[repeatList.length - 1]
  const recovered = isRecoveredNotice(event) || (lastRepeat !== undefined && isRecoveredNotice(lastRepeat))
  const cls = kindClass(event.kind, level, { acked, noticeLevel: event.level, recovered })
  const monitorAction = monitorEventAction(event, monitors)
  const reply = useContext(ReplyCtx)
  const search = useContext(SearchCtx)
  const hitCls = search.current === event.seq ? ' search-current' : search.hits.has(event.seq) ? ' search-hit' : ''
  const repliedBy = reply.replies.get(event.seq)
  const jumpIdx = useRef(0)
  // 只有讨论 / 任务编号与已知会话名可点开详情；其余引用显示为纯文本。
  const target = event.ref ? eventRefTarget(event.ref, sessions.map((s) => s.name), monitorNames) : null
  const sysText = humanize(event.text)
  const summary = sysText.split('\n')[0]
  // 「已恢复」行（本机看板 TK-28）：不再醒目，主行显示「已恢复 · 原文摘要」（lead 自带恢复标记时去掉重复的标记）
  const baseSummary = summary.replace(/（已恢复）$/, '').replace(/^已恢复[:：]?\s*/, '')
  const rowText = recovered ? `已恢复 · ${baseSummary}` : summary
  // 同一问题的重复提示合并（TK-28）：「持续 N 小时 · 第 n 次」+ 每一次的时间
  const repeatLine = repeatList.length > 0 ? repeatLabel(event, repeatList) : ''
  // 右键菜单（TK-301）：选中了文字时交给原生编辑菜单（拷贝 / 全选）；输入控件里交给原生菜单；其余弹消息菜单
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  // 菜单打开期间跟随所在行（本机看板 TK-35）：记下相对行的偏移，逐帧按行的当前位置重算锚点
  const menuOffset = useRef<MenuAnchorOffset | null>(null)
  const menuAnchor = useRef<{ x: number; y: number } | null>(null)
  const menuOpenRef = useRef(false)
  const closeMenu = useCallback((): void => {
    if (!menuOpenRef.current) return
    menuOpenRef.current = false
    menuOffset.current = null
    menuAnchor.current = null
    setMenu(null)
    // 解除贴底暂停；用户仍是贴底状态时补一次「滚到最新」（菜单打开期间新事件已渲染但未自动滚）
    menuFollow.close()
  }, [menuFollow])
  // 行被卸载（分页 / 过滤 / 分组重排）而菜单还开着：把贴底暂停的计数还回去，避免自动滚动被永久暂停
  useEffect(() => () => {
    if (menuOpenRef.current) menuFollow.close()
  }, [menuFollow])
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
  const canMove = event.kind === 'user_input' && !event.targetRef && movedTo === undefined && now !== undefined && canMoveInput([event], event.seq, now).ok
  const resendable = event.kind === 'user_input' && movedTo === undefined && undelivered === true && (routes ?? []).length === 0
  // macOS 上右键会先选中光标下的词：在 mousedown 捕获阶段记下「右键前是否已有选区」，据此判断用户是不是在选中文字上右键
  const hadSelection = useRef(false)
  const onMouseDownCapture = (e: React.MouseEvent): void => {
    if (e.button === 2) hadSelection.current = (window.getSelection()?.toString().trim() ?? '') !== ''
  }
  const onContextMenu = (e: React.MouseEvent): void => {
    if (hadSelection.current) return
    if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return
    e.preventDefault()
    window.getSelection()?.removeAllRanges()
    const rect = rowRef.current?.getBoundingClientRect()
    if (rect) menuOffset.current = anchorOffsetFor(e.clientX, e.clientY, rect)
    menuAnchor.current = { x: e.clientX, y: e.clientY }
    menuOpenRef.current = true
    menuFollow.open()
    setMenu(menuAnchor.current)
  }
  const copyText = eventCopyMarkdown(event)
  return (
    <div id={`ev-${event.seq}`} ref={rowRef} onMouseDownCapture={onMouseDownCapture} onContextMenu={onContextMenu} className={`event ${cls}${movedTo !== undefined ? ' moved' : ''}${inConversation ? ' in-conversation' : ''}${followUp ? ' follow-up' : ''}${reply.highlight === event.seq ? ' reply-highlight' : ''}${hitCls}`}>
      {/* 分组模式下已并入原消息分组的追问：原消息就在附近，不再重复显示引用摘要（TK-484）；未并组的回复仍显示 */}
      {event.replyTo && !followUp ? (
        <button type="button" className="reply-quote" data-testid="reply-quote" title="跳到原消息" onClick={() => reply.jumpTo(event.replyTo?.seq ?? 0)}>
          <span className="reply-quote-actor">↩ <Who name={event.replyTo.actor} plain /></span> <span className="reply-quote-text">{event.replyTo.excerpt}</span>
        </button>
      ) : null}
      <div className="event-head">
        <span className="event-time">{formatTime(event.ts)}</span>
        <span className="event-actor"><Who name={event.actor} /></span>
        <span className="event-kind">{event.kind}</span>
        {event.kind === 'merge_result' && event.text.includes('被驳回') ? <span className="tag tag-neutral">打回</span> : null}
        {event.kind === 'user_input' && event.movedFrom ? <span className="route-badge moved-from">从 {event.movedFrom} 移来</span> : null}
        {event.kind === 'user_input' && movedTo !== undefined ? <span className="route-badge moved-to">已移到 {movedTo}</span> : null}
        {canMove ? <MoveToProject seq={event.seq} /> : null}
        {/* 右侧组：整体靠右（唯一的 margin-left:auto），分诊转发标记永远是最右一个（TK-241） */}
        <span className="event-head-right">
          {repliedBy && repliedBy.length > 0 ? (
            <button
              type="button"
              className="reply-count"
              data-testid="reply-count"
              title="依次跳到这些回复"
              onClick={() => {
                reply.jumpTo(repliedBy[jumpIdx.current % repliedBy.length])
                jumpIdx.current += 1
              }}
            >
              {repliedBy.length} 条回复
            </button>
          ) : null}
          {copyText ? <CopyButton text={copyText} label="复制这条消息" className="copy-head" /> : null}
          {isReplyable(event) && movedTo === undefined ? (
            <button type="button" className="reply-btn" data-testid="reply-btn" title={AGENT_REPLY_KINDS.has(event.kind) ? '追问：直接发给这条消息的发送者，不再经过分诊' : '回复这条消息'} onClick={() => reply.onReply(event)}>
              ↩ {AGENT_REPLY_KINDS.has(event.kind) ? '追问' : '回复'}
            </button>
          ) : null}
          {monitorAction ? (
            <button type="button" className="btn small monitor-event-btn" data-testid="monitor-event-btn" onClick={() => openDetail(monitorRef(monitorAction.name))}>
              {monitorAction.label}
            </button>
          ) : null}
          {target ? (
            <button type="button" className="event-ref" onClick={() => openDetail(target)}>
              {event.ref}
            </button>
          ) : event.ref ? (
            <span className="event-ref-text">{event.ref}</span>
          ) : null}
          {/* 「已由 TK-n 跟踪」弱标记（本机看板 TK-28）：可点开任务 / 讨论 */}
          {(event.trackedBy ?? []).map((id) => (
            <button key={id} type="button" className="route-badge tracked-by" data-testid="tracked-by" title={`${id} 在处理这个问题，点击打开`} onClick={() => openDetail(id)}>
              已由 {id} 跟踪
            </button>
          ))}
          {event.kind === 'user_input' && event.targetRef ? <TargetBadge ref_={event.targetRef} /> : null}
          {event.kind === 'user_input' && movedTo === undefined ? <RouteBadges seq={event.seq} mentions={event.mentions} configTargets={event.configTargets} routes={routes ?? []} pending={pending === true} undelivered={undelivered === true} /> : null}
        </span>
      </div>
      {event.kind === 'user_input' && event.attachments && event.attachments.length > 0 ? <SentAttachments attachments={event.attachments} /> : null}
      {event.kind === 'user_input' && movedTo === undefined && inputStatus ? <InputStatusLine status={inputStatus} /> : null}
      {event.kind === 'post_to_user' || event.kind === 'message_to_user' ? (
        <Markdown>{event.text}</Markdown>
      ) : event.kind === 'question_to_user' ? (
        <QuestionCard event={event} />
      ) : event.kind === 'agent_request' ? (
        <AgentRequestCard event={event} />
      ) : event.kind === 'cross_project' && event.ref?.startsWith('X-') ? (
        <CrossProjectCard event={event} />
      ) : event.kind === 'user_input' ? (
        <div className="event-md">
          <Markdown>{decorateMentions(event.text, mentionDisplay)}</Markdown>
        </div>
      ) : event.kind === 'external_message' ? (
        <div className="event-text event-external">{sysText}</div>
      ) : event.kind === 'routed' ? (
        <div className="event-text">{sysText}</div>
      ) : (
        <div className="event-text event-oneline" title={sysText}>
          <Highlighted text={rowText} query={search.query} />
        </div>
      )}
      {repeatList.length > 0 ? (
        <div className="notice-repeat" data-testid="notice-repeat" title={repeatList.map((r) => `${formatTime(r.ts)} ${humanize(r.text).split('\n')[0]}`).join('\n')}>
          {repeatLine}
          （{[event, ...repeatList].map((r) => formatTime(r.ts)).join('、')}）
        </div>
      ) : null}
      {menu ? (
        <MessageMenu
          anchor={menu}
          event={event}
          moved={movedTo !== undefined}
          canMove={canMove}
          resendable={resendable}
          issueKey={acked ? undefined : event.issueKey}
          onAckIssue={() => setAcked(true)}
          onReply={reply.onReply}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  )
}

function EventGroup({ group, expanded, onToggle, menuFollow }: { group: Extract<TimelineItem, { type: 'group' }>; expanded: boolean; onToggle(): void; menuFollow: TimelineMenuFollow }): React.JSX.Element {
  const { summary, events } = group
  const range = summary.from === summary.to ? formatTime(summary.from) : `${formatTime(summary.from)}–${formatTime(summary.to)}`
  return (
    <div className={`event-group${summary.severity ? ` ${summary.severity}` : ''}`} data-testid="event-group">
      <button type="button" className="event-group-head" aria-expanded={expanded} onClick={onToggle}>
        <span className="caret">{expanded ? '▾' : '▸'}</span>
        <span className="event-group-summary">{[`${summary.count} 条事件`, range, ...summary.segments].join(' · ')}</span>
      </button>
      {expanded ? (
        <div className="event-group-body">
          {(() => {
            // 同一 issueKey 的重复提示合并成一行（本机看板 TK-28）：只有 lead 成行，其余进它的「第 n 次」
            const { leadBy, repeatsOf } = mergeNoticeRepeats(events)
            return events
              .filter((e) => !leadBy.has(e.seq))
              .map((e) => <EventRow key={e.seq} event={e} level={group.levels.get(e.seq)?.level} repeats={repeatsOf.get(e.seq)} menuFollow={menuFollow} />)
          })()}
        </div>
      ) : null}
    </div>
  )
}

export function MainEntry(): React.JSX.Element {
  const events = useStore((s) => s.events)
  const agentRequests = useAgentRequests() // 时间线上 agent 操控请求卡片的实时状态（TK-356）
  const boardLoaded = useStore((s) => s.boardLoaded)
  // 展开状态以组首个事件的 seq 为键，仅保存在本组件中（不持久化）；新事件追加进末尾分组时键不变，状态保持。
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<number>>(new Set())
  // 已关联到用户输入的 routed 事件不再单独显示，转发目标以角标形式显示在用户消息上。
  const routing = useMemo(() => buildRouting(events), [events])
  const direct = useDirectMode()
  const sessionList = useStore((s) => s.sessions)
  const busyNames = useMemo(() => new Set(sessionList.filter((x) => x.status === 'busy').map((x) => x.name)), [sessionList])
  const inputStatuses = useMemo(() => deriveInputStatuses(events, routing, busyNames), [events, routing, busyNames])
  const moved = useMemo(() => movedInputs(events), [events])
  const nowMs = useNow()
  const monitors = useStore((s) => s.monitors)
  const pendingMonitor = useMemo(() => pendingApprovalSeqs(events, monitors), [events, monitors])
  // 时间线可见的全量事件（不受分页影响）：搜索、过滤、未读都在它上面算（TK-212）
  const shown = useMemo(() => events.filter((e) => !routing.hidden.has(e.seq) && !TIMELINE_HIDDEN_KINDS.has(e.kind)), [events, routing])
  const [filter, setFilterState] = useState<TimelineFilter>(EMPTY_FILTER)
  const filtered = useMemo(() => filterEvents(shown, filter), [shown, filter])
  const actors = useMemo(() => actorsOf(shown), [shown])
  // 主入口显示方式（D-99）：对话分组时，回应排到对应输入下方、整组按最后一条消息定位；时间线模式原样不动
  const viewMode = useStore((s) => s.settings?.settings.mainEntryView) ?? DEFAULT_MAIN_ENTRY_VIEW
  const arranged = useMemo(() => (viewMode === 'grouped' ? arrangeConversations(filtered, responsesByInput(events, routing)) : { ordered: filtered, grouped: new Set<number>(), followUps: new Set<number>() }), [viewMode, filtered, events, routing])
  const items = useMemo(() => groupTimeline([...arranged.ordered], (e) => pendingMonitor.has(e.seq) || arranged.grouped.has(e.seq)), [arranged, pendingMonitor])
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const hits = useMemo(() => searchEvents(arranged.ordered, deferredQuery), [arranged, deferredQuery])
  const hitSet = useMemo(() => new Set(hits), [hits])
  const [hitIdx, setHitIdx] = useState(-1)
  // 分页：只渲染最后 limit 个条目，滚到顶再加载更早的（渲染量与事件总数无关）
  const [limit, setLimit] = useState(PAGE_SIZE)
  const { visible, hiddenBefore } = windowItems(items, limit)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const stickBottom = useRef(true)
  // 右键菜单打开期间暂停贴底自动滚动；关闭时按贴底状态补一次「滚到最新」（本机看板 TK-35）。
  // 实现只初始化一次（useState 惰性初值），gate 计数放闭包里，不进 React 状态。
  const [menuFollow] = useState<TimelineMenuFollow>(() => {
    const gate = createFollowGate()
    return {
      gate,
      open: () => gate.pause(),
      close: () => {
        const el = listRef.current
        if (gate.resume(stickBottom.current) && el) el.scrollTop = el.scrollHeight
      }
    }
  })
  // 往上加载更早的一段时记下加载前的高度，渲染后补偿 scrollTop，视口不跳
  const growFrom = useRef<number | null>(null)
  const toggleGroup = (key: number): void =>
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const sendUserInput = useStore((s) => s.sendUserInput)
  const replies = useMemo(() => replyIndex(events), [events])
  const [highlight, setHighlight] = useState<number | null>(null)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 草稿（文本、光标、待发送的图片）存在 store 里，按项目区分：切换到会话终端再回来、重启 app 后都还在（TK-68）。
  const slug = useStore((s) => s.currentSlug) ?? ''
  // 换项目：搜索、过滤、分页回到初始状态（渲染期调整状态，不经 effect）
  const [viewSlug, setViewSlug] = useState(slug)
  if (viewSlug !== slug) {
    setViewSlug(slug)
    setFilterState(EMPTY_FILTER)
    setQuery('')
    setHitIdx(-1)
    setLimit(PAGE_SIZE)
  }
  const mainDraft = useStore((s) => s.mainDrafts[slug]) ?? EMPTY_MAIN_DRAFT
  const patchDraft = useStore((s) => s.patchMainDraft)
  const clearDraft = useStore((s) => s.clearMainDraft)
  const loadDraftFor = useStore((s) => s.loadMainDraft)
  const draft = mainDraft.text
  useTypingPing(draft)
  // 待发送的图片挂在输入框外面，文本里是 `[Image #n]` 占位符。
  const images = mainDraft.images
  const setDraft = (text: string): void => patchDraft(slug, { text })
  /** 以 store 里最新的草稿为准修改图片列表（粘贴是异步的，不能用渲染时的快照）。 */
  const updateImages = (fn: (prev: DraftImage[]) => DraftImage[]): void => patchDraft(slug, { images: fn(useStore.getState().mainDrafts[slug]?.images ?? []) })
  const [pasteError, setPasteError] = useState<string | null>(null)
  const sessions = useStore((s) => s.sessions)
  const schedulers = useStore((s) => s.schedulers)
  const project = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug))
  const taRef = useRef<HTMLTextAreaElement>(null)
  const multilineHint = useMultilineHint()
  useFocusRequest('main', taRef)
  const [caret, setCaretState] = useState(mainDraft.caret)
  const setCaret = (c: number): void => {
    setCaretState(c)
    patchDraft(slug, { caret: c })
  }
  const [pickerDismissed, setPickerDismissed] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const trigger: MentionTrigger | null = pickerDismissed ? null : mentionTrigger(draft, caret)
  const discussions = useStore((s) => s.discussions)
  const tasks = useStore((s) => s.tasks)
  const phases = useStore((s) => s.phases)
  const target: MentionObject | undefined = mainDraft.target
  const candidates = useMemo(
    () => toCandidates(sessions, Object.fromEntries((project?.sessions ?? []).filter((c) => isWorker(c)).map((c) => [c.role, `${TIER_LABEL[workerTier(c)]}档`])), monitors, schedulers, { discussions, tasks, phases }, project?.sessions ?? []),
    [sessions, project, monitors, schedulers, discussions, tasks, phases]
  )
  // @ 文件补全（D-74）：向主进程的文件索引查（含「新建文档」项）；过期结果丢弃
  const [fileSearch, setFileSearch] = useState<{ query: string; result: RepoFileSearch } | null>(null)
  const fileQuery = trigger?.query
  useEffect(() => {
    if (fileQuery === undefined) return
    let alive = true
    window.flagship
      .repoFileSearch(fileQuery)
      .then((result) => alive && setFileSearch({ query: fileQuery, result }))
      .catch(() => alive && setFileSearch(null))
    return () => {
      alive = false
    }
  }, [fileQuery])
  const files = fileCandidates(fileSearch && fileSearch.query === fileQuery ? fileSearch.result : null)
  // 已选定目标对象（一条消息只对应一个对象）：不能再 @ 会话，只能换选另一个对象
  const matches = trigger ? [...filterCandidates(target ? candidates.filter((c) => c.kind === 'discussion' || c.kind === 'task' || c.kind === 'phase') : candidates, trigger.query), ...files] : []
  const pickerOpen = trigger !== null
  // `/` skill 列表（TK-337）：输入框开头 / 行首输入 `/` 时弹出；没有匹配项时不拦截 Enter（按普通消息发送）
  const skillTrig: SkillTrigger | null = pickerDismissed || trigger !== null ? null : skillTrigger(draft, caret)
  const [skills, setSkills] = useState<SkillEntry[]>([])
  const skillActive = skillTrig !== null
  useEffect(() => {
    if (!skillActive) return
    let alive = true
    void window.flagship.listSkills(slug).then((l) => alive && setSkills(l)).catch(() => undefined)
    return () => {
      alive = false
    }
  }, [skillActive, slug])
  const skillMatches = skillTrig ? filterSkills(skills, skillTrig.query) : []
  const skillOpen = skillMatches.length > 0
  const skillIdx = Math.min(activeIdx, Math.max(0, skillMatches.length - 1))
  const pickSkill = (sk: SkillEntry): void => {
    if (!skillTrig) return
    const r = applySkill(draft, caret, skillTrig, sk.name)
    setDraft(r.text)
    setCaret(r.caret)
    setActiveIdx(0)
    restoreCaret(r.text, r.caret)
  }
  // 补全后、参数还没输入时在 `/名字 ` 后面显示灰色水印
  const watermark = skillWatermark(draft, skills)
  // 输入框里的标签（`@显示名 (编号)`）：退格整体删除，提交时序列化为 `@编号`
  const tokens = useMemo(() => tokenTable(candidates), [candidates])
  const active = Math.min(activeIdx, Math.max(0, matches.length - 1))

  /**
   * 选中候选后下一帧把焦点与光标放回替换后的位置。
   * 若这一帧之前用户已经接着输入（输入框内容已不是替换结果），就不再动光标：
   * 否则光标会被拉回旧位置，快速输入的首字被挤到末尾（TK-240：「先按这个方向推进」变成「按这个方向推进先」）。
   */
  const restoreCaret = (text: string, pos: number): void => {
    requestAnimationFrame(() => {
      const ta = taRef.current
      if (!ta) return
      ta.focus()
      // 这一帧若已被用户全选 / 改动（TK-553），就不再把选区收成光标
      if (shouldRestoreCaret({ value: ta.value, selectionStart: ta.selectionStart, selectionEnd: ta.selectionEnd }, text)) ta.setSelectionRange(pos, pos)
    })
  }
  const pick = (c: MentionCandidate): void => {
    if (!trigger || c.disabled) return
    const kind = c.kind === 'discussion' || c.kind === 'task' || c.kind === 'phase' || c.kind === 'file' ? c.kind : undefined
    if (kind) {
      const r = removeMention(draft, caret, trigger)
      patchDraft(slug, { text: r.text, caret: r.caret, target: { kind, id: c.role, title: c.title ?? '' } })
      setCaretState(r.caret)
      setActiveIdx(0)
      restoreCaret(r.text, r.caret)
      return
    }
    const r = applyMention(draft, caret, trigger, mentionToken(c))
    setDraft(r.text)
    setCaret(r.caret)
    setActiveIdx(0)
    restoreCaret(r.text, r.caret)
  }
  const [startDismissed, dismissStart] = useCardDismissed('start')
  /** 示例输入：只填入输入框（光标放到末尾并聚焦），不发送（TK-453） */
  const pickExample = (text: string): void => {
    setDraft(text)
    setCaret(text.length)
    restoreCaret(text, text.length)
  }
  const [sending, setSending] = useState(false)
  const reply: DraftReply | undefined = mainDraft.reply
  const startReply = (e: FlagshipEvent): void => {
    const snap = replyToOf(e)
    patchDraft(slug, { reply: { seq: snap.seq, actor: snap.actor, ts: snap.ts, excerpt: snap.excerpt, kind: e.kind, ...(e.kind === 'question_to_user' && e.ref ? { ref: e.ref } : {}) } })
    requestAnimationFrame(() => taRef.current?.focus())
  }
  // 跳到某条事件：先把它所在的段加载进可见窗口、展开所在的折叠组，渲染后再滚动并高亮（TK-212；引用跳转、搜索、未读共用）
  const jumpReq = useRef<{ seq: number; smooth: boolean } | null>(null)
  const [jumpTick, setJumpTick] = useState(0)
  const jumpTo = (seq: number, smooth = true): void => {
    const idx = itemIndexOfSeq(items, seq)
    if (idx < 0) return // 原消息不在当前列表（被过滤或已不在时间线里）：只显示引用块
    stickBottom.current = false
    setLimit((l) => limitToInclude(items.length, idx, l))
    const it = items[idx]
    if (it.type === 'group') setExpandedGroups((prev) => (prev.has(it.key) ? prev : new Set(prev).add(it.key)))
    jumpReq.current = { seq, smooth }
    setJumpTick((n) => n + 1)
  }
  useLayoutEffect(() => {
    const req = jumpReq.current
    if (!req) return
    jumpReq.current = null
    const el = document.getElementById(`ev-${req.seq}`)
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: req.smooth ? 'smooth' : 'auto' })
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
    highlightTimer.current = setTimeout(() => setHighlight(null), 2000)
    // 高亮放到下一帧设置（effect 里不同步 setState）
    requestAnimationFrame(() => setHighlight(req.seq))
  }, [jumpTick])
  const mainJump = useStore((s) => s.mainJump)
  useEffect(() => {
    if (mainJump === null || items.length === 0) return
    // 放到下一帧：effect 里不同步 setState
    const frame = requestAnimationFrame(() => {
      useStore.getState().clearMainJump()
      jumpTo(mainJump, false)
    })
    return () => cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpTo 每次渲染都是新的
  }, [mainJump, items])
  useEffect(() => () => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
  }, [])
  const replyCtx = useMemo<ReplyCtxValue>(() => ({ onReply: startReply, jumpTo, highlight, replies }), [highlight, replies, items]) // eslint-disable-line react-hooks/exhaustive-deps
  const currentHit = hitIdx >= 0 && hitIdx < hits.length ? hits[hitIdx] : null
  const searchCtx = useMemo<SearchCtxValue>(() => ({ query: deferredQuery, hits: hitSet, current: currentHit }), [deferredQuery, hitSet, currentHit])
  const stepSearch = (dir: 1 | -1): void => {
    const i = stepHit(hits, hitIdx, dir)
    setHitIdx(i)
    if (i >= 0) jumpTo(hits[i], false)
  }
  // 搜索词或过滤变化：回到"尚未跳转"
  const changeQuery = (q: string): void => {
    setQuery(q)
    setHitIdx(-1)
  }
  const setFilter = (f: TimelineFilter): void => {
    setFilterState(f)
    setHitIdx(-1)
    setLimit(PAGE_SIZE)
    stickBottom.current = true
  }
  // ⌘F：聚焦时间线搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.code !== 'KeyF') return
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const [sendError, setSendError] = useState<string | null>(null)
  // 未发送的内容或进行中的发送：新版本安装后的自动重启会等待。
  const dirty = draft.trim() !== '' || images.length > 0 || reply !== undefined || target !== undefined || sending
  const blockingProps = useRestartBlocker('main-entry', dirty)

  // 挂载时恢复：载入持久化的草稿（store 里没有时），把没有缩略图的图片读回（恢复自 localStorage），
  // 文件已不存在的附件移除（连同占位符）并提示一次；光标回到上次的位置。
  useEffect(() => {
    if (slug === '') return
    const draftNow = loadDraftFor(slug) ?? useStore.getState().mainDrafts[slug]
    if (!draftNow) return
    const ta = taRef.current
    if (ta) {
      ta.setSelectionRange(draftNow.caret, draftNow.caret)
      setCaretState(draftNow.caret)
    }
    const pending = draftNow.images.filter((i) => i.url === '')
    if (pending.length === 0) return
    let live = true
    void (async () => {
      const exists = new Map<number, boolean>()
      const urls = new Map<number, string>()
      await Promise.all(
        pending.map(async (i) => {
          try {
            urls.set(i.n, await window.flagship.readAttachment(i.path))
            exists.set(i.n, true)
          } catch {
            exists.set(i.n, false)
          }
        })
      )
      if (!live) return
      const cur = useStore.getState().mainDrafts[slug]
      if (!cur) return
      const withUrls = { ...cur, images: cur.images.map((i) => (urls.has(i.n) ? { ...i, url: urls.get(i.n) as string } : i)) }
      const { draft: cleaned, removed } = dropMissingImages(withUrls, exists, removePlaceholder)
      patchDraft(slug, { text: cleaned.text, images: cleaned.images })
      if (removed.length > 0) setPasteError(`有 ${removed.length} 张图片已不存在（${removed.map((n) => `#${n}`).join('、')}），已从草稿中移除`)
    })()
    return () => {
      live = false
    }
    // 只在挂载 / 换项目时恢复一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])
  // 输入框随内容增高（上限 12 行，超出滚动）；发送后草稿清空，高度随之恢复。
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    const lh = parseFloat(getComputedStyle(ta).lineHeight)
    const { height, scroll } = autoGrowHeight(ta.scrollHeight, Number.isFinite(lh) ? lh : 20)
    ta.style.height = `${height}px`
    ta.style.overflowY = scroll ? 'auto' : 'hidden'
  }, [draft])

  useLayoutEffect(() => {
    const el = listRef.current
    // 右键菜单打开期间暂停程序触发的贴底滚动（本机看板 TK-35）：新事件照常渲染，只是不自动滚；
    // 菜单关闭后由 menuFollow.close 补一次「滚到最新」。由此 scroll 事件只会来自用户操作，
    // PopMenu 的「滚动即关闭」不再误伤菜单。
    if (el && stickBottom.current && menuFollow.gate.allowsScroll()) el.scrollTop = el.scrollHeight
  }, [events, filter, menuFollow])

  useLayoutEffect(() => {
    const el = listRef.current
    if (!el || growFrom.current === null) return
    el.scrollTop += el.scrollHeight - growFrom.current
    growFrom.current = null
  }, [limit])

  // 跳到未读（TK-212）：按项目记住最后看到的事件 seq；打开项目时算一次"上次之后的新消息"，点击跳过去
  const [unread, setUnread] = useState<{ count: number; firstSeq: number } | null>(null)
  const unreadFor = useRef<string | null>(null)
  useEffect(() => {
    if (!boardLoaded || slug === '' || unreadFor.current === slug) return
    unreadFor.current = slug
    const storage = typeof localStorage === 'undefined' ? undefined : localStorage
    const u = unreadSince(shown, loadLastSeen(storage, slug))
    setUnread(u.firstSeq !== undefined ? { count: u.count, firstSeq: u.firstSeq } : null)
  }, [boardLoaded, slug, shown])
  const markSeen = useCallback((): void => {
    const last = shown[shown.length - 1]
    if (slug !== '' && last && unreadFor.current === slug) saveLastSeen(typeof localStorage === 'undefined' ? undefined : localStorage, slug, last.seq)
  }, [shown, slug])
  // 停在底部时（看到了最新的）推进"已看到"位置
  useEffect(() => {
    if (stickBottom.current) markSeen()
  }, [markSeen])

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  /** 文本变化：同步附件（手动删掉占位符 → 对应图片移除）。 */
  function changeDraft(text: string): void {
    const prev = useStore.getState().mainDrafts[slug]?.images ?? []
    const kept = syncAttachments(text, prev)
    if (kept !== prev) for (const i of prev) if (!kept.includes(i)) revokeUrl(i.url)
    patchDraft(slug, { text, images: [...kept] })
  }

  function removeImage(n: number): void {
    const img = images.find((i) => i.n === n)
    if (img) revokeUrl(img.url)
    changeDraft(removePlaceholder(useStore.getState().mainDrafts[slug]?.text ?? draft, n))
  }

  /** 把文本插到输入框光标 / 选区处，并把光标放到其后。 */
  function insertText(insert: string): void {
    const ta = taRef.current
    const start = ta?.selectionStart ?? draft.length
    const end = ta?.selectionEnd ?? draft.length
    const r = insertAtCaret(draft, start, end, insert)
    changeDraft(r.text)
    setCaret(r.caret)
    requestAnimationFrame(() => {
      taRef.current?.focus()
      taRef.current?.setSelectionRange(r.caret, r.caret)
    })
  }

  /** 粘贴 / 拖放文件：从 Finder 复制的文件（含图片文件）把绝对路径放进文本框；剪贴板里的截图作为图片附件。 */
  async function takeFiles(files: File[]): Promise<void> {
    setPasteError(null)
    const r = await ingestFiles(files, {
      pathForFile: (f) => window.flagship.pathForFile(f),
      saveAttachment: (bytes, mime) => window.flagship.saveAttachment(bytes, mime),
      createUrl: (f) => URL.createObjectURL(f),
      nextNumber: () => {
        const n = (useStore.getState().mainDrafts[slug]?.issued ?? 0) + 1
        patchDraft(slug, { issued: n })
        return n
      }
    })
    if (r.saved.length > 0) updateImages((prev) => [...prev, ...r.saved])
    if (r.parts.length > 0) insertText(r.parts.join(' '))
    if (r.errors.length > 0) setPasteError(r.errors.join('；'))
    else if (r.notImage) setPasteError('剪贴板里的内容不是图片或文件')
  }

  async function submit(): Promise<void> {
    const text = serializeMentions(draft.trim(), tokens)
    if (!draft.trim() || sending) return
    setSending(true)
    setSendError(null)
    try {
      // 只发送文本里仍有占位符的图片（手动删掉占位符的已同步移除）。
      const attachments = syncAttachments(draft, images).map(({ n, path, mime }) => ({ n, path, mime }))
      if (target) {
        // 目标对象在本项目：直接投递到讨论 / 任务 / 阶段，不经 triage（TK-230）
        if (target.kind === 'file') {
          // @文件（D-74）：已绑定的讨论追加留言（定论的重开）；未绑定 / 不存在的新建讨论并绑定，交 architect
          await window.flagship.sendToFiles([target.id], text, attachments)
          await useStore.getState().refreshBoard()
        } else {
          await window.flagship.sendToObject(target.kind, target.id, text, attachments)
          await useStore.getState().refreshBoard()
        }
        for (const i of images) revokeUrl(i.url)
        clearDraft(slug)
        stickBottom.current = true
        return
      }
      if (reply?.kind === 'question_to_user' && reply.ref) {
        // 回复提问卡片 = 在对应讨论里回复，不走 triage
        if (attachments.length > 0) throw new Error('回复提问卡片暂不支持图片')
        await window.flagship.replyDiscussion(reply.ref, text)
        await useStore.getState().refreshBoard()
      } else {
        await sendUserInput(text, attachments, reply?.seq)
      }
      for (const i of images) revokeUrl(i.url)
      clearDraft(slug) // 发送成功才清空（内存与 localStorage）；失败保留，用户可以重试
      stickBottom.current = true
    } catch (e) {
      setSendError(`发送失败：${errMsg(e)}`)
    } finally {
      setSending(false)
    }
  }

  return (
    <AgentRequestsCtx.Provider value={agentRequests}>
    <ReplyCtx.Provider value={replyCtx}>
    <div className="main-entry">
      <TimelineToolbar ref={searchRef} query={query} onQuery={changeQuery} hits={hits.length} current={hitIdx} onStep={stepSearch} filter={filter} onFilter={setFilter} actors={actors} />
      {unread ? (
        <div className="timeline-unread" data-testid="timeline-unread">
          <button
            type="button"
            className="btn small primary"
            onClick={() => {
              jumpTo(unread.firstSeq, false)
              setUnread(null)
            }}
          >
            有 {unread.count} 条新消息 · 跳到第一条未读
          </button>
          <button type="button" className="reply-bar-close" aria-label="关闭未读提示" onClick={() => setUnread(null)}>
            ×
          </button>
        </div>
      ) : null}
      <SearchCtx.Provider value={searchCtx}>
      <div
        className="timeline"
        ref={listRef}
        data-testid="timeline"
        onScroll={(e) => {
          const el = e.currentTarget
          stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
          if (stickBottom.current) markSeen()
          if (el.scrollTop < 80 && hiddenBefore > 0 && growFrom.current === null) {
            growFrom.current = el.scrollHeight
            setLimit((l) => l + PAGE_SIZE)
          }
        }}
      >
        {slug !== '' ? <SetupChatCard key={slug} slug={slug} /> : null}
        {!boardLoaded ? (
          <div className="skeleton-list" aria-label="加载中" data-testid="timeline-skeleton">
            {[0, 1, 2, 3, 4].map((i) => (
              <div className="skeleton-row" key={i} style={{ width: `${90 - i * 9}%` }} />
            ))}
          </div>
        ) : null}
        {showStartCard(boardLoaded, events, startDismissed) ? (
          <OnboardingCard testid="onboarding-start" title="开始吧" examples={START_EXAMPLES} onPickExample={pickExample} onClose={dismissStart}>
            在下面的输入框里用大白话描述你想做的事。{direct ? '消息直接送给 Architect，它' : 'triage 会把它交给 architect，architect '}有不确定的地方，会在右侧「讨论」里向你提问，你回答后团队才会开工。
          </OnboardingCard>
        ) : null}
        {boardLoaded && events.length === 0 ? <div className="empty-hint">还没有事件。在下方输入需求，{direct ? '直接送给 Architect' : '交给 triage 会话处理'}。</div> : null}
        {boardLoaded && events.length > 0 && items.length === 0 && isFilterActive(filter) ? <div className="empty-hint">没有符合过滤条件的事件。</div> : null}
        {hiddenBefore > 0 ? (
          <button type="button" className="timeline-more" data-testid="timeline-more" onClick={() => { growFrom.current = listRef.current?.scrollHeight ?? null; setLimit((l) => l + PAGE_SIZE) }}>
            还有 {hiddenBefore} 项更早的记录，往上滚动或点击加载
          </button>
        ) : null}
        {visible.map((item) =>
          item.type === 'event' ? (
            <EventRow key={item.event.seq} event={item.event} movedTo={moved.get(item.event.seq)} now={nowMs} routes={routing.routes.get(item.event.seq)} pending={routing.pending.has(item.event.seq)} undelivered={routing.undelivered.has(item.event.seq)} inputStatus={inputStatuses.get(item.event.seq)} inConversation={arranged.grouped.has(item.event.seq)} followUp={arranged.followUps.has(item.event.seq)} menuFollow={menuFollow} />
          ) : (
            <EventGroup key={`g${item.key}`} group={item} expanded={expandedGroups.has(item.key)} onToggle={() => toggleGroup(item.key)} menuFollow={menuFollow} />
          )
        )}
      </div>
      </SearchCtx.Provider>
      <AttentionBar />
      <div className="composer">
        {reply ? (
          <div className="reply-bar" data-testid="reply-bar">
            <span className="reply-bar-text">
              回复 <b><Who name={reply.actor} plain /></b> · {reply.excerpt.split('\n')[0].slice(0, 80)}
              {reply.kind === 'question_to_user' ? '（将回复到对应讨论）' : ''}
            </span>
            <button type="button" className="reply-bar-close" aria-label="取消回复" onClick={() => patchDraft(slug, { reply: undefined })}>
              ×
            </button>
          </div>
        ) : null}
        {target ? (
          <div className="reply-bar target-bar" data-testid="target-bar">
            <span className="reply-bar-text">
              → {targetLabel(target)}
              {target.title ? ` · ${target.title.slice(0, 60)}` : ''}
            </span>
            <button type="button" className="reply-bar-close" aria-label="取消目标对象" onClick={() => patchDraft(slug, { target: undefined })}>
              ×
            </button>
          </div>
        ) : null}
        {sendError ? <div className="composer-error">{sendError}</div> : null}
        {pasteError ? <div className="composer-error">{pasteError}</div> : null}
        <AttachmentStrip images={images} onRemove={removeImage} />
        {pickerOpen ? <MentionPicker items={matches} active={active} onPick={pick} onHover={setActiveIdx} /> : null}
        {skillOpen ? <SkillPicker items={skillMatches} active={skillIdx} onPick={pickSkill} onHover={setActiveIdx} /> : null}
        <div className="composer-field">
          <MultilineHint hint={multilineHint} />
          {watermark ? <SkillWatermark text={watermark} prefix={draft} /> : null}
          <textarea
            {...blockingProps}
            ref={taRef}
            value={draft}
            rows={3}
            onFocus={() => {
              // 主入口输入框一获得焦点（点击 / ⌘E / Tab / 程序化聚焦）就收起已打开的详情面板（TK-196）；用 getState 读取，不订阅 detailRef
              const st = useStore.getState()
              if (shouldCloseDrawerOnMainFocus(st.detailRef, st.detailPinned)) st.closeDetail()
            }}
            placeholder={composerPlaceholder(project?.name)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files)
              if (files.length === 0) return // 纯文本：走默认粘贴
              e.preventDefault()
              void takeFiles(files)
            }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) e.preventDefault()
            }}
            onDrop={(e) => {
              const files = Array.from(e.dataTransfer.files)
              if (files.length === 0) return
              e.preventDefault()
              void takeFiles(files)
            }}
            onChange={(e) => {
              changeDraft(e.target.value)
              setCaret(e.target.selectionStart)
              setPickerDismissed(false)
              setActiveIdx(0)
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Backspace' && !e.metaKey && !e.altKey && !e.ctrlKey) {
                const ta = e.currentTarget
                const hit = ta.selectionStart === ta.selectionEnd ? tokenBeforeCaret(draft, ta.selectionStart, tokens.keys()) : null
                if (hit) {
                  e.preventDefault()
                  const next = draft.slice(0, hit.start) + draft.slice(hit.end)
                  changeDraft(next)
                  setCaret(hit.start)
                  restoreCaret(next, hit.start)
                  return
                }
              }
              multilineHint.noteKey(composerKeyOf(e), draft)
              const action = composerKeyAction(composerKeyOf(e), pickerOpen || skillOpen, draft)
              if (skillOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  setActiveIdx((skillIdx + (e.key === 'ArrowDown' ? 1 : skillMatches.length - 1)) % skillMatches.length)
                  return
                }
                if (action === 'pick') {
                  e.preventDefault()
                  if (skillMatches[skillIdx]) pickSkill(skillMatches[skillIdx])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setPickerDismissed(true)
                  return
                }
              }
              if (pickerOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  if (matches.length > 0) setActiveIdx((active + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length)
                  return
                }
                if (action === 'pick') {
                  e.preventDefault()
                  if (matches[active]) pick(matches[active])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setPickerDismissed(true)
                  return
                }
              }
              // 单行模式 Enter 发送；Shift+Enter 换行并进入多行模式，多行模式下 Enter 换行、⌘/Ctrl+Enter 发送（TK-255）
              if (action === 'send') {
                e.preventDefault()
                void submit()
              } else if (action === 'swallow') {
                e.preventDefault()
              }
            }}
          />
        </div>
        <button type="button" className="btn primary" title={sendButtonTitle(draft, isMacPlatform())} disabled={sending || !draft.trim()} onClick={() => void submit()}>
          {project ? <ProjectIconView project={project} size={32} /> : null}
          <span className="send-label">
            发送 <span className="send-hint" data-testid="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
          </span>
        </button>
      </div>
    </div>
    </ReplyCtx.Provider>
    </AgentRequestsCtx.Provider>
  )
}
