import { useState } from 'react'
import type { SessionRuntime, SessionStatus } from '@shared/types'
import type { RoleGroup } from '@shared/roles'
import { taskFilterSummary } from '@shared/roles'
import { versionLabel } from '@shared/version'
import { useStore } from '../store'
import { sessionConfigOf } from '../workerForm'
import { memoryRef } from './labels'
import { countAbnormalSessions } from '../attention'
import { countNeedsUser } from '../storeLogic'
import { GROUP_LABEL, GROUP_ORDER, groupSessions, loadCollapsed, saveCollapsed, summarize } from '../sessionGroups'

const STATUS_LABEL: Record<SessionStatus, string> = {
  busy: '忙碌',
  idle: '空闲',
  offline: '离线',
  starting: '启动中',
  failed: '失败',
  waiting: '等待应答'
}

function SessionRow({ session }: { session: SessionRuntime }): React.JSX.Element {
  const selected = useStore((s) => s.selected)
  const select = useStore((s) => s.select)
  const sessionAction = useStore((s) => s.sessionAction)
  const openDetail = useStore((s) => s.openDetail)
  const filter = useStore((s) => sessionConfigOf(s.projects.find((p) => p.slug === s.currentSlug), session.role)?.taskFilter)
  const specialty = taskFilterSummary(filter)
  const running = session.status !== 'offline' && session.status !== 'failed'
  return (
    <div
      className={`row session-row${selected === session.name ? ' active' : ''}`}
      onClick={() => select(session.name)}
      title={session.error}
    >
      <span className={`dot dot-${session.status}`} />
      <div className="row-body">
        <div className="row-title">
          <span className="mono">{session.role}</span>
          <span className="status-text">{STATUS_LABEL[session.status]}</span>
          {session.envOk === false ? <span className="env-bad">环境异常</span> : null}
          {session.setupError ? (
            <span className="env-bad" title={`worktree 初始化失败：${session.setupError}`}>
              初始化失败
            </span>
          ) : null}
        </div>
        <div className="row-sub mono">{session.model}</div>
        {specialty ? <div className="row-sub specialty" title={filter}>{specialty}</div> : null}
        {session.alert ? (
          <div className="row-sub session-alert" title={session.alert} data-testid="session-alert">
            ⚠ {session.alert}
          </div>
        ) : null}
      </div>
      <div className="row-actions" onClick={(e) => e.stopPropagation()}>
        {running ? (
          <button type="button" onClick={() => void sessionAction(session.role, 'stop')}>
            停止
          </button>
        ) : (
          <button type="button" onClick={() => void sessionAction(session.role, 'start')}>
            启动
          </button>
        )}
        <button type="button" onClick={() => void sessionAction(session.role, 'restart')}>
          重启
        </button>
        <button type="button" onClick={() => openDetail(memoryRef(session.role))} title="查看 / 编辑该会话的 memory">
          记忆
        </button>
      </div>
    </div>
  )
}

function GroupHeader({ group, sessions, collapsed, onToggle }: {
  group: RoleGroup
  sessions: SessionRuntime[]
  collapsed: boolean
  onToggle(): void
}): React.JSX.Element {
  const selected = useStore((s) => s.selected)
  const { total, abnormal, busy } = summarize(sessions)
  // 选中的会话藏在折叠的组里时，组头高亮，避免"选中了却看不到"。
  const holdsSelected = collapsed && sessions.some((s) => s.name === selected)
  return (
    <button
      type="button"
      className={`group-head${holdsSelected ? ' active' : ''}`}
      aria-expanded={!collapsed}
      data-testid={`group-head-${group}`}
      onClick={onToggle}
    >
      <span className="caret">{collapsed ? '▸' : '▾'}</span>
      <span className="group-title">{GROUP_LABEL[group]}</span>
      <span className="count">{total}</span>
      {busy ? <span className="dot dot-busy" title="有会话正在忙碌" /> : null}
      {abnormal > 0 ? (
        <span className="badge group-abnormal" title="异常会话数（失败、离线或环境异常）">
          {abnormal}
        </span>
      ) : null}
    </button>
  )
}

function SessionGroups({ slug, sessions }: { slug: string; sessions: SessionRuntime[] }): React.JSX.Element {
  const [state, setState] = useState(() => ({ slug, collapsed: loadCollapsed(slug) }))
  // 切换项目（同一窗口）时按新项目重新载入折叠状态。
  const current = state.slug === slug ? state : { slug, collapsed: loadCollapsed(slug) }
  if (current !== state) setState(current)
  const groups = groupSessions(sessions)
  const toggle = (g: RoleGroup): void => {
    const collapsed = { ...current.collapsed, [g]: !current.collapsed[g] }
    saveCollapsed(slug, collapsed)
    setState({ slug, collapsed })
  }
  return (
    <>
      {GROUP_ORDER.map((g) =>
        groups[g].length === 0 ? null : (
          <div key={g} className="session-group">
            <GroupHeader group={g} sessions={groups[g]} collapsed={current.collapsed[g]} onToggle={() => toggle(g)} />
            {current.collapsed[g] ? null : groups[g].map((s) => <SessionRow key={s.name} session={s} />)}
          </div>
        )
      )}
    </>
  )
}

export function Sidebar(): React.JSX.Element {
  const projects = useStore((s) => s.projects)
  const currentSlug = useStore((s) => s.currentSlug)
  const sessions = useStore((s) => s.sessions)
  const discussions = useStore((s) => s.discussions)
  const selected = useStore((s) => s.selected)
  const select = useStore((s) => s.select)
  const switchProject = useStore((s) => s.switchProject)
  const openNewProject = useStore((s) => s.openNewProject)
  const openProjectSettings = useStore((s) => s.openProjectSettings)
  const needsUser = countNeedsUser(discussions)
  const abnormal = countAbnormalSessions(sessions)

  return (
    <aside className="sidebar">
      <div className="sidebar-project">
        <select
          value={currentSlug ?? ''}
          disabled={projects.length === 0}
          onChange={(e) => void switchProject(e.target.value)}
        >
          {currentSlug === null ? <option value="">{projects.length === 0 ? '暂无项目' : '选择项目…'}</option> : null}
          {projects.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name}
            </option>
          ))}
        </select>
        {currentSlug !== null ? (
          <button type="button" className="btn small" aria-label="项目设置" title="项目设置" onClick={openProjectSettings}>
            ⚙
          </button>
        ) : null}
      </div>
      <div className="sidebar-list">
        {currentSlug !== null ? (
          <>
            <div className={`row main-row${selected === 'main' ? ' active' : ''}`} onClick={() => select('main')}>
              <span className="star">★</span>
              <div className="row-body">
                <div className="row-title">主入口</div>
              </div>
              {abnormal > 0 ? (
                <span className="badge badge-warn" title="异常会话数（失败、离线或环境异常）" data-testid="abnormal-badge">
                  {abnormal}
                </span>
              ) : null}
              {needsUser > 0 ? (
                <span className="badge" title="待你决策的讨论">
                  {needsUser}
                </span>
              ) : null}
            </div>
            <SessionGroups slug={currentSlug} sessions={sessions} />
          </>
        ) : null}
      </div>
      <div className="sidebar-footer">
        <button type="button" className="btn" onClick={openNewProject}>
          ＋ 新项目
        </button>
        <div className="app-version" title="版本号与构建提交">
          {versionLabel()}
        </div>
      </div>
    </aside>
  )
}
