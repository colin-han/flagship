import { useState } from 'react'
import { describeReport, type RestartReport } from '@shared/restartPlan'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { progressText, restartDialogInfo } from '../restartDialogLogic'

/**
 * 批量重启确认框（左栏项目菜单 / 分组菜单 / 应用菜单 / 提示词落后的提示共用）：
 * 列出正在忙的会话及其当前任务；有忙碌会话时可选"全部重启 / 只重启空闲的 / 取消"，否则直接"重启 / 取消"。
 */
export function RestartDialog(): React.JSX.Element | null {
  const scope = useStore((s) => s.restartDialog)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const progress = useStore((s) => s.restartProgress)
  const close = useStore((s) => s.closeRestartDialog)
  const [running, setRunning] = useState(false)
  const [report, setReport] = useState<RestartReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (!scope) return null
  const info = restartDialogInfo(sessions, tasks, scope)

  const run = async (onlyIdle: boolean): Promise<void> => {
    setRunning(true)
    setError(null)
    try {
      setReport(await window.flagship.restartSessions({ scope, onlyIdle }))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setRunning(false)
    }
  }
  const dismiss = (): void => {
    setReport(null)
    setError(null)
    close()
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label={info.title} data-testid="restart-dialog">
        <h3>{info.title}</h3>
        {report ? (
          <p data-testid="restart-report">{describeReport(report)}</p>
        ) : info.targets.length === 0 ? (
          <p>范围内没有会话需要重启。</p>
        ) : (
          <>
            <p>将串行重启 {info.targets.length} 个会话：{info.targets.join('、')}。</p>
            {info.busy.length > 0 ? (
              <>
                <p className="hint">以下会话正在工作，重启会打断它们：</p>
                <ul>
                  {info.busy.map((b) => (
                    <li key={b.role}>
                      <span className="mono">{b.name}</span>
                      {b.task ? `（${b.task}）` : ''}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        )}
        {running ? <p className="hint">{progressText(progress ?? { active: true, total: info.targets.length, done: 0 }) ?? '重启中…'}</p> : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          {report || info.targets.length === 0 ? (
            <button type="button" className="btn primary" onClick={dismiss}>
              关闭
            </button>
          ) : (
            <>
              <button type="button" className="btn primary" disabled={running} onClick={() => void run(false)}>
                {info.needsChoice ? '全部重启' : '重启'}
              </button>
              {info.needsChoice ? (
                <button type="button" className="btn" disabled={running || !info.hasIdle} onClick={() => void run(true)}>
                  只重启空闲的
                </button>
              ) : null}
              <button type="button" className="btn" disabled={running} onClick={dismiss}>
                取消
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
