import { EventEmitter } from 'node:events'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FlagshipEvent } from '../../shared/types'
import { withLock } from './atomicFile'

type NewEvent = Omit<FlagshipEvent, 'seq' | 'ts'>

/** 追加式事件流（events.jsonl）。只持有专用锁 events.lock，从不获取 board.lock，因此可安全地在看板锁内调用。 */
export class EventLog extends EventEmitter {
  private readonly file: string
  private readonly lockFile: string

  constructor(projectDir: string) {
    super()
    this.file = join(projectDir, 'events.jsonl')
    this.lockFile = join(projectDir, 'events.lock')
  }

  override on(eventName: 'event', listener: (e: FlagshipEvent) => void): this
  override on(eventName: 'listenerError', listener: (err: unknown, e: FlagshipEvent) => void): this
  override on(eventName: string | symbol, listener: (...args: never[]) => void): this {
    return super.on(eventName, listener as (...args: unknown[]) => void)
  }

  async append(e: NewEvent): Promise<FlagshipEvent> {
    await mkdir(join(this.file, '..'), { recursive: true })
    const event = await withLock(this.lockFile, async () => {
      const all = await this.readAll()
      const seq = (all.length > 0 ? all[all.length - 1].seq : 0) + 1
      const full: FlagshipEvent = { seq, ts: new Date().toISOString(), ...e }
      await appendFile(this.file, JSON.stringify(full) + '\n', 'utf8')
      return full
    })
    this.notify(event)
    return event
  }

  /**
   * 事件已落盘，监听器抛错不能让 append 失败（否则调用方重试会产生重复写入）。
   * 逐个调用监听器，错误发到 'listenerError'（main 负责记日志）；无人监听该通道时异步重新抛出，绝不吞掉。
   */
  private notify(event: FlagshipEvent): void {
    for (const listener of this.listeners('event')) {
      try {
        listener(event)
      } catch (err) {
        if (this.listenerCount('listenerError') > 0) this.emit('listenerError', err, event)
        else
          queueMicrotask(() => {
            throw err
          })
      }
    }
  }

  async list(afterSeq = 0): Promise<FlagshipEvent[]> {
    return (await this.readAll()).filter((e) => e.seq > afterSeq)
  }

  private async readAll(): Promise<FlagshipEvent[]> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    return text
      .split('\n')
      .map((line, i) => ({ line, no: i + 1 }))
      .filter(({ line }) => line.trim() !== '')
      .map(({ line, no }) => {
        try {
          return JSON.parse(line) as FlagshipEvent
        } catch (err) {
          throw new Error(`事件日志 ${this.file} 第 ${no} 行损坏，无法解析：${(err as Error).message}`, { cause: err })
        }
      })
  }
}
