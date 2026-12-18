/** 语法着色的 Web Worker 入口（本机看板 TK-38）：着色在后台线程做，1MB 级文件不阻塞界面输入。 */
import { highlightLinesSafe } from './codeHighlight'

interface Req {
  id: number
  code: string
  language: string
}

self.onmessage = (e: MessageEvent<Req>): void => {
  const { id, code, language } = e.data
  self.postMessage({ id, lines: highlightLinesSafe(code, language) })
}
