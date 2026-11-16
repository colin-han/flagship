import { loadingView } from '@shared/loading'
import iconUrl from '../../../resources/icon/flagship.svg'
import { useNow } from '../useNow'
import { useStore } from '../store'

/** 启动加载页（TK-60）：覆盖整个窗口；就绪后平滑淡出。 */
function Screen(): React.JSX.Element | null {
  const loading = useStore((s) => s.loading)
  const shownAt = useStore((s) => s.loadingShownAt)
  const skipped = useStore((s) => s.loadingSkipped)
  const skip = useStore((s) => s.skipLoading)
  const retry = useStore((s) => s.retryLoading)
  const dismiss = useStore((s) => s.dismissLoading)
  const openLogs = useStore((s) => s.openLogs)
  const currentSlug = useStore((s) => s.currentSlug)
  const now = useNow(250)
  const view = loadingView({ state: loading, shownAt, now, skipped })
  if (!view.visible || !loading) return null
  return (
    <div className="loading-screen" role="status" data-testid="loading-screen" data-stage={loading.stage}>
      <img className="loading-icon" src={iconUrl} alt="Flagship" width={96} height={96} />
      <div className="loading-project">{loading.projectName}</div>
      {view.error !== undefined ? (
        <>
          <div className="loading-error" role="alert">
            加载失败：{view.error}
          </div>
          <div className="loading-actions">
            <button type="button" className="btn primary" onClick={() => void retry()}>
              重试
            </button>
            <button type="button" className="btn" onClick={() => void dismiss()}>
              打开其他项目
            </button>
            {currentSlug !== null ? (
              <button type="button" className="btn" onClick={skip}>
                跳过等待
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <div className="loading-message">{view.slow ? '仍在加载…' : view.message}</div>
          <div className="loading-bar" aria-hidden="true">
            <div className="loading-bar-fill" style={{ width: `${Math.round(view.progress * 100)}%` }} />
          </div>
          {view.slow ? (
            <div className="loading-actions">
              <button type="button" className="btn" onClick={() => void openLogs()}>
                查看日志
              </button>
              <button type="button" className="btn" onClick={skip}>
                跳过等待
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

export function LoadingScreen(): React.JSX.Element | null {
  const active = useStore((s) => s.loading !== null)
  return active ? <Screen /> : null
}
