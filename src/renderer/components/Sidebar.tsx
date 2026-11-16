import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SessionRuntime, SessionStatus } from '@shared/types'
import type { RoleGroup } from '@shared/roles'
import { taskFilterSummary } from '@shared/roles'
import { versionLabel } from '@shared/version'
import { useStore } from '../store'
import { sessionConfigOf } from '../workerForm'
import { memoryRef } from './labels'
import { taskChipOf } from '../currentTask'
import { contextView } from '../contextUsage'
import { clampMenuPosition, sessionMenuItems, type SessionMenuAction } from '../sessionMenu'
import { countAbnormalSessions } from '../attention'
import { countNeedsUser } from '../storeLogic'
import { GROUP_LABEL, GROUP_ORDER, groupSessions, loadCollapsed, saveCollapsed, summarize } from '../sessionGroups'

const STATUS_LABEL: Record<SessionStatus, string> = {
  busy: '忙碌',
  idle: '空闲',
  offline: '离线',
  starting: '连接中…',
  failed: '失败',
  waiting: '等待应答'
}

interface MenuState {
  session: SessionRuntime
  x: number
  y: number
}

/** 会话的操作菜单：浮在最上层（position: fixed），不参与行布局；点外面 / Esc / 滚动 / 失焦关闭。 */
function SessionMenu({ menu, onClose }: { menu: MenuState; onClose(): void }): React.JSX.Element {
  const sessionAction = useStore((st) => st.sessionAction)
  const openDetail = useStore((st) => st.openDetail)
  const ref = useRef<HTMLDivElement>(null)
  const items = sessionMenuItems(menu.session)
  const [pos, setPos] = useState({ x: menu.x, y: menu.y })

  useLayoutEffect(() => {
    const el = ref.current
    if (el) setPos(clampMenuPosition({ x: menu.x, y: menu.y }, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }))
  }, [menu.x, menu.y])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    document.addEventListener('scroll', onClose, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('scroll', onClose, true)
    }
  }, [onClose])

  const run = (action: SessionMenuAction): void => {
    onClose()
    if (action === 'memory') openDetail(memoryRef(menu.session.role))
    else void sessionAction(menu.session.role, action)
  }

  return (
    <div ref={ref} className="context-menu" role="menu" style={{ left: pos.x, top: pos.y }} data-testid="session-menu">
      {items.map((it) => (
        <div key={it.action}>
          {it.separator ? <div className="context-menu-sep" role="separator" /> : null}
          <button type="button" role="menuitem" className={`context-menu-item${it.danger ? ' danger' : ''}`} onClick={() => run(it.action)}>
            {it.label}
          </button>
        </div>
      ))}
    </div>
  )
}

function SessionRow({ session, menuOpen, onMenu }: { session: SessionRuntime; menuOpen: boolean; onMenu(menu: MenuState): void }): React.JSX.Element {
  const selected = useStore((s) => s.selected)
  const select = useStore((s) => s.select)
  const filter = useStore((s) => sessionConfigOf(s.projects.find((p) => p.slug === s.currentSlug), session.role)?.taskFilter)
  const specialty = taskFilterSummary(filter)
  const openDetail = useStore((s) => s.openDetail)
  const sessionAction = useStore((s) => s.sessionAction)
  const tasks = useStore((s) => s.tasks)
  const sessions = useStore((s) => s.sessions)
  const chip = taskChipOf(tasks, session, sessions)
  const ctx = contextView(session)
  // 行高固定（两行）：状态 / 异常用行内小图标与徽标表示，专长摘要并入第二行；完整内容放 title 悬停提示。
  const tooltip = [session.error, session.setupError && `worktree 初始化失败：${session.setupError}`, session.alert && `⚠ ${session.alert}`, session.promptStale && '提示词已更新，需重启', filter].filter(Boolean).join('\n') || undefined
  return (
    <div
      className={`row session-row${selected === session.name ? ' active' : ''}`}
      onClick={() => select(session.name)}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu({ session, x: e.clientX, y: e.clientY })
      }}
      title={tooltip}
    >
      <span className={`dot dot-${session.status}`} />
      <div className="row-body">
        <div className="row-title">
          <span className="mono row-role">{session.role}</span>
          {chip ? (
            <button
              type="button"
              className={`task-chip ${chip.tone}`}
              title={chip.title}
              data-testid="task-chip"
              onClick={(e) => {
                e.stopPropagation() // 打开任务详情，不触发选中会话
                openDetail(chip.taskId)
              }}
            >
              {chip.text}
            </button>
          ) : null}
          <span className="status-text">{STATUS_LABEL[session.status]}</span>
          {session.envOk === false ? (
            <span className="env-bad" title="环境自检不一致">
              环境异常
            </span>
          ) : null}
          {session.promptStale ? (
            <button
              type="button"
              className="env-bad prompt-stale"
              title="提示词已更新，需重启：该会话运行的提示词落后于当前规则，重启后才会读到新规则（如 triage 的 @ 转发）。点击一键重启"
              data-testid="prompt-stale"
              onClick={(e) => {
                e.stopPropagation()
                void sessionAction(session.role, 'restart')
              }}
            >
              需重启
            </button>
          ) : null}
          {session.setupError ? (
            <span className="env-bad" title={`worktree 初始化失败：${session.setupError}`}>
              初始化失败
            </span>
          ) : null}
          {session.alert ? (
            <span className="session-alert-icon" data-testid="session-alert" title={session.alert}>
              ⚠
            </span>
          ) : null}
        </div>
        <div className="row-sub mono row-subline">
          <span className="row-subtext">
            {session.model}
            {specialty ? <span className="specialty"> · {specialty}</span> : null}
          </span>
          {ctx ? (
            <span className={`ctx-text ${ctx.level}`} title={ctx.title} data-testid="context-text">
              {ctx.text}
            </span>
          ) : null}
        </div>
      </div>
      {ctx ? (
        <div className="ctx-bar" aria-hidden>
          <i className={ctx.level} style={{ width: `${ctx.barPercent}%` }} />
        </div>
      ) : null}
      <button
        type="button"
        className="row-menu-btn"
        aria-label={`${session.role} 的操作菜单`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(e) => {
          e.stopPropagation()
          const r = e.currentTarget.getBoundingClientRect()
          onMenu({ session, x: r.right, y: r.bottom })
        }}
      >
        ⋯
      </button>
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
  const [menu, setMenu] = useState<MenuState | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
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
            {current.collapsed[g] ? null : groups[g].map((s) => <SessionRow key={s.name} session={s} menuOpen={menu?.session.name === s.name} onMenu={setMenu} />)}
          </div>
        )
      )}
      {menu ? <SessionMenu menu={menu} onClose={closeMenu} /> : null}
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
