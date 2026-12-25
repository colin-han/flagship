import { stat } from 'node:fs/promises'
import { readNewLines } from '../cost/transcriptReader'
import type { NewItem, TimelineDb } from '../store/timeline/timelineDb'
import { triggerOf } from './timelineLinks'

/**
 * agent 之间的消息（docs/requirements/unified-timeline.md §7）：app 拦截不到 SendMessage，只能从发送方的会话记录里读。
 * 只记发送成功、收件人是本项目会话的；从升级后开始，不补以前的。
 */

export interface SentMessage {
  /** 工具调用的编号：恢复会话时旧内容会复制到新文件，编号不变，据此去重 */
  id: string
  to: string
  text: string
  /** 发出的时间（ISO） */
  at: string
}

interface Block {
  type?: unknown
  id?: unknown
  name?: unknown
  input?: { to?: unknown; message?: unknown } | null
  tool_use_id?: unknown
  is_error?: unknown
}

const blocksOf = (rec: { message?: { content?: unknown } }): Block[] => (Array.isArray(rec.message?.content) ? (rec.message.content as unknown[]).filter((b): b is Block => typeof b === 'object' && b !== null) : [])

/** 逐行解析：发送动作和它的结果是两行，看到成功的结果才算发出。 */
export class SentMessageParser {
  private readonly waiting = new Map<string, SentMessage>()

  /** 还没等到结果的发送 */
  get pending(): number {
    return this.waiting.size
  }

  push(line: string): SentMessage | undefined {
    if (!line.includes('SendMessage') && !(this.waiting.size > 0 && line.includes('tool_result'))) return undefined
    let rec: { type?: unknown; isSidechain?: unknown; timestamp?: unknown; toolUseResult?: unknown; message?: { content?: unknown } } | null
    try {
      rec = JSON.parse(line) as typeof rec
    } catch {
      return undefined
    }
    if (!rec || rec.isSidechain === true) return undefined
    if (rec.type === 'assistant') {
      for (const b of blocksOf(rec)) {
        if (b.type !== 'tool_use' || b.name !== 'SendMessage' || typeof b.id !== 'string') continue
        const { to, message } = b.input ?? {}
        if (typeof to === 'string' && typeof message === 'string' && typeof rec.timestamp === 'string') this.waiting.set(b.id, { id: b.id, to, text: message, at: rec.timestamp })
      }
      return undefined
    }
    if (rec.type !== 'user') return undefined
    for (const b of blocksOf(rec)) {
      const sent = b.type === 'tool_result' && typeof b.tool_use_id === 'string' ? this.waiting.get(b.tool_use_id) : undefined
      if (!sent) continue
      this.waiting.delete(sent.id)
      const r = rec.toolUseResult as { success?: unknown } | null | undefined
      if (b.is_error !== true && typeof r === 'object' && r !== null && r.success === true) return sent
    }
    return undefined
  }
}

export interface TranscriptRef {
  session: string
  sessionId: string
  cwd: string
}

export interface AgentMessageDeps {
  timeline: () => TimelineDb | undefined
  commit: (items: readonly NewItem[]) => Promise<unknown>
  /** 本项目各会话要读的记录：正在用的，以及升级后才被取代的 */
  transcripts: (since: string) => Promise<TranscriptRef[]>
  locate: (cwd: string, sessionId: string) => Promise<string | undefined>
  /** 本项目现有的会话名 */
  sessions: () => ReadonlySet<string>
  /** 编号、显示名、角色名 → 会话名；不是本项目的返回 undefined */
  resolve?: (to: string) => string | undefined
  now: () => number
  log: (msg: string) => void
}

/** 没找到记录文件的，隔这么久再找：每次都要查遍全部项目目录 */
const RETRY_MISSING_MS = 30_000
const SINCE = 'agent-messages:since'
/** 升级后出现过的本项目会话，包括后来移除的：读到记录时收件人可能已经不在了 */
const NAMES = 'agent-messages:sessions'
const offsetKey = (sessionId: string): string => `agent-messages:offset:${sessionId}`

/** 增量读取各会话的记录，写成 agent_message 事件；读到哪里记在数据库里，重启后接着读。 */
export class AgentMessageCollector {
  private running: Promise<void> | undefined
  /** 每个文件读到的位置和解析状态。落盘的位置停在还没等到结果的发送之前 */
  private readonly files = new Map<string, { offset: number; parser: SentMessageParser }>()

  /** 没找到记录文件的会话 → 下次再找的时间 */
  private readonly missing = new Map<string, number>()

  constructor(private readonly d: AgentMessageDeps) {}

  /** 项目启用时调用一次：记下从什么时候开始。 */
  start(): void {
    const db = this.d.timeline()
    if (db && db.getMeta(SINCE) === undefined) db.setMeta(SINCE, new Date(this.d.now()).toISOString())
  }

  /** 同时只跑一次；正在跑时等它结束后再读一遍，保证返回时已读到调用那一刻的内容。 */
  async collect(): Promise<void> {
    while (this.running) await this.running
    this.running = this.run().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async run(): Promise<void> {
    this.start()
    const since = this.d.timeline()?.getMeta(SINCE)
    if (since === undefined) return // 还没有启用数据库的项目不记
    this.rememberSessions()
    for (const t of await this.d.transcripts(since)) {
      try {
        await this.read(t, since)
      } catch (e) {
        this.d.log(`[agent 消息] 读取 ${t.session} 的会话记录失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  private names(): string[] {
    return (JSON.parse(this.d.timeline()?.getMeta(NAMES) ?? '[]') as string[])
  }

  private rememberSessions(): void {
    const old = this.names()
    const all = [...new Set([...old, ...this.d.sessions()])]
    if (all.length > old.length) this.d.timeline()?.setMeta(NAMES, JSON.stringify(all))
  }

  /** 收件人的会话名。写法可能带后缀 `[ref]`，或用了编号、显示名；不是本项目会话的返回 undefined。 */
  private recipient(to: string): string | undefined {
    const known = new Set([...this.names(), ...this.d.sessions()])
    const bare = to.replace(/\s*\[[^\]]*\]\s*$/, '').trim()
    return [to, bare].find((n) => known.has(n)) ?? this.d.resolve?.(bare)
  }

  private async read(t: TranscriptRef, since: string): Promise<void> {
    if (this.d.now() < (this.missing.get(t.sessionId) ?? 0)) return
    const file = await this.d.locate(t.cwd, t.sessionId)
    if (file === undefined) return void this.missing.set(t.sessionId, this.d.now() + RETRY_MISSING_MS)
    this.missing.delete(t.sessionId)
    const saved = Number(this.d.timeline()?.getMeta(offsetKey(t.sessionId)) ?? 0)
    let state = this.files.get(t.sessionId) ?? { offset: saved, parser: new SentMessageParser() }
    const { size } = await stat(file)
    if (size === state.offset) return
    if (size < state.offset) state = { offset: 0, parser: new SentMessageParser() } // 文件被重写：从头读，已记过的由 source_key 挡住
    const { lines, offset } = await readNewLines(file, state.offset)
    const sent = lines.flatMap((l) => state.parser.push(l) ?? [])
    for (const m of sent) {
      const to = m.at >= since ? this.recipient(m.to) : undefined
      if (to !== undefined && to !== t.session) await this.write(t.session, { ...m, to })
    }
    this.files.set(t.sessionId, { offset, parser: state.parser })
    // 先写消息再记位置：中途退出最多重读一遍，不会漏
    if (state.parser.pending === 0) this.d.timeline()?.setMeta(offsetKey(t.sessionId), String(offset))
  }

  private async write(from: string, m: SentMessage): Promise<void> {
    const db = this.d.timeline()
    const sourceKey = `send:${m.id}`
    if (!db || db.hasSource(sourceKey)) return
    const cause = triggerOf(db, from, m.at)
    await this.d.commit([{ event: { actor: from, kind: 'agent_message', text: m.text, to: m.to }, sourceKey, ...(cause !== undefined ? { cause } : {}), delivered: [{ session: m.to, at: m.at }] }])
  }
}
