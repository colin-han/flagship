import { useState } from 'react'
import type { ReleaseLevel } from '@shared/ipc'
import { releaseHint } from '@shared/fullTest'
import { useFullTest } from '../fullTestStore'
import { useStore } from '../store'
import { DEFAULT_LEVEL, describeRelease, RELEASE_LEVELS, type ReleaseAction } from '../releaseLogic'

const LABEL: Record<ReleaseAction, string> = { view: '查看', release: '发布', retry: '重试', dismiss: '知道了' }

/** 主入口顶部横幅：develop 有未发布的提交时提示，一键发布（D-2）。 */
export function ReleaseBanner(): React.JSX.Element | null {
  const state = useStore((s) => s.releaseState)
  const startRelease = useStore((s) => s.startRelease)
  const dismiss = useStore((s) => s.dismissRelease)
  const [level, setLevel] = useState<ReleaseLevel>(DEFAULT_LEVEL)
  const [commits, setCommits] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fullTest = useFullTest((s) => s.view)
  const info = describeRelease(state)
  if (!info) return null

  const hint = info.levelPicker ? releaseHint(fullTest) : undefined
  const testFirst = (): void => {
    window.flagship.fullTestStart().then(() => setError(null), (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  const view = (): void => {
    if (commits !== null) {
      setCommits(null)
      return
    }
    window.flagship
      .listUnreleased()
      .then((list) => {
        setError(null)
        setCommits(list)
      })
      .catch((e: unknown) => setError(`加载待发布内容失败：${e instanceof Error ? e.message : String(e)}`))
  }
  const run: Record<ReleaseAction, () => void> = {
    view,
    release: () => void startRelease(level),
    retry: () => void startRelease(level),
    dismiss: () => void dismiss()
  }
  return (
    <div className={`release-banner${info.tone === 'error' ? ' failed' : ''}`} role="status" data-testid="release-banner">
      <div className="release-banner-row">
        <span>
          {info.text}
          {info.logFile ? (
            <>
              {' '}
              日志：<span className="mono">{info.logFile}</span>
            </>
          ) : null}
          {hint !== undefined ? <span data-testid="release-full-test"> {hint}。</span> : null}
        </span>
        <span className="update-banner-actions">
          {hint !== undefined && !fullTest?.current && fullTest?.mergedSincePass !== 0 ? (
            <button type="button" className="btn small" onClick={testFirst} data-testid="release-test-first">
              先跑一次全量
            </button>
          ) : null}
          {info.levelPicker ? (
            <select className="ui-select" value={level} onChange={(e) => setLevel(e.target.value as ReleaseLevel)} aria-label="版本级别">
              {RELEASE_LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          ) : null}
          {info.actions.map((a) => (
            <button key={a} type="button" className={`btn small${a === 'release' ? ' primary' : ''}`} onClick={run[a]}>
              {LABEL[a]}
            </button>
          ))}
        </span>
      </div>
      {error ? <div className="composer-error">{error}</div> : null}
      {commits !== null ? (
        <ul className="release-commits">
          {commits.length === 0 ? <li>（没有待发布的提交）</li> : commits.map((c) => <li key={c} className="mono">{c}</li>)}
        </ul>
      ) : null}
    </div>
  )
}
