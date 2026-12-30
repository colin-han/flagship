import { useEffect, useRef, useState } from 'react'
import type { AppMergeLog } from '@shared/appMerge'
import { errMsg } from '../newProjectLogic'

const LOG_REFRESH_MS = 2000

/** 正在执行的（或最近一次）命令输出；step 变化时立即刷新。 */
export function CommandLog({ load, running, step, testId }: { load: () => Promise<AppMergeLog | null>; running: boolean; step: string; testId: string }): React.JSX.Element | null {
  const [log, setLog] = useState<AppMergeLog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pre = useRef<HTMLPreElement>(null)
  /** 停在末尾时跟随新输出；往上翻看时不动 */
  const follow = useRef(true)

  useEffect(() => {
    let alive = true
    const refresh = (): void => {
      load().then((l) => alive && setLog(l)).catch((e: unknown) => alive && setError(errMsg(e)))
    }
    refresh()
    const timer = running ? setInterval(refresh, LOG_REFRESH_MS) : undefined
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [load, running, step])

  useEffect(() => {
    if (pre.current && follow.current) pre.current.scrollTop = pre.current.scrollHeight
  }, [log])

  if (error) return <div className="form-error">{error}</div>
  if (!log) return null
  return (
    <>
      <h4>{running ? '命令输出' : `最近一次的命令输出（${log.title}）`}</h4>
      <pre
        ref={pre}
        className="app-merge-log mono"
        data-testid={testId}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
        }}
      >
        {log.truncated ? '（前面的输出已省略）\n' : ''}
        {log.text || '（还没有输出）'}
      </pre>
    </>
  )
}
