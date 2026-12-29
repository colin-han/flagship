import { EventEmitter } from 'node:events'
import { appendFile, mkdir, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { FollowUpAction } from '../../shared/followUp'
import type { FlagshipEvent } from '../../shared/types'
import { withLock, writeFileAtomic } from './atomicFile'
import { closeTimeline, commitTimeline, timelineOf } from './timeline/timelineStore'
import type { NewEvent, NewItem, TimelineDb } from './timeline/timelineDb'

export type { NewEvent } from './timeline/timelineDb'

/** 增量读取时核对已消费部分结尾的字节数 */
const ANCHOR_BYTES = 64

/**
 * 项目的事件流。存在 `timeline.db` 时读写数据库（TK-559，docs/requirements/unified-timeline.md）；
 * 还没迁移（没打开过的旧项目、迁移失败的项目）时读写原来的 events.jsonl。两种情况下读到的内容相同。
 */
export class EventLog extends EventEmitter {
  private readonly file: EventFile

  constructor(private readonly projectDir: string) {
    super()
    this.file = new EventFile(projectDir)
  }

  /** 写入数据库前补上触发者与答复关系（见 TimelineLinks）；不能抛错 */
  enrich?: (items: readonly NewItem[]) => Promise<readonly NewItem[]>

  /** 已启用数据库时返回它；没有迁移返回 undefined；损坏或不见了抛错。 */
  timeline(): TimelineDb | undefined {
    return timelineOf(this.projectDir)
  }

  override on(eventName: 'event', listener: (e: FlagshipEvent) => void): this
  override on(eventName: 'updated', listener: (e: FlagshipEvent) => void): this
  override on(eventName: 'listenerError', listener: (err: unknown, e: FlagshipEvent) => void): this
  override on(eventName: string | symbol, listener: (...args: never[]) => void): this {
    return super.on(eventName, listener as (...args: unknown[]) => void)
  }

  async append(e: NewEvent, more: Omit<NewItem, 'event' | 'record' | 'sourceKey'> = {}): Promise<FlagshipEvent> {
    const [event] = await this.commit([{ event: e, ...more }])
    return event as FlagshipEvent
  }

  /** 「接着上一条说」的标记（TK-609）。改了时发 'updated'（不是新事件），返回给 agent 的说明。 */
  setFollowUp(seq: number, action: FollowUpAction): string {
    const db = this.timeline()
    if (!db) return '这个项目的时间线还没迁移，followUp 已忽略'
    const { note, event } = db.setFollowUp(seq, action)
    if (event) this.emit('updated', event)
    return note
  }

  /**
   * 写看板文件并记下相应的事件、讨论记录和留言；全部写成后才通知监听器。
   * 数据库：记录与文件要么都生效、要么都不生效（中途退出时下次打开补写文件）。
   * 旧文件：先写看板文件、再逐条追加事件；讨论记录和留言已经在看板文件里，不另外写。
   */
  async commit(items: readonly NewItem[], file?: { path: string; content: string }): Promise<FlagshipEvent[]> {
    const linked = this.timeline() && this.enrich ? await this.enrich(items) : items
    const db = this.timeline()
    if (db) {
      const events = await commitTimeline(this.projectDir, db, linked, file)
      for (const e of events) this.notify(e)
      return events
    }
    if (file) await writeFileAtomic(file.path, file.content)
    const events: FlagshipEvent[] = []
    for (const it of items) {
      if (!it.event) continue
      // 等锁期间可能刚好迁移完：改写数据库，不能再新建 events.jsonl
      const e = (await this.file.append(it.event, () => this.timeline() !== undefined)) ?? ((await commitTimeline(this.projectDir, this.timeline() as TimelineDb, [{ event: it.event }]))[0] as FlagshipEvent)
      events.push(e)
      this.notify(e)
    }
    return events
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
    // 返回副本：调用方改动结果不会污染缓存
    const db = this.timeline()
    if (db) return db.events().filter((e) => e.seq > afterSeq)
    const events = await this.file.list()
    // 读文件期间刚好迁移完、文件已移走
    const now = this.timeline()
    return (now ? now.events() : events).filter((e) => e.seq > afterSeq)
  }

  /** 关闭数据库连接（项目关闭、归档、删除时）；之后再读写会自动重新打开。 */
  close(): void {
    closeTimeline(this.projectDir)
  }
}

/** 追加式事件流（events.jsonl）。只持有专用锁 events.lock，从不获取 board.lock，因此可安全地在看板锁内调用。 */
class EventFile {
  private readonly file: string
  private readonly lockFile: string

  constructor(projectDir: string) {
    this.file = join(projectDir, 'events.jsonl')
    this.lockFile = join(projectDir, 'events.lock')
  }

  /** 拿到锁后 moved() 为真（已经迁移到数据库）时不写，返回 undefined。 */
  async append(e: NewEvent, moved: () => boolean): Promise<FlagshipEvent | undefined> {
    await mkdir(join(this.file, '..'), { recursive: true })
    return withLock(this.lockFile, async () => {
      if (moved()) return undefined
      // 持锁后先按文件现状增量补齐缓存（他人写过则读到新增行），再用缓存里的最后 seq + 1，不整文件读取
      await this.sync()
      const seq = (this.events.length > 0 ? this.events[this.events.length - 1].seq : 0) + 1
      const full: FlagshipEvent = { seq, ts: new Date().toISOString(), ...e }
      // 文件末尾没有换行（崩溃留下 / 外部写入的最后一行）时先补换行，避免新事件拼到它后面
      const line = (this.needsNewline ? '\n' : '') + JSON.stringify(full) + '\n'
      await appendFile(this.file, line, 'utf8')
      // 自己写的内容直接并入缓存，下次 sync 不必重新读它
      this.events.push(full)
      this.offset += Buffer.byteLength(line, 'utf8')
      this.anchor = Buffer.concat([this.anchor, Buffer.from(line, 'utf8')]).subarray(-ANCHOR_BYTES)
      this.lineNo += 1
      this.needsNewline = false
      return full
    })
  }

  /** 返回内部缓存，调用方不能改。 */
  async list(): Promise<readonly FlagshipEvent[]> {
    await this.sync()
    return this.events
  }

  /** 已解析的事件缓存与读取进度（TK-330）：offset 是已消费的字节数（到最后一个换行为止），lineNo 是已消费的行数（含空行，用于损坏行报错）。 */
  private events: FlagshipEvent[] = []
  private offset = 0
  private lineNo = 0
  /** 文件最后一行没有以换行结束（它已解析并计入缓存），下次追加前要先补一个换行 */
  private needsNewline = false
  /** 文件标识（inode）：被替换（如迁移改写）时整文件重读 */
  private ino: number | undefined

  /** 已消费部分的最后一小段字节：增量读取时核对它没变，文件被原地改写（大小不降）也能发现 */
  private anchor: Buffer = Buffer.alloc(0)

  private reset(): void {
    this.anchor = Buffer.alloc(0)
    this.events = []
    this.offset = 0
    this.lineNo = 0
    this.needsNewline = false
  }

  /**
   * 让缓存追上文件现状：文件不存在 / 变短 / 被替换 → 清空缓存并从头读；变长 → 只读 offset 之后新增的部分。
   * 并发调用互相串行（共享缓存）。
   */
  private syncing: Promise<unknown> = Promise.resolve()
  private async sync(): Promise<void> {
    const prev = this.syncing
    let release!: () => void
    this.syncing = new Promise<void>((r) => (release = r))
    await prev
    try {
      await this.syncOnce()
    } finally {
      release()
    }
  }

  private async syncOnce(): Promise<void> {
    let handle
    try {
      handle = await open(this.file, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.reset()
        this.ino = undefined
        return
      }
      throw err
    }
    try {
      const st = await handle.stat()
      if (this.ino !== undefined && (st.ino !== this.ino || st.size < this.offset)) this.reset()
      this.ino = st.ino
      // 从锚点起读：先核对已消费部分的结尾没变，再解析新增部分
      const start = this.offset - this.anchor.length
      const buf = Buffer.alloc(st.size - start)
      let read = 0
      while (read < buf.length) {
        const { bytesRead } = await handle.read(buf, read, buf.length - read, start + read)
        if (bytesRead === 0) break
        read += bytesRead
      }
      if (!buf.subarray(0, this.anchor.length).equals(this.anchor)) {
        // 文件被原地改写：整文件重读
        this.reset()
        await this.syncFresh(handle, st.size)
        return
      }
      const fresh = buf.subarray(this.anchor.length, read)
      this.consume(fresh)
    } finally {
      await handle.close()
    }
  }

  /** 缓存已清空：从头读完整个文件。 */
  private async syncFresh(handle: FileHandle, size: number): Promise<void> {
    const buf = Buffer.alloc(size)
    let read = 0
    while (read < size) {
      const { bytesRead } = await handle.read(buf, read, size - read, read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    this.consume(buf.subarray(0, read))
  }

  /** 解析新增的字节并并入缓存（调用方保证它紧接在已消费部分之后）。 */
  private consume(bytes: Buffer): void {
    const read = bytes.length
    if (read === 0) return
    const text = bytes.toString('utf8')
    const lines = text.split('\n')
    // 最后一段：以换行结束时为空串；否则是没换行结束的最后一行
    const last = lines.pop() ?? ''
    const parsed: FlagshipEvent[] = []
    let no = this.lineNo
    for (const line of lines) {
      no++
      if (line.trim() !== '') parsed.push(this.parseLine(line, no))
    }
    let needsNewline = false
    if (last.trim() !== '') {
      no++
      parsed.push(this.parseLine(last, no)) // 无换行的最后一行：能解析就算一条事件，不能解析按损坏报错（与整文件读取一致）
      needsNewline = true
    }
    this.events.push(...parsed)
    this.offset += read
    this.lineNo = no
    this.needsNewline = needsNewline
    this.anchor = Buffer.concat([this.anchor, bytes]).subarray(-ANCHOR_BYTES)
  }

  private parseLine(line: string, no: number): FlagshipEvent {
    try {
      return JSON.parse(line) as FlagshipEvent
    } catch (err) {
      throw new Error(`事件日志 ${this.file} 第 ${no} 行损坏，无法解析：${(err as Error).message}`, { cause: err })
    }
  }
}
