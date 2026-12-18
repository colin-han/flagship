/**
 * 语法着色的客户端（本机看板 TK-38）：着色请求发给共享的 Web Worker（后台线程，切文件 / 输入不卡），
 * 测试环境（没有 Worker）与 Worker 初始化失败时回退为同步着色（highlightLinesSafe）。
 */
import { highlightLinesSafe, type CodeToken } from './codeHighlight'

export type { CodeToken }

let worker: Worker | undefined
let seq = 0
const pending = new Map<number, (lines: CodeToken[][] | undefined) => void>()

const ensureWorker = (): Worker | undefined => {
  if (worker !== undefined) return worker
  if (typeof Worker === 'undefined') return undefined
  try {
    const w = new Worker(new URL('./codeHighlightWorker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e: MessageEvent<{ id: number; lines: CodeToken[][] | undefined }>) => {
      const resolve = pending.get(e.data.id)
      if (resolve !== undefined) {
        pending.delete(e.data.id)
        resolve(e.data.lines)
      }
    }
    worker = w
    return w
  } catch {
    return undefined // Worker 起不来：一直走同步回退
  }
}

/** 着色一段代码；语言认不出 / Worker 异常返回 undefined（纯文本显示）。同一时刻只有最后一次请求的结果会被采用（调用方以 cancelled 守护）。 */
export function requestHighlight(code: string, language: string): Promise<CodeToken[][] | undefined> {
  const w = ensureWorker()
  if (w === undefined) return Promise.resolve(highlightLinesSafe(code, language))
  const id = ++seq
  return new Promise((resolve) => {
    pending.set(id, resolve)
    w.postMessage({ id, code, language })
  })
}
