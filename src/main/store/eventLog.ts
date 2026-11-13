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
    this.emit('event', event)
    return event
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
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as FlagshipEvent)
  }
}
