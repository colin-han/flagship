import { useEffect, useState } from 'react'
import { gateNotice } from '@shared/restartGate'
import { useStore } from '../store'
import { describeBlocker } from '../updateLogic'

/**
 * 窗口右上角的重启提示（每个窗口都显示，fixed 定位，不遮挡输入框）：
 * blocked：新版本已就绪，列出本窗口里造成阻塞的输入框（可点击定位）；countdown：秒数递减 + 立即重启。
 * 用户继续输入时 main 会把状态切回 blocked，不需要“取消”按钮。
 */
export function RestartNotice(): React.JSX.Element | null {
  const view = useStore((s) => s.restartGate)
  const blockers = useStore((s) => s.restartBlockers)
  const relaunch = useStore((s) => s.relaunchApp)
  const select = useStore((s) => s.select)
  const openDetail = useStore((s) => s.openDetail)
  const [now, setNow] = useState(() => Date.now())
  const counting = view.gate.kind === 'countdown'
  useEffect(() => {
    if (!counting) return
    // 立即校准一次（异步，避免在 effect 里同步 setState），之后每 250ms 刷新。
    const first = setTimeout(() => setNow(Date.now()), 0)
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [counting])

  const notice = gateNotice(view, now)
  if (!notice) return null
  const items = view.gate.kind === 'blocked' ? [...blockers].map((key) => ({ key, ...describeBlocker(key) })) : []
  return (
    <div className="restart-notice" role="status" data-testid="restart-notice">
      <div>{notice.text}</div>
      {items.length > 0 ? (
        <ul>
          {items.map((i) => (
            <li key={i.key}>
              {i.target ? (
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    if (i.target?.kind === 'main') select('main')
                    else if (i.target) openDetail(i.target.ref)
                  }}
                >
                  {i.label}
                </button>
              ) : (
                i.label
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {notice.countdown ? (
        <button type="button" className="btn small primary" onClick={() => void relaunch()}>
          立即重启
        </button>
      ) : null}
    </div>
  )
}
