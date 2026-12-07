import { JevError, type JevClient, type RouteContext } from './jevRouter'
import type { EvalSample } from './jevSamples'
import type { EvalResult } from './jevStats'

export const EVAL_CONCURRENCY = 4

export interface RunEvalOptions {
  client: JevClient
  samples: readonly EvalSample[]
  /** 会话名单与看板（对所有样本相同）；recent 取自样本自身 */
  context: Pick<RouteContext, 'roster' | 'board'>
  signal?: AbortSignal
  onProgress?: (done: number, total: number) => void
  /** 单调时钟（毫秒），测量延迟；测试注入 */
  now: () => number
  concurrency?: number
}

export interface RunEvalOutput {
  results: EvalResult[]
  cancelled: boolean
  /** 鉴权失败（401 / 403）：整个评测中止，不再继续请求 */
  authFailed: boolean
}

/**
 * 跑评测：带明确标记的样本不调用 Jev（只计数）；其余并发 ≤4 调用 Jev。
 * 401 / 403 立即中止全部（key 错误，继续只会浪费请求）；其他单条错误记入该样本的 error，继续跑。
 */
export async function runEval(opts: RunEvalOptions): Promise<RunEvalOutput> {
  const { samples, client, context, signal, onProgress, now } = opts
  const limit = Math.max(1, Math.min(opts.concurrency ?? EVAL_CONCURRENCY, EVAL_CONCURRENCY))
  const results: Array<EvalResult | undefined> = new Array<EvalResult | undefined>(samples.length).fill(undefined)
  let next = 0
  let done = 0
  let authFailed = false
  const stop = (): boolean => authFailed || signal?.aborted === true
  const finish = (i: number, r: EvalResult): void => {
    results[i] = r
    done += 1
    onProgress?.(done, samples.length)
  }
  const worker = async (): Promise<void> => {
    while (!stop()) {
      const i = next++
      if (i >= samples.length) return
      const sample = samples[i]
      if (sample.explicit) {
        finish(i, { sample })
        continue
      }
      const t0 = now()
      try {
        const answer = await client.route({ text: sample.text }, { ...context, recent: sample.recent }, signal)
        finish(i, { sample, answer, latencyMs: now() - t0 })
      } catch (err) {
        if (signal?.aborted) return
        if (err instanceof JevError && (err.status === 401 || err.status === 403)) authFailed = true
        finish(i, { sample, error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  return { results: results.filter((r): r is EvalResult => r !== undefined), cancelled: signal?.aborted === true, authFailed }
}
