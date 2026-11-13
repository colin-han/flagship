import type { SessionRuntime, SessionStatus } from '@shared/types'
import { useStore } from '../store'
import { countAbnormalSessions } from '../attention'
import { countNeedsUser } from '../storeLogic'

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
        </div>
        <div className="row-sub mono">{session.model}</div>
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
      </div>
    </div>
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
            {sessions.map((s) => (
              <SessionRow key={s.name} session={s} />
            ))}
          </>
        ) : null}
      </div>
      <div className="sidebar-footer">
        <button type="button" className="btn" onClick={openNewProject}>
          ＋ 新项目
        </button>
      </div>
    </aside>
  )
}
