import { useMemo, useState } from 'react'
import type { Discussion, SessionRuntime, Task } from '@shared/types'
import { roleGroup, taskFilterSummary } from '@shared/roles'
import { REJECTION_LABEL } from '@shared/rejection'
import { seenKey, unreadBadgeCount } from '../commentLogic'
import { useStore } from '../store'
import { showsRejection } from '../rejectionLogic'
import { sessionConfigOf } from '../workerForm'
import { formatStall, isAttention, isRejectionAlert, isTaskDone, stalledForMs, stallHint } from '../attention'
import { DEFAULT_COLLAPSED, parseCollapsed, splitTasks, type SectionKey } from '../rightPanelLogic'
import { displayStatus, formatMergedAt, formatNotBefore, shortCommit, stageLabel } from '../taskDisplay'
import { effectiveReleaseBranch } from '@shared/release'
import { dependencyLabel, dependencyState } from '@shared/dependencies'
import { useNow } from '../useNow'
import { scheduleBadge } from '../scheduleLogic'
import { watcherRolesOf } from '../watcherLogic'
import { splitDiscussions } from '../discussionArchive'
import { GitBody, useGitRefresh } from './GitSection'
import { gitAttention } from '../gitLogic'
import { DISCUSSION_STATUS_LABEL, NEW_WORKER_REF, workerRef } from './labels'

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

function DiscussionItem({ d }: { d: Discussion }): React.JSX.Element {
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

function TaskItem({ t, now }: { t: Task; now: number }): React.JSX.Element {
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
        {dep && t.status === 'todo' ? (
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

function WorkerItem({ s, current }: { s: SessionRuntime; current?: Task }): React.JSX.Element {
  const openDetail = useStore((st) => st.openDetail)
  const filter = useStore((st) => sessionConfigOf(st.projects.find((p) => p.slug === st.currentSlug), s.role)?.taskFilter)
  const specialty = taskFilterSummary(filter)
  const active = useStore((st) => st.detailRef === workerRef(s.name))
  return (
    <div className={`item${active ? ' active' : ''}`} onClick={() => openDetail(workerRef(s.name))} title={filter}>
      <div className="item-title">
        <span className={`dot dot-${s.status}`} />
        <span className="mono">{s.name}</span>
      </div>
      {specialty ? <div className="item-sub specialty">{specialty}</div> : null}
      <div className="item-sub">{current ? `${current.id} ${current.title}` : '空闲'}</div>
    </div>
  )
}

export function RightPanel(): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const discussions = useStore((s) => s.discussions)
  const events = useStore((s) => s.events)
  const tasks = useStore((s) => s.tasks)
  const sessions = useStore((s) => s.sessions)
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
  // 待发布组头要显示"距发布分支落后 N 个提交"（取自 Git 快照）：该组展开且有任务时也刷新 Git 数据。
  useGitRefresh(!collapsed.git || (taskGroups.pending.length > 0 && !collapsed.pending))
  const behindRelease = gitSnapshot?.vsRelease?.diff?.ahead
  const watcherRoles = watcherRolesOf(useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)))
  const workers = sessions.filter((s) => roleGroup(s.role) === 'worker' && !watcherRoles.has(s.role))
  const currentTask = (name: string): Task | undefined => tasks.find((t) => t.assignee === name && !isTaskDone(t))

  return (
    <div className="right-panel">
      <Section
        title="讨论"
        total={discussionGroups.active.length}
        attention={discussions.filter(isAttention).length}
        collapsed={collapsed.discussions}
        onToggle={() => toggle('discussions')}
      >
        {discussions.length === 0 ? <div className="empty-hint">暂无讨论</div> : null}
        {discussionGroups.active.map((d) => (
          <DiscussionItem key={d.id} d={d} />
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
        {taskGroups.open.map((t) => (
          <TaskItem key={t.id} t={t} now={now} />
        ))}
        {releaseBranch !== undefined && taskGroups.pending.length > 0 ? (
          <div className={`done-group pending-group${collapsed.pending ? ' collapsed' : ''}`} data-testid="pending-group">
            <button type="button" className="done-group-head" aria-expanded={!collapsed.pending} onClick={() => toggle('pending')}>
              <span className="caret">{collapsed.pending ? '▸' : '▾'}</span>
              <span>
                待发布（{taskGroups.pending.length}）
                {behindRelease !== undefined && behindRelease > 0 ? <span className="pending-behind"> · 距 {releaseBranch} 落后 {behindRelease} 个提交</span> : null}
              </span>
            </button>
            {collapsed.pending ? null : taskGroups.pending.map((t) => <TaskItem key={t.id} t={t} now={now} />)}
          </div>
        ) : null}
        {taskGroups.done.length > 0 ? (
          <div className={`done-group${collapsed.doneTasks ? ' collapsed' : ''}`}>
            <button type="button" className="done-group-head" aria-expanded={!collapsed.doneTasks} onClick={() => toggle('doneTasks')}>
              <span className="caret">{collapsed.doneTasks ? '▸' : '▾'}</span>
              <span>已完成（{taskGroups.done.length}）</span>
            </button>
            {collapsed.doneTasks ? null : taskGroups.done.map((t) => <TaskItem key={t.id} t={t} now={now} />)}
          </div>
        ) : null}
      </Section>
      <Section title="Workers" total={workers.length} attention={0} collapsed={collapsed.workers} onToggle={() => toggle('workers')}>
        <button type="button" className="btn small add-worker" onClick={() => openDetail(NEW_WORKER_REF)}>
          ＋ 新增 worker
        </button>
        {workers.length === 0 ? <div className="empty-hint">暂无 Worker</div> : null}
        {workers.map((s) => (
          <WorkerItem key={s.name} s={s} current={currentTask(s.name)} />
        ))}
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
