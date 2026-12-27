import { useEffect, useState } from 'react'
import type { PathResolution } from '@shared/pathInput'
import { errMsg } from './newProjectLogic'

export interface ResolvedInput {
  /** 解析后的绝对路径；还没解析出当前输入、或解析失败时为空串 */
  path: string
  error: string | null
  pending: boolean
}

/** 把路径输入框里的原文交给主进程解析（TK-595）。结果带着它对应的原文，旧输入的结果不会用到新输入上。 */
export function usePathInput(input: string): ResolvedInput {
  const [done, setDone] = useState<{ input: string; result: PathResolution } | null>(null)
  const empty = input.trim() === ''
  useEffect(() => {
    if (empty) return
    let alive = true
    window.flagship
      .resolvePathInput(input)
      .catch((e: unknown): PathResolution => ({ ok: false, error: errMsg(e) }))
      .then((result) => alive && setDone({ input, result }))
    return () => {
      alive = false
    }
  }, [input, empty])
  const result = !empty && done?.input === input ? done.result : null
  return { path: result?.ok ? result.path : '', error: result && !result.ok ? result.error : null, pending: !empty && result === null }
}
