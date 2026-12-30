import type { AppMergeCurrent } from '@shared/appMerge'
import { progressAt, progressText } from '@shared/appMergeProgress'
import { useNow } from '../useNow'

const TICK_MS = 1000

/** 合并 / 压力段的进度条（TK-596）。主进程只在步骤变化时推预估，这里用本地时钟推进；历史不够时显示不确定进度。 */
export function AppMergeBar({ current, withText }: { current: AppMergeCurrent; withText?: boolean }): React.JSX.Element {
  const tick = useNow(TICK_MS)
  const p = current.progress
  // 步骤刚换时定时器还是旧时间：不早于这一步的开始
  const now = Math.max(tick, p?.current?.startedAt ?? current.startedAt)
  const text = progressText(p, now)
  const percent = p ? Math.floor(progressAt(p, now).ratio * 100) : undefined
  const bar = (
    <div
      className={`app-merge-bar${p ? '' : ' unknown'}`}
      role="progressbar"
      aria-label={{ stress: '压力段进度', sync: '同步进度', merge: '合并进度' }[current.kind]}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={text}
      title={text}
      data-testid="app-merge-bar"
    >
      <div className="app-merge-bar-fill" style={percent === undefined ? undefined : { width: `${percent}%` }} />
    </div>
  )
  if (!withText) return bar
  return (
    <div className="app-merge-progress">
      {bar}
      <div className="hint" data-testid="app-merge-eta">
        {percent === undefined ? text : `${percent}% · ${text}`}
      </div>
    </div>
  )
}
