import { useState } from 'react'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { describeStray, STRAY_RISK, strayGroups } from '../strayLogic'
import { shortTarget } from '../routing'

/** 启动对账 / 轮询发现同名游离会话：弹一次确认框；选项【停止游离会话】（默认）/【改为由 app 管理并停止当前受管会话】/【忽略】。 */
export function StrayDialog(): React.JSX.Element | null {
  const sessions = useStore((s) => s.sessions)
  const slug = useStore((s) => s.currentSlug)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const groups = strayGroups(sessions)
  if (groups.length === 0) return null

  const run = (role: string, action: 'stop' | 'adopt' | 'ignore'): void => {
    setBusy(true)
    setError(null)
    window.flagship
      .strayAction(role, action)
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setBusy(false))
  }
  // 一次处理一个会话：先弹第一个，处理完（游离会话消失 / 被忽略）自动轮到下一个。
  const g = groups[0]
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label="发现游离会话" data-testid="stray-dialog">
        <h3>发现同名游离会话</h3>
        <p>
          <span className="mono">{shortTarget(g.name, slug)}</span> 有 {g.strays.length} 个同名但不受 Flagship 管理的后台会话：
        </p>
        <ul>
          {g.strays.map((s) => (
            <li key={s.id} className="mono">
              {describeStray(s)}
            </li>
          ))}
        </ul>
        <p className="hint">{STRAY_RISK}</p>
        {groups.length > 1 ? <p className="hint">另有 {groups.length - 1} 个会话也发现了游离会话，处理完这个会继续提示。</p> : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={busy} onClick={() => run(g.role, 'stop')}>
            停止游离会话
          </button>
          <button type="button" className="btn" disabled={busy} title="少见：旧会话上下文更有价值时使用；当前受管会话与其余游离会话会被停止" onClick={() => run(g.role, 'adopt')}>
            改为由 app 管理并停止当前受管会话
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => run(g.role, 'ignore')}>
            忽略（本次运行不再提示）
          </button>
        </div>
      </div>
    </div>
  )
}
