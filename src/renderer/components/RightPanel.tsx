import { useMemo, useState } from 'react'
import type { Discussion, Task } from '@shared/types'
import { REJECTION_LABEL } from '@shared/rejection'
import { seenKey, unreadBadgeCount } from '../commentLogic'
import { useStore } from '../store'
import { showsRejection } from '../rejectionLogic'
import { formatStall, isAttention, isRejectionAlert, isTaskDone, stalledForMs, stallHint } from '../attention'
import { DEFAULT_COLLAPSED, parseCollapsed, splitTasks, type SectionKey } from '../rightPanelLogic'
import { displayStatus, formatMergedAt, formatNotBefore, shortCommit, stageLabel } from '../taskDisplay'
import { effectiveReleaseBranch } from '@shared/release'
import { dependencyLabel, dependencyState } from '@shared/dependencies'
import { useNow } from '../useNow'
import { scheduleBadge } from '../scheduleLogic'
import { splitDiscussions } from '../discussionArchive'
import { GitBody, useGitRefresh } from './GitSection'
import { gitAttention } from '../gitLogic'
import { DISCUSSION_STATUS_LABEL } from './labels'
import { waitingLabel } from '@shared/blocked'
import { KbdHint } from './KbdHint'
import { numberMap, primaryTargets } from '../shortcuts'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { activePhase } from '@shared/phases'
import { currentGroupTitle, futureGroupTitle, groupTasksByPhase, hasPhases } from '../phaseLogic'
import { ROADMAP_REF } from './labels'

const STORAGE_KEY = 'flagship.rightPanel.collapsed'

function loadCollapsed(): Record<SectionKey, boolean> {
  try {
    return parseCollapsed(localStorage.getItem(STORAGE_KEY))
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

function saveCollapsed(state: Record<SectionKey, boolean>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 存储不可用时折叠状态仅在本次运行内有效。
  }
}

interface SectionProps {
  title: string
  total: number
  attention: number
  collapsed: boolean
  onToggle(): void
  children: React.ReactNode
}

function Section({ title, total, attention, collapsed, onToggle, children }: SectionProps): React.JSX.Element {
  return (
    <section className={`board-section${collapsed ? ' collapsed' : ''}`}>
      <button type="button" className="board-section-head" aria-expanded={!collapsed} onClick={onToggle}>
        <span className="caret">{collapsed ? '▸' : '▾'}</span>
        <span className="board-section-title">{title}</span>
        <span className="count">{total}</span>
        {attention > 0 ? <span className="badge">{attention}</span> : null}
      </button>
      {collapsed ? null : <div className="board-section-body">{children}</div>}
    </section>
  )
}

function DiscussionItem({ d, n }: { d: Discussion; n?: number }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const active = useStore((s) => s.detailRef === d.id)
  // 面板已收起、但还保留着未发送草稿：等待重启时在条目上显示橙点（见 .restart-dot）。
  const hasDraft = useStore((s) => (s.drafts[d.id] ?? '').trim() !== '')
  const setPinned = useStore((s) => s.setDiscussionPinned)
  return (
    <div className={`item discussion-item${active ? ' active' : ''}${isAttention(d) ? ' attention' : ''}${d.pinned ? ' pinned' : ''}`} onClick={() => openDetail(d.id)}>
      <div className="item-title">
        {hasDraft ? <span className="restart-dot" title="有未发送的草稿，会阻止更新重启" /> : null}
        <span className="mono item-id">{d.id}</span>
        <span className="item-text">{d.title}</span>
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
        <span className={`tag tag-${d.status}`}>{DISCUSSION_STATUS_LABEL[d.status]}</span>
      </div>
    </div>
  )
}

function TaskItem({ t, now, n }: { t: Task; now: number; n?: number }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const active = useStore((s) => s.detailRef === t.id)
  const stalledMs = stalledForMs(t, now)
  const badge = scheduleBadge(t, now)
  const sessions = useStore((s) => s.sessions)
  const shown = displayStatus(t, sessions) // 历史 claimed 且负责人在忙：显示为"执行中"
  const hasRelease = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)) !== undefined)
  const pendingRelease = t.status === 'merged' && hasRelease
  const allTasks = useStore((s) => s.tasks)
  const dep = t.dependsOn?.length ? dependencyState(t, allTasks) : undefined
  const unread = useStore((s) => unreadBadgeCount(t, s.commentSeen, seenKey(s.currentSlug, t.id)))
  return (
    <div
      className={`item${active ? ' active' : ''}${isAttention(t, now) ? ' attention' : ''}${isTaskDone(t) ? ' done' : ''}`}
      onClick={() => openDetail(t.id)}
      title={stalledMs === undefined ? undefined : stallHint(t, stalledMs)}
    >
      <div className="item-title">
        <span className="mono item-id">{t.id}</span>
        <span className="item-text">{t.title}</span>
        {n === undefined ? null : <KbdHint keys={`⌘${n}`} />}
      </div>
      <div className="item-sub">
        {t.status === 'todo' && t.pausedReason ? (
          <span className="tag tag-neutral" title={`已暂停：${t.pausedReason}${t.notBefore ? `（${formatNotBefore(t.notBefore)} 之前不派）` : ''}`}>
            已暂停{t.notBefore ? ` · ${formatNotBefore(t.notBefore)} 后` : ''}
          </span>
        ) : (
          <span className={`tag tag-${shown}${isRejectionAlert(t, now) ? ' tag-alert' : ''}`} title={isRejectionAlert(t, now) ? '连续被打回多次，或打回后很久没人处理' : undefined}>
            {stageLabel(shown, hasRelease)}
          </span>
        )}
        {pendingRelease ? (
          <span className="mono pending-meta" title={t.mergeUnknown ? '无法判定合并提交，可在详情中手动标为已完成' : t.mergeCommit}>
            {t.mergeUnknown ? '无法判定' : shortCommit(t.mergeCommit)} {formatMergedAt(t.mergedAt ?? t.updatedAt)}
          </span>
        ) : null}
        {badge ? (
          <span className={`tag tag-neutral${badge.waiting ? ' tag-waiting' : ''}`} title={badge.title} data-testid="schedule-badge">
            {badge.text}
          </span>
        ) : null}
        {showsRejection(t) && t.lastRejection ? <span className="tag tag-neutral">{REJECTION_LABEL[t.lastRejection.reason]}</span> : null}
        <span className={`tag prio-${t.priority}`}>{t.priority}</span>
        {unread > 0 ? (
          <span className="tag tag-alert" title="有未读的留言回复" data-testid="comment-unread">
            💬 {unread}
          </span>
        ) : null}
        {t.assignee ? <span className="mono">{t.assignee}</span> : null}
        {t.worker ? <span className="tag tag-worker" title="指定执行者，只有它能认领">→ {t.worker}</span> : null}
        {t.status === 'blocked' ? (
          <span className="tag tag-neutral tag-waiting" title={`挂起：等待 ${waitingLabel(t, 200)}`} data-testid="blocked-badge">
            {waitingLabel(t)}
          </span>
        ) : dep && t.status === 'todo' ? (
          <span className={`tag tag-neutral${dep.satisfied ? '' : ' tag-waiting'}`} title={dependencyLabel(t, allTasks)} data-testid="dep-badge">
            ⛓ {dep.cancelled.length > 0 ? `阻塞：${dep.cancelled.join('、')} 已取消` : dep.satisfied ? '依赖已满足' : `等待 ${dep.unmet.join('、')}`}
          </span>
        ) : dep ? (
          <span className="tag tag-neutral" title={dependencyLabel(t, allTasks)}>⛓</span>
        ) : null}
        {stalledMs === undefined ? null : <span className="tag tag-stalled">停滞 {formatStall(stalledMs)}</span>}
      </div>
      {stalledMs === undefined ? null : <div className="stall-hint">{stallHint(t, stalledMs)}</div>}
    </div>
  )
}

interface GroupCtx {
  now: number
  numbers: Map<string, number>
  collapsed: Record<SectionKey, boolean>
  toggle(key: SectionKey): void
  releaseBranch: string | undefined
  behindRelease: number | undefined
}

/** 一组任务的子分组（进行中 / 挂起 / 待发布 / 已完成）；没有阶段时就是整个任务区，有阶段时每个阶段组各渲染一份。 */
function TaskGroupBody({ tasks, now, numbers, collapsed, toggle, releaseBranch, behindRelease }: GroupCtx & { tasks: Task[] }): React.JSX.Element {
  const groups = splitTasks(tasks, now, releaseBranch !== undefined)
  return (
    <>
        {groups.open.map((t) => (
          <TaskItem key={t.id} t={t} now={now} n={numbers.get(t.id)} />
        ))}
        {groups.blocked.length > 0 ? (
          <div className={`done-group blocked-group${collapsed.blockedTasks ? ' collapsed' : ''}`} data-testid="blocked-group">
            <button type="button" className="done-group-head" aria-expanded={!collapsed.blockedTasks} onClick={() => toggle('blockedTasks')}>
              <span className="caret">{collapsed.blockedTasks ? '▸' : '▾'}</span>
              <span>挂起（{groups.blocked.length}）</span>
            </button>
            {collapsed.blockedTasks ? null : groups.blocked.map((t) => <TaskItem key={t.id} t={t} now={now} />)}
          </div>
        ) : null}
        {releaseBranch !== undefined && groups.pending.length > 0 ? (
          <div className={`done-group pending-group${collapsed.pending ? ' collapsed' : ''}`} data-testid="pending-group">
            <button type="button" className="done-group-head" aria-expanded={!collapsed.pending} onClick={() => toggle('pending')}>
              <span className="caret">{collapsed.pending ? '▸' : '▾'}</span>
              <span>
                待发布（{groups.pending.length}）
                {behindRelease !== undefined && behindRelease > 0 ? <span className="pending-behind"> · 距 {releaseBranch} 落后 {behindRelease} 个提交</span> : null}
              </span>
            </button>
            {collapsed.pending ? null : groups.pending.map((t) => <TaskItem key={t.id} t={t} now={now} />)}
          </div>
        ) : null}
        {groups.done.length > 0 ? (
          <div className={`done-group${collapsed.doneTasks ? ' collapsed' : ''}`}>
            <button type="button" className="done-group-head" aria-expanded={!collapsed.doneTasks} onClick={() => toggle('doneTasks')}>
              <span className="caret">{collapsed.doneTasks ? '▸' : '▾'}</span>
              <span>已完成（{groups.done.length}）</span>
            </button>
            {collapsed.doneTasks ? null : groups.done.map((t) => <TaskItem key={t.id} t={t} now={now} />)}
          </div>
        ) : null}
    </>
  )
}

const PHASE_GROUPS_KEY = 'flagship.rightPanel.phaseGroups'

function loadPhaseGroups(): Record<string, boolean> {
  try {
    const p: unknown = JSON.parse(localStorage.getItem(PHASE_GROUPS_KEY) ?? '{}')
    return typeof p === 'object' && p !== null ? (p as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

/** 阶段分组（TK-183）：随时 / 当前阶段（展开）/ 未来阶段（折叠）；折叠状态按分组记在 localStorage。 */
function PhaseGroup({ title, tasks, groupKey, defaultCollapsed, testId, ...ctx }: GroupCtx & { title: string; tasks: Task[]; groupKey: string; defaultCollapsed: boolean; testId: string }): React.JSX.Element {
  const [saved, setSaved] = useState(loadPhaseGroups)
  const isCollapsed = typeof saved[groupKey] === 'boolean' ? saved[groupKey] : defaultCollapsed
  const flip = (): void => {
    const next = { ...saved, [groupKey]: !isCollapsed }
    setSaved(next)
    try {
      localStorage.setItem(PHASE_GROUPS_KEY, JSON.stringify(next))
    } catch {
      // 存储不可用时仅本次运行有效
    }
  }
  return (
    <div className={`done-group phase-group${isCollapsed ? ' collapsed' : ''}`} data-testid={testId}>
      <button type="button" className="done-group-head" aria-expanded={!isCollapsed} onClick={flip}>
        <span className="caret">{isCollapsed ? '▸' : '▾'}</span>
        <span>{title}</span>
        {testId === 'phase-group-anytime' ? <span className="count">{tasks.length}</span> : null}
      </button>
      {isCollapsed ? null : tasks.length === 0 ? <div className="empty-hint">暂无任务</div> : <TaskGroupBody tasks={tasks} {...ctx} />}
    </div>
  )
}

/** Roadmap 入口（TK-183）：显示当前阶段与进度，点击在详情抽屉打开 Roadmap 面板。 */
function RoadmapEntry(): React.JSX.Element {
  const phases = useStore((s) => s.phases)
  const tasks = useStore((s) => s.tasks)
  const open = useStore((s) => s.detailRef === ROADMAP_REF)
  const openDetail = useStore((s) => s.openDetail)
  const closeDetail = useStore((s) => s.closeDetail)
  const cur = activePhase(phases)
  const pr = cur ? groupTasksByPhase(tasks, phases).current?.progress : undefined
  return (
    <button type="button" className={`roadmap-entry${open ? ' active' : ''}`} onClick={() => (open ? closeDetail() : openDetail(ROADMAP_REF))} data-testid="roadmap-entry">
      <span>🗺 Roadmap</span>
      <span className="hint">{cur && pr ? `${cur.id} ${cur.title} · ${pr.finished}/${pr.total}` : phases.length > 0 ? '无进行中的阶段' : '暂无阶段'}</span>
      <KbdHint keys={shortcutKeys('roadmap')} />
    </button>
  )
}

export function RightPanel(): React.JSX.Element {
  const discussions = useStore((s) => s.discussions)
  const events = useStore((s) => s.events)
  const tasks = useStore((s) => s.tasks)
  const phases = useStore((s) => s.phases)
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const now = useNow()
  const gitSnapshot = useStore((s) => s.git.snapshot)
  const releaseBranch = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)))

  const toggle = (key: SectionKey): void => {
    setCollapsed((c) => {
      const next = { ...c, [key]: !c[key] }
      saveCollapsed(next)
      return next
    })
  }

  const discussionGroups = useMemo(() => splitDiscussions(discussions, events, now), [discussions, events, now])
  const taskGroups = splitTasks(tasks, now, releaseBranch !== undefined)
  const phaseGroups = useMemo(() => groupTasksByPhase(tasks, phases), [tasks, phases])
  // ⌘数字的编号（与 useGlobalShortcuts 同一函数）：未归档讨论在前、进行中 / 待认领任务在后。
  const numbers = useMemo(() => numberMap(primaryTargets(discussions, events, tasks, now, releaseBranch !== undefined)), [discussions, events, tasks, now, releaseBranch])
  // 待发布组头要显示"距发布分支落后 N 个提交"（取自 Git 快照）：该组展开且有任务时也刷新 Git 数据。
  useGitRefresh(!collapsed.git || (taskGroups.pending.length > 0 && !collapsed.pending))
  const behindRelease = gitSnapshot?.vsRelease?.diff?.ahead
  const groupCtx: GroupCtx = { now, numbers, collapsed, toggle, releaseBranch, behindRelease }

  return (
    <div className="right-panel">
      <RoadmapEntry />
      <Section
        title="讨论"
        total={discussionGroups.active.length}
        attention={discussions.filter(isAttention).length}
        collapsed={collapsed.discussions}
        onToggle={() => toggle('discussions')}
      >
        {discussions.length === 0 ? <div className="empty-hint">暂无讨论</div> : null}
        {discussionGroups.active.map((d) => (
          <DiscussionItem key={d.id} d={d} n={numbers.get(d.id)} />
        ))}
        {discussionGroups.archived.length > 0 ? (
          <div className={`done-group archived-group${collapsed.archivedDiscussions ? ' collapsed' : ''}`} data-testid="archived-discussions">
            <button type="button" className="done-group-head" aria-expanded={!collapsed.archivedDiscussions} onClick={() => toggle('archivedDiscussions')}>
              <span className="caret">{collapsed.archivedDiscussions ? '▸' : '▾'}</span>
              <span>已归档（{discussionGroups.archived.length}）</span>
            </button>
            {collapsed.archivedDiscussions ? null : discussionGroups.archived.map((d) => <DiscussionItem key={d.id} d={d} />)}
          </div>
        ) : null}
      </Section>
      <Section
        title="任务"
        total={taskGroups.open.length + taskGroups.pending.length}
        attention={taskGroups.open.filter((t) => isAttention(t, now)).length}
        collapsed={collapsed.tasks}
        onToggle={() => toggle('tasks')}
      >
        {tasks.length === 0 ? <div className="empty-hint">暂无任务</div> : null}
        {hasPhases(phases) ? (
          <>
            <PhaseGroup title="随时" tasks={phaseGroups.anytime} {...groupCtx} groupKey="anytime" defaultCollapsed={false} testId="phase-group-anytime" />
            {phaseGroups.current ? (
              <PhaseGroup title={currentGroupTitle(phaseGroups.current.phase, phaseGroups.current.progress)} tasks={phaseGroups.current.tasks} {...groupCtx} groupKey={`phase:${phaseGroups.current.phase.id}`} defaultCollapsed={false} testId="phase-group-current" />
            ) : null}
            {phaseGroups.future.map((g) => (
              <PhaseGroup key={g.phase.id} title={futureGroupTitle(g.phase, g.tasks.length)} tasks={g.tasks} {...groupCtx} groupKey={`phase:${g.phase.id}`} defaultCollapsed testId="phase-group-future" />
            ))}
          </>
        ) : (
          <TaskGroupBody tasks={tasks} {...groupCtx} />
        )}
      </Section>
      <Section
        title="Git"
        total={gitSnapshot?.sessions.length ?? 0}
        attention={gitSnapshot ? gitAttention(gitSnapshot.sessions) : 0}
        collapsed={collapsed.git}
        onToggle={() => toggle('git')}
      >
        <GitBody />
      </Section>
    </div>
  )
}
