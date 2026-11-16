import { useStore } from '../store'

/** 顶部警告横幅：app 运行在非正式位置（如 worktree 的 dist/）时，自动更新已停用，可切换到已安装版本。 */
export function AppLocationBanner(): React.JSX.Element | null {
  const loc = useStore((s) => s.appLocation)
  const switchTo = useStore((s) => s.switchToInstalled)
  if (!loc || loc.official || !loc.message) return null
  return (
    <div className="update-banner warn" role="alert" data-testid="app-location-banner">
      <span>{loc.message}</span>
      {loc.installedPath ? (
        <span className="update-banner-actions">
          <button type="button" className="btn small primary" onClick={() => void switchTo()}>
            切换到已安装版本
          </button>
        </span>
      ) : null}
    </div>
  )
}
