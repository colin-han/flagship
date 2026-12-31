import { useCallback, useEffect, useState } from 'react'
import type { MainWorkDirSetupView } from '../../shared/mainWorkDirSetup'

const STATE_LABEL: Record<MainWorkDirSetupView['state'], string> = { none: '未初始化', running: '进行中', success: '成功', failed: '失败' }
const POLL_MS = 2000

/** 项目设置里主工作目录的 worktree 初始化状态与手动重跑。 */
export function MainWorkDirSetupRow() {
  const [view, setView] = useState<MainWorkDirSetupView>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => window.flagship.mainWorkDirSetupView().then(setView, (e: unknown) => setError(e instanceof Error ? e.message : String(e))), [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const rerun = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const r = window.flagship.rerunMainWorkDirSetup()
      void load()
      await r
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      await load()
    }
  }

  if (!view) return error ? <p className="field-error">{error}</p> : null
  const running = busy || view.state === 'running'
  return (
    <div className="main-work-dir-setup" data-testid="main-work-dir-setup">
      <div className="main-work-dir-setup-head">
        <strong>主工作目录</strong>
        <span className={`main-work-dir-setup-state ${view.state}`} data-testid="main-work-dir-setup-state">
          {view.command === undefined ? '未配置命令' : STATE_LABEL[view.state]}
        </span>
        <button type="button" onClick={() => void rerun()} disabled={running || !view.exists || view.command === undefined}>
          重新运行
        </button>
      </div>
      <span className="mono hint">{view.dir}</span>
      {!view.exists ? <span className="hint">目录尚未创建，创建时会自动执行。</span> : null}
      {view.isRepoDir ? <span className="hint">主工作目录就是项目的仓库目录，不会自动执行，需要时点「重新运行」。</span> : null}
      {view.state === 'failed' && view.error ? <span className="field-error">{view.error}</span> : null}
      {view.state === 'failed' && view.logTail ? <pre className="main-work-dir-setup-log">{view.logTail}</pre> : null}
      {view.logFile ? (
        <span className="hint">
          日志：{view.logFile}{' '}
          <button type="button" onClick={() => void window.flagship.revealMainWorkDirSetupLog()}>
            定位日志
          </button>
        </span>
      ) : null}
      {error ? <span className="field-error">{error}</span> : null}
    </div>
  )
}
