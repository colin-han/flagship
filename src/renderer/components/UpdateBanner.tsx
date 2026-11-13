import { useStore } from '../store'
import { updateBannerText } from '../updateLogic'

/** 主入口顶部横幅：app 自身有新版本时提示，用户点击后经确认一键安装（A1）。 */
export function UpdateBanner(): React.JSX.Element | null {
  const status = useStore((s) => s.updateStatus)
  const phase = useStore((s) => s.installPhase)
  const install = useStore((s) => s.installUpdate)
  const relaunch = useStore((s) => s.relaunchApp)
  if (!status && phase.kind !== 'done') return null

  if (phase.kind === 'done') {
    return (
      <div className="update-banner" role="status" data-testid="update-banner">
        <span>已安装，重启 app 生效。日志：<span className="mono">{phase.logFile}</span></span>
        <button type="button" className="btn small primary" onClick={() => void relaunch()}>
          重启 app
        </button>
      </div>
    )
  }
  return (
    <div className={`update-banner${phase.kind === 'failed' ? ' failed' : ''}`} role="status" data-testid="update-banner">
      <span>
        {phase.kind === 'failed' ? (
          <>
            安装失败：{phase.error}
            {phase.logFile ? (
              <>
                ，日志：<span className="mono">{phase.logFile}</span>
              </>
            ) : null}
          </>
        ) : status ? (
          updateBannerText(status)
        ) : null}
      </span>
      <button type="button" className="btn small primary" disabled={phase.kind === 'installing'} onClick={() => void install()}>
        {phase.kind === 'installing' ? '安装中…' : phase.kind === 'failed' ? '重试' : '安装'}
      </button>
    </div>
  )
}
