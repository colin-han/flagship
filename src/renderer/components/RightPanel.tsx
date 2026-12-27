import { useEffect, useMemo, useState } from 'react'
import type { Discussion, Task } from '@shared/types'
import { REJECTION_LABEL } from '@shared/rejection'
import { seenKey, unreadBadgeCount } from '../commentLogic'
import { useStore } from '../store'
import { showsRejection } from '../rejectionLogic'
import { formatStall, isAttention, isTaskDone, stalledForMs, stallHint } from '../attention'
import { DONE_PAGE_SIZE, loadCollapsedFor, loadMainFoldsFor, loadPanelTabFor, loadPhaseGroupsFor, pageSlice, PANEL_TABS, PANEL_TAB_SHORTCUTS, pendingAheadText, saveCollapsedFor, savePhaseGroupsFor, splitTasks, type PanelTab, type SectionKey } from '../rightPanelLogic'
import { useNameBook } from '../useNames'
import { childrenOf, mainExpanded, pendingCount, rowStatusOf } from '../mainView'
import { GLOSSARY, glossaryHint, TASK_FLOW, type GlossaryKey } from '@shared/glossary'
import { BLOCKED_NO_REASON, executorOf, foldChips, requirementBadge, secondaryChips, shortWait, statusGlossaryHint, waitReasonOf } from '../taskRowLogic'
import { displayStatus, formatNotBefore, shortCommit, taskTimeOf } from '../taskDisplay'
import { effectiveReleaseBranch } from '@shared/release'
import { activePhase, ARCHIVE_FILTER_LABEL, ARCHIVE_KIND_FILTERS, countUnreadDiscussions, dependencyLabel, dependencyState, DISCUSSION_KIND_LABEL, discussionKindOf, isDiscussionUnread, latestAgentMarker, unmergedToMain, type ArchiveKindFilter } from '@flagship/board-core'
import { useNow } from '../useNow'
import { scheduleBadge } from '../scheduleLogic'
import { filterArchived, loadArchiveFilterFor, saveArchiveFilterFor, splitDiscussions } from '../discussionArchive'
import { GitBody, useGitRefresh } from './GitSection'
import { FileTreeTab } from './FileTreeTab'
import { gitAttention } from '../gitLogic'
import { discussionStatusLabel } from './labels'
import { KbdHint } from './KbdHint'
import { numberMap, primaryTargets } from '../shortcuts'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { currentGroupTitle, futureGroupTitle, groupTasksByPhase, hasPhases, phaseSections, progressPercent } from '../phaseLogic'
import { isRoadmapRef, ROADMAP_REF } from './labels'
import { discussionRowItems, phaseRowItems, taskRowItems } from '../boardMenu'
import { MenuZone } from './BoardMenu'
import { PanelCollapseButton } from './PanelToggle'
import { useResources } from '../resourceStore'
import { blockedLine, blockedWaitLabel, heldMutexNames } from '../mutexLogic'

interface SectionProps {
  title: string
  total: number
  attention: number
  collapsed: boolean
  onToggle(): void
  /** 组头右侧的小入口（任务区放 Roadmap） */
  action?: React.ReactNode
  children: React.ReactNode
}

function Section({ title, total, attention, collapsed, onToggle, action, children }: SectionProps): React.JSX.Element {
  return (
    <section className={`board-section${collapsed ? ' collapsed' : ''}`}>
      <div className="board-section-header">
        <button type="button" className="board-section-head" aria-expanded={!collapsed} onClick={onToggle}>
          <span className="caret">{collapsed ? '▸' : '▾'}</span>
          <span className="board-section-title">{title}</span>
          <span className="count">{total}</span>
          {attention > 0 ? <span className="badge">{attention}</span> : null}
        </button>
        {action}
      </div>
      {collapsed ? null : <div className="board-section-body">{children}</div>}
    </section>
  )
}

/** 统一的子分组组头（TK-200）：`▾ 组名 [计数]`，可选额外说明与细进度条（当前阶段的 k/n）。 */
function GroupHead({ title, count, collapsed, onToggle, extra, percent, hint }: { title: string; count: number | string; collapsed: boolean; onToggle(): void; extra?: React.ReactNode; percent?: number; /** 悬停提示（术语表） */ hint?: string }): React.JSX.Element {
  return (
    <button type="button" className="group-head" aria-expanded={!collapsed} onClick={onToggle} title={hint}>
      <span className="caret">{collapsed ? '▸' : '▾'}</span>
      <span className="group-title">{title}</span>
      <span className="group-count">{count}</span>
      {extra}
      {percent === undefined ? null : (
        <span className="group-progress" aria-hidden="true">
          <i style={{ width: `${percent}%` }} />
        </span>
      )}
    </button>
  )
}

/** 讨论组头右上角的「收藏」入口（TK-474）：Pin 的讨论久未更新时折入这里，点开列出，可打开或取消 Pin。 */
function FavoritesMenu({ items }: { items: Discussion[] }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const openDetail = useStore((s) => s.openDetail)
  const setPinned = useStore((s) => s.setDiscussionPinned)
  return (
    <div className="favorites-menu">
      <button type="button" className="favorites-btn" aria-expanded={open} data-testid="favorites-toggle" onClick={() => setOpen((v) => !v)}>
        ★ 收藏 {items.length}
      </button>
      {open ? (
        <ul className="favorites-pop" data-testid="favorites-list">
          {items.map((d) => (
            <li key={d.id} className="favorites-row">
              <button
                type="button"
                className="favorites-open"
                onClick={() => {
                  setOpen(false)
                  openDetail(d.id)
                }}
              >
                <span className="favorites-id">{d.id}</span>
                <span className="favorites-title">{d.title}</span>
                <span className="favorites-status">{discussionStatusLabel(d)}</span>
              </button>
              <button type="button" className="favorites-unpin" aria-label={`取消 Pin ${d.id}`} title="取消 Pin：恢复按定论时间归档" onClick={() => void setPinned(d.id, false)}>
                取消 Pin
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function DiscussionItem({ d, n }: { d: Discussion; n?: number }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const active = useStore((s) => s.detailRef === d.id)
  // 面板已收起、但还保留着未发送草稿：等待重启时在条目上显示橙点（见 .restart-dot）。
  const hasDraft = useStore((s) => (s.drafts[d.id] ?? '').trim() !== '')
  const setPinned = useStore((s) => s.setDiscussionPinned)
  // 已读状态（TK-306）：最新 agent 消息未读时，标题前加蓝点、标题加粗
  const unread = useStore((s) => isDiscussionUnread(d, s.discussionReads))
  const hasAgentMessage = latestAgentMarker(d) >= 0
  const kind = discussionKindOf(d)
  return (
    <MenuZone build={() => discussionRowItems(d, { hasAgentMessage, unread })}>
    <div className={`item discussion-item${active ? ' active' : ''}${unread ? ' unread' : ''}${isAttention(d) ? ' attention' : ''}${d.pinned ? ' pinned' : ''}`} onClick={() => openDetail(d.id)}>
      <div className="item-title">
        {hasDraft ? <span className="restart-dot" title="有未发送的草稿，会阻止更新重启" /> : null}
        {unread ? <span className="unread-dot" role="img" aria-label="有未读的 agent 消息" title="有未读的 agent 消息" data-testid="discussion-unread" /> : null}
        <span className="mono item-id">{d.id}</span>
        <span className="item-text" title={d.id === 'D-1' ? '系统为你开的需求讨论：先在这里把想做的事说清楚' : undefined}>{d.title}</span>
        {n === undefined ? null : <KbdHint keys={`⌘${n}`} />}
        <button
          type="button"
          className={`pin-btn${d.pinned ? ' on' : ''}`}
          aria-pressed={d.pinned === true}
          aria-label={d.pinned ? `取消 Pin ${d.id}` : `Pin ${d.id}`}
          title={d.pinned ? '取消 Pin：恢复按定论时间归档' : 'Pin：置顶，不会被归档'}
          onClick={(e) => {
            e.stopPropagation() // 不触发打开详情
            void setPinned(d.id, !d.pinned)
          }}
        >
          📌
        </button>
      </div>
      <div className="item-sub">
        <span className={`tag tag-${d.status}`}>{discussionStatusLabel(d)}</span>
        {kind === 'discussion' ? null : (
          <span className={`tag tag-kind tag-kind-${kind}`} data-testid="discussion-kind-tag">
            {DISCUSSION_KIND_LABEL[kind]}
          </span>
        )}
        {(d.pendingQuestions ?? 0) > 0 ? (
          <span className="tag tag-needs-user" data-testid="pending-questions-tag">
            待回答 {d.pendingQuestions} 题
          </span>
        ) : null}
        {d.id === 'D-1' ? (
          <span className="hint" data-testid="d1-note">
            系统为你开的需求讨论
          </span>
        ) : null}
      </div>
    </div>
    </MenuZone>
  )
}

/** 一个顶层任务和它下面的子任务；没有子任务的任务就是原来的一行。 */
function TaskNode({ t, now, numbers, showPhase }: { t: Task; now: number; numbers?: Map<string, number>; showPhase?: boolean }): React.JSX.Element {
  const allTasks = useStore((s) => s.tasks)
  const slug = useStore((s) => s.currentSlug) ?? ''
  const folds = useStore((s) => s.mainFolds[slug]) ?? loadMainFoldsFor(localStorage, slug)
  const setMainFold = useStore((s) => s.setMainFold)
  const children = childrenOf(t.id, allTasks)
  const open = mainExpanded(t, folds)
  // 打开某个子任务（从详情、搜索跳过来）时展开它所在的组
  const activeChild = useStore((s) => children.some((c) => c.id === s.detailRef) ? s.detailRef : null)
  useEffect(() => {
    if (activeChild && !open) setMainFold(slug, t.id, false)
    // 只在选中的子任务变化时展开，之后用户仍可以收起
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChild])
  const row = <TaskItem t={t} now={now} n={numbers?.get(t.id)} showPhase={showPhase} fold={children.length > 0 ? { open, count: children.length, toggle: () => setMainFold(slug, t.id, open) } : undefined} />
  if (children.length === 0) return row
  return (
    <div className="task-tree" data-testid={`task-tree-${t.id}`}>
      {row}
      {open ? (
        <div className="task-children" role="group" aria-label={`${t.id} 的子任务`}>
          {children.map((c) => (
            <TaskItem key={c.id} t={c} now={now} n={numbers?.get(c.id)} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

interface FoldControl {
  open: boolean
  count: number
  toggle(): void
}

function TaskItem({ t, now, n, showPhase, fold }: { t: Task; now: number; n?: number; /** 待发布 / 已完成里显示所属阶段小标签（TK-194） */ showPhase?: boolean; /** 有子任务的主任务：展开 / 收起 */ fold?: FoldControl }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const active = useStore((s) => s.detailRef === t.id)
  const stalledMs = stalledForMs(t, now)
  const badge = scheduleBadge(t, now)
  const shown = displayStatus(t) // 历史 claimed 且负责人在忙：显示为"执行中"
  const hasRelease = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)) !== undefined)
  const allTasks = useStore((s) => s.tasks)
  const pendingRelease = t.status === 'merged' && hasRelease && !unmergedToMain(t, allTasks)
  const allDiscussions = useStore((s) => s.discussions)
  const dep = t.dependsOn?.length ? dependencyState(t, allTasks) : undefined
  const unread = useStore((s) => unreadBadgeCount(t, s.commentSeen, seenKey(s.currentSlug, t.id)))
  const phases = useStore((s) => s.phases)
  const slug = useStore((s) => s.currentSlug)
  const mutexes = useResources((s) => s.snapshot?.mutexes)
  const conditions = useResources((s) => s.snapshot?.conditions)
  const waits = useStore((s) => (s.currentSlug === null ? undefined : s.dispatchWaits[s.currentSlug]))
  const waitReason = waitReasonOf(t, waits, allTasks, now, phases)
  const status = rowStatusOf(t, shown, now, hasRelease, allTasks)
  const executor = executorOf(t, useNameBook())
  const runMode = useStore((s) => s.settings?.settings.runMode)
  const appMerge = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)?.appMerge === true)
  const waitCtx = { tasks: allTasks, discussions: allDiscussions }
  const blockedShort = t.status === 'blocked' ? blockedWaitLabel(t, 60, waitCtx, slug, mutexes, conditions) : ''
  const blockedFull = t.status === 'blocked' ? blockedWaitLabel(t, 200, waitCtx, slug, mutexes, conditions) : ''
  const depText = !dep || t.status === 'blocked' ? undefined : t.status === 'todo' ? (dep.cancelled.length > 0 ? `阻塞：${dep.cancelled.join('、')} 已取消` : dep.satisfied ? '依赖已满足' : `等待 ${dep.unmet.join('、')}`) : ''
  // 待发布 / 已完成的时间固定显示（TK-379），不进 chip 折叠
  const time = taskTimeOf(t, new Date(now))
  const chips = foldChips(
    secondaryChips({
      unread,
      wait: waitReason ? { text: shortWait(waitReason), title: waitReason } : undefined,
      holding: heldMutexNames(mutexes, slug, t.id),
      req: isTaskDone(t) ? undefined : requirementBadge(t, runMode),
      dep: depText === undefined || waitReason ? undefined : { text: depText, title: dependencyLabel(t, allTasks) ?? '', waiting: dep ? !dep.satisfied : false },
      schedule: badge ?? null,
      notBefore: t.status === 'todo' && t.pausedReason && t.notBefore ? { text: `${formatNotBefore(t.notBefore)} 后`, title: `已暂停：${t.pausedReason}（${formatNotBefore(t.notBefore)} 之前不派）` } : undefined,
      rejection: showsRejection(t) && t.lastRejection ? REJECTION_LABEL[t.lastRejection.reason] : undefined,
      merge: pendingRelease ? { text: t.mergeUnknown ? '无法判定' : shortCommit(t.mergeCommit), title: t.mergeUnknown ? '无法判定合并提交，可在详情中手动标为已完成' : (t.mergeCommit ?? '') } : undefined,
      phase: showPhase ? t.phase : undefined
    })
  )
  return (
    <MenuZone build={() => taskRowItems(t)}>
    <div className={`item task-item${active ? ' active' : ''}${status.tone === 'alert' ? ' attention' : ''}${isTaskDone(t) ? ' done' : ''}${t.status === 'blocked' ? ' blocked' : ''}`}
      data-testid={`task-row-${t.id}`}
      tabIndex={0}
      onClick={() => openDetail(t.id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') openDetail(t.id)
        else if (fold && e.key === (fold.open ? 'ArrowLeft' : 'ArrowRight')) fold.toggle()
        else return
        e.preventDefault()
      }}
    >
      <div className="item-title">
        {fold ? (
          <button
            type="button"
            className="task-fold-btn"
            aria-expanded={fold.open}
            aria-label={`${fold.open ? '收起' : '展开'} ${t.id} 的 ${fold.count} 个子任务`}
            data-testid={`task-fold-${t.id}`}
            onClick={(e) => {
              e.stopPropagation()
              fold.toggle()
            }}
          >
            {fold.open ? '▾' : '▸'}
          </button>
        ) : null}
        <span className={`prio-mark prio-${t.priority}`} title={`优先级 ${t.priority}\n${GLOSSARY.priority.brief}`}>
          {t.priority === 'P2' ? '' : t.priority}
        </span>
        <span className="mono item-id">{t.id}</span>
        <span className="task-title" title={`${t.id} ${t.title}`}>
          {t.title}
        </span>
        {n === undefined ? null : <KbdHint keys={`⌘${n}`} />}
      </div>
      <div className="task-meta">
        {t.main?.tentative ? (
          <span className="tag tag-waiting tag-neutral" data-testid="task-tentative" title="尝试性的主任务：合回主工作分支前要你确认">
            尝试
          </span>
        ) : null}
        <span className={`tag status-${status.tone}`} title={[statusGlossaryHint(status.kind), status.kind === 'paused' && t.pausedReason ? `原因：${t.pausedReason}` : '', status.kind === 'rejected' && status.tone === 'alert' ? '连续被打回多次，或打回后很久没人处理' : ''].filter(Boolean).join('\n')} data-testid="task-status">
          {status.kind === 'blocked' ? '⏸ ' : ''}
          {status.label}
        </span>
        {time ? (
          <span className="task-time mono" title={time.title} data-testid="task-time">
            {time.text}
          </span>
        ) : null}
        {executor ? (
          <span className="task-executor mono" title={executor.title} data-testid="task-executor">
            {executor.text}
            {executor.ref ? <span className="worker-ref" title={glossaryHint('workerNo')}> {executor.ref}</span> : null}
          </span>
        ) : null}
        {chips.shown.map((c) => (
          <span key={c.key} className={`chip${c.tone ? ` chip-${c.tone}` : ''}`} title={c.title} data-testid={c.key === 'wait' ? 'wait-reason' : c.key === 'mutex' ? 'mutex-holding' : c.key === 'unread' ? 'comment-unread' : c.key === 'schedule' ? 'schedule-badge' : c.key === 'dep' ? 'dep-badge' : c.key === 'phase' ? 'task-phase-tag' : undefined}>
            {c.text}
          </span>
        ))}
        {chips.hidden > 0 ? (
          <span className="chip chip-more" title={chips.hiddenTitle} data-testid="chips-more">
            +{chips.hidden}
          </span>
        ) : null}
      </div>
      {t.status === 'blocked' ? (
        <div className="task-note" title={blockedFull ? `挂起：${blockedLine(blockedFull, '等待 ')}` : BLOCKED_NO_REASON} data-testid="blocked-reason">
          {blockedShort ? blockedLine(blockedShort, '等待：') : BLOCKED_NO_REASON}
        </div>
      ) : null}
      {stalledMs === undefined ? null : (
        <div className="task-note" title={stallHint(t, stalledMs, appMerge)} data-testid="stall-hint">
          停滞 {formatStall(stalledMs)}：{stallHint(t, stalledMs, appMerge)}
        </div>
      )}
    </div>
    </MenuZone>
  )
}

interface GroupCtx {
  now: number
  numbers: Map<string, number>
  collapsed: Record<SectionKey, boolean>
  toggle(key: SectionKey): void
  releaseBranch: string | undefined
  /** 主工作分支领先发布分支的提交数（待发布组头提示，TK-448） */
  aheadOfRelease: number | undefined
  /** 项目有阶段时，待发布 / 已完成里的任务带阶段小标签（TK-194） */
  showPhase: boolean
}

/** 待发布、已完成两个收尾分组（TK-194：在所有阶段之后，全部阶段合并）；没有阶段时也在任务列表最后。已完成默认只显示最近 20 条（TK-200）。 */
function TaskTail({ pending, done, now, collapsed, toggle, releaseBranch, aheadOfRelease, showPhase }: GroupCtx & { pending: Task[]; done: Task[] }): React.JSX.Element {
  const [doneLimit, setDoneLimit] = useState(DONE_PAGE_SIZE)
  const openSearch = useStore((s) => s.openSearch)
  const allTasks = useStore((s) => s.tasks)
  const doneView = pageSlice(done, doneLimit)
  const pendingText = releaseBranch !== undefined ? pendingAheadText(releaseBranch, aheadOfRelease) : undefined
  return (
    <>
      {releaseBranch !== undefined && pending.length > 0 ? (
        <div className={`done-group pending-group${collapsed.pending ? ' collapsed' : ''}`} data-testid="pending-group">
          <GroupHead
            title="待发布"
            hint={glossaryHint('pendingRelease')}
            count={pendingCount(allTasks, true)}
            collapsed={collapsed.pending}
            onToggle={() => toggle('pending')}
            extra={pendingText ? <span className="pending-ahead">{pendingText}</span> : null}
          />
          {collapsed.pending ? null : pending.map((t) => <TaskNode key={t.id} t={t} now={now} showPhase={showPhase} />)}
        </div>
      ) : null}
      {done.length > 0 ? (
        <div className={`done-group${collapsed.doneTasks ? ' collapsed' : ''}`} data-testid="done-group">
          <div className="group-head-row">
            <GroupHead title="已完成" count={done.length} collapsed={collapsed.doneTasks} onToggle={() => toggle('doneTasks')} />
            <button type="button" className="group-search" title="搜索任务（⌘P）" aria-label="搜索任务" data-testid="done-search" onClick={() => openSearch('task')}>
              🔍
            </button>
          </div>
          {collapsed.doneTasks ? null : (
            <>
              {doneView.shown.map((t) => (
                <TaskNode key={t.id} t={t} now={now} showPhase={showPhase} />
              ))}
              {doneView.rest > 0 ? (
                <button type="button" className="group-more" onClick={() => setDoneLimit(doneLimit + DONE_PAGE_SIZE)} data-testid="done-more">
                  显示更多（还有 {doneView.rest} 条）
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </>
  )
}

/**
 * 阶段分组（TK-183 / TK-194 / TK-200）：随时 / 当前阶段 / 未来阶段，组内只有未收尾任务（按状态档排序，挂起最后）。
 * 随时与未来阶段的折叠状态记在 localStorage；当前阶段默认展开且**不读写 localStorage**（groupKey 含阶段开始时间，
 * 阶段刚切换为 active 时是新的键，必然展开；用户手动折叠后本次运行内保持折叠）。
 */
function PhaseGroup({ hint, title, tasks, groupKey, defaultCollapsed, persist, testId, count, percent, owned, activeEmptyWarn, phaseId, ...ctx }: GroupCtx & { phaseId?: string; hint?: string; title: string; tasks: Task[]; groupKey: string; defaultCollapsed: boolean; persist: boolean; testId: string; count: number | string; percent?: number; /** 明确属于该阶段的任务总数（含已收尾）：0 时提示「此阶段还没有任务」 */ owned?: number; /** active 阶段没有任务时标题旁给橙色提示 */ activeEmptyWarn?: boolean }): React.JSX.Element {
  // 按项目存；RightPanel 以项目为 key 重挂载，切换项目时这里重新读取
  const slug = useStore((st) => st.currentSlug) ?? ''
  const [saved, setSaved] = useState<Record<string, boolean>>(() => (persist ? loadPhaseGroupsFor(localStorage, slug) : {}))
  const isCollapsed = typeof saved[groupKey] === 'boolean' ? saved[groupKey] : defaultCollapsed
  const flip = (): void => {
    const next = { ...saved, [groupKey]: !isCollapsed }
    setSaved(next)
    if (!persist) return
    savePhaseGroupsFor(localStorage, slug, next)
  }
  const head = <GroupHead title={activeEmptyWarn && owned === 0 ? `${title} ⚠` : title} count={count} collapsed={isCollapsed} onToggle={flip} percent={percent} hint={hint} />
  return (
    <div className={`done-group phase-group${isCollapsed ? ' collapsed' : ''}`} data-testid={testId}>
      {phaseId === undefined ? (
        head
      ) : (
        <MenuZone build={() => phaseRowItems(phaseId, ROADMAP_REF)}>{head}</MenuZone>
      )}
      {isCollapsed ? null : tasks.length === 0 ? owned === 0 ? <div className={`empty-hint${activeEmptyWarn ? ' phase-empty-warn' : ''}`} data-testid="phase-group-empty">此阶段还没有任务</div> : <div className="empty-hint">暂无未收尾的任务</div> : tasks.map((t) => <TaskNode key={t.id} t={t} now={ctx.now} numbers={ctx.numbers} />)}
    </div>
  )
}

/** Roadmap 入口（TK-183 / TK-200）：放在“任务”组头右侧，显示当前阶段与进度，点击在详情抽屉打开 Roadmap 面板。 */
function RoadmapEntry(): React.JSX.Element {
  const phases = useStore((s) => s.phases)
  const tasks = useStore((s) => s.tasks)
  const open = useStore((s) => isRoadmapRef(s.detailRef))
  const openDetail = useStore((s) => s.openDetail)
  const closeDetail = useStore((s) => s.closeDetail)
  const cur = activePhase(phases)
  const pr = cur ? groupTasksByPhase(tasks, phases).current?.progress : undefined
  const full = cur && pr ? `Roadmap：${cur.id} ${cur.title} · ${pr.finished}/${pr.total}` : phases.length > 0 ? 'Roadmap：无进行中的阶段' : 'Roadmap：暂无阶段'
  return (
    <button type="button" className={`roadmap-link${open ? ' active' : ''}`} title={full} aria-label={full} onClick={() => (open ? closeDetail() : openDetail(ROADMAP_REF))} data-testid="roadmap-entry">
      <span>🗺 {cur && pr ? `${cur.id} ${pr.finished}/${pr.total}` : 'Roadmap'}</span>
      <KbdHint keys={shortcutKeys('roadmap')} />
    </button>
  )
}

/** 任务组头「？」图例（TK-454）：状态流转一行图 + 标签说明，文案来自术语表。 */
function TaskLegend(): React.JSX.Element {
  const keys: GlossaryKey[] = ['level', 'priority', 'blocked', 'paused', 'taskRejected', 'taskStalled']
  return (
    <div className="task-legend" data-testid="task-legend">
      <div className="task-legend-flow" data-testid="task-legend-flow">
        {TASK_FLOW.map((s, i) => (
          <span key={s}>
            {i > 0 ? <span className="task-legend-arrow"> → </span> : null}
            <span className="tag">{s}</span>
          </span>
        ))}
      </div>
      <div className="hint">未设置发布分支的项目没有「待发布」，合并后直接算已完成。</div>
      <dl className="task-legend-list">
        {keys.map((k) => (
          <div key={k}>
            <dt>{GLOSSARY[k].term}</dt>
            <dd>
              {GLOSSARY[k].brief}
              {GLOSSARY[k].anchor ? (
                <>
                  {' '}
                  <button type="button" className="link-btn" onClick={() => useStore.getState().openHelp(GLOSSARY[k].anchor)} data-testid={`legend-more-${k}`}>
                    了解更多
                  </button>
                </>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** 右侧面板：以项目为 key 重挂载，切换项目时折叠状态立即换成该项目自己的（TK-436）。 */
export function RightPanel(): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug) ?? ''
  return <RightPanelBody key={slug} slug={slug} />
}

function RightPanelBody({ slug }: { slug: string }): React.JSX.Element {
  const discussions = useStore((s) => s.discussions)
  const discussionReads = useStore((s) => s.discussionReads)
  const events = useStore((s) => s.events)
  const tasks = useStore((s) => s.tasks)
  const phases = useStore((s) => s.phases)
  const [collapsed, setCollapsed] = useState(() => loadCollapsedFor(localStorage, slug))
  const [legendOpen, setLegendOpen] = useState(false)
  const [archiveFilter, setArchiveFilter] = useState<ArchiveKindFilter | undefined>(() => loadArchiveFilterFor(localStorage, slug))
  // 当前页签按项目记忆（TK-31）：没有记录时默认「看板」
  // 当前页签在 store 里（TK-512：全局快捷键要切换它），按项目记忆；没取过的项目读 localStorage
  const tab = useStore((s) => s.rightTabs[slug] ?? loadPanelTabFor(localStorage, slug))
  const setRightTab = useStore((s) => s.setRightTab)
  const now = useNow()
  const gitSnapshot = useStore((s) => s.git.snapshot)
  const releaseBranch = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)))

  const toggle = (key: SectionKey): void => {
    setCollapsed((c) => {
      const next = { ...c, [key]: !c[key] }
      saveCollapsedFor(localStorage, slug, next)
      return next
    })
  }

  const switchTab = (t: PanelTab): void => setRightTab(slug, t)

  const pickArchiveFilter = (f: ArchiveKindFilter): void => {
    setArchiveFilter(f)
    saveArchiveFilterFor(localStorage, slug, f)
  }

  const discussionGroups = useMemo(() => splitDiscussions(discussions, events, now), [discussions, events, now])
  const archivedShown = useMemo(() => filterArchived(discussionGroups.archived, archiveFilter), [discussionGroups.archived, archiveFilter])
  const taskGroups = splitTasks(tasks, now, releaseBranch !== undefined)
  const phaseView = useMemo(() => phaseSections(tasks, phases, now, releaseBranch !== undefined), [tasks, phases, now, releaseBranch])
  // ⌘数字的编号（与 useGlobalShortcuts 同一函数）：未归档讨论在前、进行中 / 待认领任务在后。
  const folds = useStore((s) => s.mainFolds[slug]) ?? loadMainFoldsFor(localStorage, slug)
  const numbers = useMemo(() => numberMap(primaryTargets(discussions, events, tasks, now, releaseBranch !== undefined, phases, (t) => mainExpanded(t, folds))), [discussions, events, tasks, now, releaseBranch, phases, folds])
  const unreadDiscussions = countUnreadDiscussions(discussionGroups.active, discussionReads)
  const attentionTasks = tasks.filter((t) => !isTaskDone(t) && isAttention(t, now)).length
  // 页签角标（TK-31）：看板 = 未读讨论 + 需关注任务；Git 与段头同源；快照没拉过不显示、也不为此刷新
  const tabBadge: Record<PanelTab, number> = {
    board: unreadDiscussions + attentionTasks,
    git: gitSnapshot ? gitAttention(gitSnapshot.sessions) : 0,
    files: 0
  }
  // Git 快照的刷新条件跟着页签走（TK-31）：Git 页可见（轮询条件不变）或「待发布」组展开且有任务（组头要显示领先提交数）
  useGitRefresh(tab === 'git' || (taskGroups.pending.length > 0 && !collapsed.pending))
  const aheadOfRelease = gitSnapshot?.vsRelease?.diff?.ahead
  const groupCtx: GroupCtx = { now, numbers, collapsed, toggle, releaseBranch, aheadOfRelease, showPhase: hasPhases(phases) }

  return (
    <div className="right-panel">
      <div className="right-panel-head">
        <div className="right-panel-tabs" role="tablist" aria-label="右栏页签">
          {PANEL_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`right-panel-tab${tab === t.key ? ' on' : ''}`}
              data-testid={`panel-tab-${t.key}`}
              title={`${t.label}（${shortcutKeys(PANEL_TAB_SHORTCUTS[t.key].id)}）`}
              onClick={() => switchTab(t.key)}
            >
              {t.label}
              {tabBadge[t.key] > 0 ? <span className="badge">{tabBadge[t.key]}</span> : null}
              <KbdHint keys={shortcutKeys(PANEL_TAB_SHORTCUTS[t.key].id)} className="kbd-hint-tab" />
            </button>
          ))}
        </div>
        <PanelCollapseButton side="right" />
      </div>
      {/* 未激活的页保持挂载（折叠状态 / 滚动位置不丢），只是不可见且不参与键盘聚焦 / 无障碍树 */}
      <div className="right-panel-page" hidden={tab !== 'board'} data-testid="right-page-board">
        <Section
          title="讨论"
          total={discussionGroups.active.length}
          attention={unreadDiscussions}
          collapsed={collapsed.discussions}
          onToggle={() => toggle('discussions')}
          action={discussionGroups.favorites.length > 0 ? <FavoritesMenu items={discussionGroups.favorites} /> : undefined}
        >
          {discussions.length === 0 ? <div className="empty-hint" data-testid="empty-discussions">还没有讨论：在主入口描述你想做的事，architect 有疑问时会在这里向你提问，你回答后才会拆成任务。</div> : null}
          {discussionGroups.active.map((d) => (
            <DiscussionItem key={d.id} d={d} n={numbers.get(d.id)} />
          ))}
          {discussionGroups.archived.length > 0 ? (
            <div className={`done-group archived-group${collapsed.archivedDiscussions ? ' collapsed' : ''}`} data-testid="archived-discussions">
              <GroupHead title="已归档" count={archivedShown.length === discussionGroups.archived.length ? archivedShown.length : `${archivedShown.length}/${discussionGroups.archived.length}`} collapsed={collapsed.archivedDiscussions} onToggle={() => toggle('archivedDiscussions')} />
              {collapsed.archivedDiscussions ? null : (
                <>
                  <div className="archive-filter" role="group" aria-label="按类别筛选已归档讨论" data-testid="archive-filter">
                    {ARCHIVE_KIND_FILTERS.map((f) => (
                      <button key={f} type="button" className={`archive-filter-chip${archiveFilter === f ? ' on' : ''}`} aria-pressed={archiveFilter === f} title={archiveFilter === undefined ? '默认显示「文档 + 讨论」，确认类收起' : undefined} data-testid={`archive-filter-${f}`} onClick={() => pickArchiveFilter(f)}>
                        {ARCHIVE_FILTER_LABEL[f]}
                      </button>
                    ))}
                  </div>
                  {archivedShown.map((d) => (
                    <DiscussionItem key={d.id} d={d} />
                  ))}
                </>
              )}
            </div>
          ) : null}
        </Section>
        <Section
          title="任务"
          total={taskGroups.open.length + taskGroups.pending.length}
          attention={attentionTasks}
          collapsed={collapsed.tasks}
          onToggle={() => toggle('tasks')}
          action={
            <>
              <button type="button" className={`legend-btn${legendOpen ? ' active' : ''}`} aria-label="任务状态图例" aria-expanded={legendOpen} title="任务状态图例" data-testid="task-legend-btn" onClick={() => setLegendOpen((v) => !v)}>
                ？
              </button>
              <RoadmapEntry />
            </>
          }
        >
          {legendOpen ? <TaskLegend /> : null}
          {tasks.length === 0 ? <div className="empty-hint" data-testid="empty-tasks">还没有任务：讨论定论后，architect 会把需求拆成任务，由 worker 认领执行，进度显示在这里。</div> : null}
          {hasPhases(phases) ? (
            <>
              {phaseView.sections.map((sec) =>
                sec.kind === 'anytime' ? (
                  <PhaseGroup key="anytime" hint={glossaryHint('anytime')} title="随时" tasks={sec.open} {...groupCtx} groupKey="anytime" defaultCollapsed={false} persist testId="phase-group-anytime" count={sec.open.length} />
                ) : sec.kind === 'current' && sec.phase && sec.progress ? (
                  <PhaseGroup key={sec.phase.id} hint={glossaryHint('phase')} phaseId={sec.phase.id} title={currentGroupTitle(sec.phase)} count={`${sec.progress.finished}/${sec.progress.total}`} percent={progressPercent(sec.progress)} tasks={sec.open} {...groupCtx} groupKey={`current:${sec.phase.id}:${sec.phase.startedAt ?? ''}`} defaultCollapsed={false} persist={false} testId="phase-group-current" owned={sec.progress.total} activeEmptyWarn />
                ) : sec.phase ? (
                  <PhaseGroup key={sec.phase.id} hint={glossaryHint('phase')} phaseId={sec.phase.id} title={futureGroupTitle(sec.phase)} count={sec.total} tasks={sec.open} {...groupCtx} groupKey={`phase:${sec.phase.id}`} defaultCollapsed persist testId="phase-group-future" owned={sec.total} />
                ) : null
              )}
              <TaskTail pending={phaseView.pending} done={phaseView.done} {...groupCtx} />
            </>
          ) : (
            <>
              {taskGroups.open.map((t) => (
                <TaskNode key={t.id} t={t} now={now} numbers={numbers} />
              ))}
              <TaskTail pending={taskGroups.pending} done={taskGroups.done} {...groupCtx} />
            </>
          )}
        </Section>
      </div>
      <div className="right-panel-page" hidden={tab !== 'git'} data-testid="right-page-git">
        {/* Git 页不再套可折叠段头：条目数与需关注标记保留在页内顶部，内容整页展开 */}
        <div className="git-page-head">
          <span className="git-page-label">Git</span>
          <span className="count">{gitSnapshot?.sessions.length ?? 0}</span>
          {gitSnapshot && gitAttention(gitSnapshot.sessions) > 0 ? <span className="badge">{gitAttention(gitSnapshot.sessions)}</span> : null}
        </div>
        <GitBody />
      </div>
      <div className="right-panel-page" hidden={tab !== 'files'} data-testid="right-page-files">
        <FileTreeTab visible={tab === 'files'} />
      </div>
    </div>
  )
}
