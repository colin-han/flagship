/**
 * 运行状态记录（TK-558）：`<项目数据目录>/run-log.jsonl`，只追加。
 * 记两类现有事件流里没有的东西：消息送达会话的时间、会话忙闲切换。历史数据没有，页面上写「无记录」。
 */
import { appendFile, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionRuntime } from '../../shared/types'
import type { BusyRecord } from './aggregate'
import type { Delivery } from './messages'

export const runLogFile = (projectDir: string): string => join(projectDir, 'run-log.jsonl')

type Line = ({ type: 'delivery' } & Delivery) | ({ type: 'busy' } & BusyRecord)

/** 只记会算进响应时间的送达。 */
const MESSAGE_KEY = /^(input:\d+|discussion-reply:D-\d+:\d+|task-comment:TK-\d+:\d+)$/

export class RunLogWriter {
  private readonly busy = new Map<string, boolean>()
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now
  ) {}

  private append(line: Line): Promise<void> {
    this.chain = this.chain
      .then(async () => {
        await mkdir(this.dir, { recursive: true })
        await appendFile(runLogFile(this.dir), `${JSON.stringify(line)}\n`, 'utf8')
      })
      .catch((e: unknown) => console.error('[运行状态] 写记录失败：', e instanceof Error ? e.message : String(e)))
    return this.chain
  }

  /** 项目启动时调用：此前没闭合的忙碌区间作废。 */
  start(version?: string): Promise<void> {
    this.busy.clear()
    return this.append({ type: 'busy', at: this.now(), start: true, ...(version ? { version } : {}) })
  }

  /** 会话列表变化时调用：只在忙闲切换时写一行。 */
  sessions(list: ReadonlyArray<Pick<SessionRuntime, 'name' | 'status'>>): Promise<void> {
    for (const s of list) {
      const busy = s.status === 'busy'
      if ((this.busy.get(s.name) ?? false) === busy) continue
      this.busy.set(s.name, busy)
      void this.append({ type: 'busy', at: this.now(), session: s.name, busy })
    }
    return this.chain
  }

  /** 已经开始的写入全部结束（关闭项目时等它，之后才能删目录）。 */
  idle(): Promise<void> {
    return this.chain
  }

  delivered(session: string, key: string): Promise<void> {
    return MESSAGE_KEY.test(key) ? this.append({ type: 'delivery', at: this.now(), key, session }) : this.chain
  }
}

/** 增量读取：记住已读到的位置，只解析新增的行。 */
export class RunLogReader {
  private offset = 0
  readonly deliveries: Delivery[] = []
  readonly busy: BusyRecord[] = []
  private reading: Promise<void> = Promise.resolve()

  constructor(private readonly dir: string) {}

  refresh(): Promise<void> {
    this.reading = this.reading.catch(() => undefined).then(() => this.read())
    return this.reading
  }

  private async read(): Promise<void> {
    let handle
    try {
      handle = await open(runLogFile(this.dir), 'r')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    try {
      const { size } = await handle.stat()
      if (size < this.offset) {
        this.offset = 0
        this.deliveries.length = 0
        this.busy.length = 0
      }
      if (size === this.offset) return
      const buf = Buffer.alloc(size - this.offset)
      const { bytesRead } = await handle.read(buf, 0, buf.length, this.offset)
      // 按换行切分后再解码，半行留到下次
      const chunk = buf.subarray(0, bytesRead)
      const end = chunk.lastIndexOf(0x0a)
      if (end < 0) return
      this.offset += end + 1
      for (const raw of chunk.subarray(0, end).toString('utf8').split('\n')) this.parse(raw)
    } finally {
      await handle.close()
    }
  }

  private parse(raw: string): void {
    if (raw.trim() === '') return
    try {
      const line = JSON.parse(raw) as Line
      if (line.type === 'delivery') this.deliveries.push({ at: line.at, key: line.key, session: line.session })
      else if (line.type === 'busy') this.busy.push(line)
    } catch {
      // 崩溃留下的半行：跳过
    }
  }
}
