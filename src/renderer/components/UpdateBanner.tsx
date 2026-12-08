import { useStore } from '../store'
import { describeUpdate, type BannerAction } from '../updateLogic'

const LABEL: Record<BannerAction, string> = {
  install: '安装',
  retry: '重试',
  retryNow: '立即重试',
  restartNow: '立即重启',
  reloadNow: '立即刷新',
  dismiss: '知道了'
}

/** 主入口顶部横幅：app 自身的更新状态（有新版本 / 构建中 / 倒计时重启 / 构建失败 / 已回滚）。 */
export function UpdateBanner(): React.JSX.Element | null {
  const state = useStore((s) => s.updateState)
  const install = useStore((s) => s.installUpdate)
  const relaunch = useStore((s) => s.relaunchApp)
  const dismiss = useStore((s) => s.dismissUpdateNotice)
  const blocked = useStore((s) => s.restartBlockers.size > 0)
  const info = describeUpdate(state, blocked)
  if (!info) return null

  const run: Record<BannerAction, () => void> = {
    install: () => void install(),
    retry: () => void install(),
    retryNow: () => void install(),
    restartNow: () => void relaunch(),
    reloadNow: () => void relaunch(),
    dismiss: () => void dismiss()
  }
  return (
    <div className={`update-banner${info.tone === 'error' ? ' failed' : ''}`} role="status" data-testid="update-banner">
      <span>
        {info.text}
        {info.logFile ? (
          <>
            {' '}
            日志：<span className="mono">{info.logFile}</span>
          </>
        ) : null}
      </span>
      <span className="update-banner-actions">
        {info.actions.map((a) => (
          <button key={a} type="button" className={`btn small${a === 'install' || a === 'restartNow' || a === 'reloadNow' ? ' primary' : ''}`} onClick={run[a]}>
            {LABEL[a]}
          </button>
        ))}
      </span>
    </div>
  )
}
