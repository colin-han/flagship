import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { CoordinatorMessage } from '../../shared/coordinator'
import { writeFileAtomic } from '../store/atomicFile'

/** 对话最多保留这么多条；没处理完的消息总是在最后，不会被裁掉 */
export const MAX_MESSAGES = 1000

export interface CoordinatorChat {
  version: 1
  messages: CoordinatorMessage[]
  /** claude 会话编号：休眠后接着用 */
  sessionId?: string
  /** 会话已经看到的 memory 版本 */
  memorySeen?: string
  /** 会话开始时用的提示词：续上会话时 claude 沿用当时的，提示词改了就要换新会话 */
  promptHash?: string
}

export const emptyChatFile = (): CoordinatorChat => ({ version: 1, messages: [] })

const isMessage = (v: unknown): v is CoordinatorMessage => {
  const m = v as Partial<CoordinatorMessage> | null
  return typeof m === 'object' && m !== null && typeof m.id === 'string' && typeof m.text === 'string' && typeof m.at === 'string' && (m.role === 'user' || m.role === 'assistant' || m.role === 'notice')
}

/** 对话与投递状态：`<目录>/chat.json`，每次整体原子替换，写入按调用顺序进行。 */
export class ChatStore {
  private readonly file: string
  private chain: Promise<unknown> = Promise.resolve()

  constructor(dir: string) {
    this.file = join(dir, 'chat.json')
  }

  /** 文件损坏时改名留底，从空对话开始。 */
  async load(): Promise<CoordinatorChat> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyChatFile()
      throw e
    }
    try {
      const v = JSON.parse(raw) as Partial<CoordinatorChat>
      if (!Array.isArray(v.messages) || !v.messages.every(isMessage)) throw new Error('格式不对')
      return { version: 1, messages: v.messages, ...(typeof v.sessionId === 'string' ? { sessionId: v.sessionId } : {}), ...(typeof v.memorySeen === 'string' ? { memorySeen: v.memorySeen } : {}), ...(typeof v.promptHash === 'string' ? { promptHash: v.promptHash } : {}) }
    } catch (e) {
      const kept = `${this.file}.corrupt-${Date.now()}`
      await rename(this.file, kept)
      console.error(`[协调者] 对话文件损坏，已改名为 ${kept}：`, e instanceof Error ? e.message : String(e))
      return emptyChatFile()
    }
  }

  save(chat: CoordinatorChat): Promise<void> {
    if (chat.messages.length > MAX_MESSAGES) chat.messages.splice(0, chat.messages.length - MAX_MESSAGES)
    const text = `${JSON.stringify(chat, null, 1)}\n`
    const next = this.chain.then(() => writeFileAtomic(this.file, text, { mode: 0o600 }))
    this.chain = next.catch(() => undefined)
    return next
  }

  async whenIdle(): Promise<void> {
    await this.chain
  }
}
