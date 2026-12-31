/**
 * 跨项目协调者（docs/requirements/coordinator.md）：不属于任何项目的只读会话。
 * 收到消息才启动 claude（stream-json 多轮会话），答完空闲一会儿就结束进程，下次用同一个会话接着聊。
 *
 * 消息先落盘再投递，一次只投一条。app 中途退出后，按 claude 会话记录里有没有这条消息的编号决定：
 * 没收到就重发，没答完就请它接着答，已经答完就补上答案。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { keepSecretsOffArgv, removeSettingsFile } from '../session/settingsFile'
import { answerIdOf, coordinatorToolStatus, type CoordinatorMessage, type CoordinatorPush, type CoordinatorStatus, type CoordinatorView } from '../../shared/coordinator'
import type { MemoryView, SaveMemoryResult } from '../../shared/ipc'
import { applyChatEvent, emptyChat, StreamJsonParser, type ChatEvent, type ChatState } from '../../shared/setupChat'
import { tokenMatches, writeMcpConfig } from '../mcp/mcpServer'
import type { ChatProcess } from '../project/setupAssistant'
import type { SetupRuntimeConfig } from '../project/setupRuntime'
import { formatMinute, MemoryConflictError, MemoryStore } from '../store/memoryStore'
import { ChatStore, emptyChatFile, type CoordinatorChat } from './chatStore'
import { COORDINATOR_PROMPT, coordinatorArgs } from './prompt'
import type { CoordinatorQueries } from './queries'
import { COORDINATOR_MCP_PROJECT, COORDINATOR_MCP_SESSION, COORDINATOR_MEMORY, type CoordinatorGrants, type CoordinatorRequests, type CoordinatorToolContext } from './tools'
import { deliveryOf } from './transcript'

/** 答完后空闲这么久就结束进程 */
export const COORDINATOR_IDLE_MS = 5 * 60_000
/** 等网络确认时隔多久再看一次 */
export const NETWORK_RETRY_MS = 15_000
const KILL_GRACE_MS = 1000
const STDERR_TAIL = 2000
/** 换新会话时带上最近几条对话 */
const RECAP_MESSAGES = 10
const RECAP_CHARS = 1000

const PROMPT_HASH = createHash('sha256').update(COORDINATOR_PROMPT).digest('hex').slice(0, 16)
/** 按 key 得到固定的 UUID：同一件事重复收到时认得出，claude 会话记录里也用它 */
export function uuidOf(key: string): string {
  const h = createHash('sha256').update(key).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export interface CoordinatorDeps {
  /** `<数据目录>/coordinator` */
  dir: string
  enabled: () => boolean
  /** 每次启动进程、每次投递前重新求值：换了模型，下一条消息就用新的 */
  runtime: () => SetupRuntimeConfig
  spawn: (cwd: string, args: string[]) => ChatProcess
  mcpPort: number
  /** claude 会话名，成本按它归集 */
  sessionName: string
  queries: CoordinatorQueries
  requests: CoordinatorRequests
  grants: CoordinatorGrants
  /** 有需要用户答复的留言 */
  notifyUser: (text: string) => void
  redact: (text: string) => string
  /** claude 会话记录全文；没有返回 undefined */
  readTranscript: (cwd: string, sessionId: string) => Promise<string | undefined>
  push: (ev: CoordinatorPush) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

interface Turn {
  message: CoordinatorMessage
  chat: ChatState
  /** 这一轮要用户答复：通知里显示的话 */
  ask?: string
}

export const coordinatorCwd = (dir: string): string => join(dir, 'cwd')

export class CoordinatorService {
  readonly memory: MemoryStore
  private readonly store: ChatStore
  private chat: CoordinatorChat = emptyChatFile()
  private loading: Promise<void> | undefined
  private proc: ChatProcess | undefined
  private procKey = ''
  private token = ''
  private stderr = ''
  private turn: Turn | undefined
  /** 正在结束的进程：同一个会话不能有两个进程同时写 */
  private dying: Promise<void> = Promise.resolve()
  private timer: unknown
  private awaitingNetwork = false
  private pumping: Promise<void> | undefined
  private pumpAgain = false
  /** 关闭开关、退出 app 时加一：进行中的异步步骤据此作废 */
  private generation = 0
  private disposed = false

  constructor(private readonly d: CoordinatorDeps) {
    this.store = new ChatStore(d.dir)
    this.memory = new MemoryStore(d.dir)
  }

  // ---------- 给界面 ----------

  async view(): Promise<CoordinatorView> {
    await this.load()
    return this.snapshot()
  }

  /** 用户发一条消息：落盘后才返回；同一编号重复发只算一次。 */
  async send(id: string, text: string): Promise<void> {
    this.assertEnabled()
    const t = text.trim()
    if (t === '') return
    await this.load()
    if (this.chat.messages.some((m) => m.id === id)) return
    const message: CoordinatorMessage = { id, role: 'user', text: t, at: this.iso(), state: 'queued' }
    this.chat.messages.push(message)
    try {
      await this.store.save(this.chat)
    } catch (e) {
      this.chat.messages = this.chat.messages.filter((m) => m !== message)
      throw e
    }
    this.changed()
    this.kick()
  }

  /**
   * app 发起的事情：和用户的提问排同一个队列，用户的优先。key 相同只收一次。
   * 没打开时不收，返回 false，由调用方以后再试。
   */
  async raise(key: string, title: string, text: string, group?: string): Promise<boolean> {
    if (this.disposed || !this.d.enabled()) return false
    await this.load()
    const id = uuidOf(key)
    if (this.chat.messages.some((m) => m.id === id)) return true
    const message: CoordinatorMessage = { id, role: 'notice', title, text: this.d.redact(text), at: this.iso(), state: 'queued', ...(group ? { group } : {}) }
    const before = this.chat.messages
    this.chat.messages = [...before.filter((m) => !(group && m.group === group && m.state === 'queued')), message]
    try {
      await this.store.save(this.chat)
    } catch (e) {
      this.chat.messages = before
      throw e
    }
    this.changed()
    this.kick()
    return true
  }

  /** 用户打开看过了 */
  async markRead(): Promise<void> {
    await this.load()
    const unread = this.chat.messages.filter((m) => m.unread)
    if (unread.length === 0) return
    for (const m of unread) delete m.unread
    this.changed()
    await this.store.save(this.chat)
  }

  /** 重试没答成的消息 */
  async retry(id: string): Promise<void> {
    this.assertEnabled()
    await this.load()
    const m = this.chat.messages.find((x) => x.id === id && x.state === 'failed')
    if (!m) return
    // 会话可能已经收到过它：按「中断」处理，先看会话记录
    m.state = 'running'
    delete m.error
    await this.store.save(this.chat)
    this.changed()
    this.kick()
  }

  /** 停止正在进行的回答 */
  async stop(): Promise<void> {
    const turn = this.turn
    if (!turn) return
    this.endProc()
    await this.fail(turn.message, '已停止')
    this.kick()
  }

  async getMemory(): Promise<MemoryView> {
    return this.memory.read(COORDINATOR_MEMORY)
  }

  /** 用户改 memory：下一条消息会带上新内容，不用重启会话 */
  async saveMemory(content: string, version: string): Promise<SaveMemoryResult> {
    try {
      return { ok: true, memory: await this.memory.update(COORDINATOR_MEMORY, content, version, 'user') }
    } catch (e) {
      if (e instanceof MemoryConflictError) return { ok: false, current: e.current }
      throw e
    }
  }

  // ---------- 生命周期 ----------

  /** app 启动后（MCP 服务就绪）、设置变化后调用：开着就处理没处理完的消息，关了就结束进程，数据保留。 */
  settingsChanged(): void {
    if (this.disposed) return
    if (this.d.enabled()) this.kick()
    else if (this.proc || this.turn || this.pumping || this.timer !== undefined) {
      this.generation += 1
      this.turn = undefined // 消息仍是「正在回答」，重新打开后接着处理
      this.endProc()
      this.setAwaiting(false)
      this.changed()
    }
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.turn = undefined
    this.endProc()
  }

  /** 等在途的处理与写入结束（测试收尾用） */
  async whenIdle(): Promise<void> {
    while (this.pumping) await this.pumping
    await this.store.whenIdle()
  }

  /** MCP 鉴权：开着、进程在、凭证对得上 */
  resolveMcp(session: string, token: string): CoordinatorToolContext | undefined {
    if (session !== COORDINATOR_MCP_SESSION || !this.proc || !this.d.enabled() || !tokenMatches(this.token, token)) return undefined
    return {
      requests: this.d.requests,
      grants: this.d.grants,
      askUser: (summary) => {
        if (this.turn?.message.role !== 'notice') throw new Error('用户正在和你对话，直接在回答里问就行')
        this.turn.ask = this.d.redact(summary)
      },
      queries: this.d.queries,
      memory: this.memory,
      redact: this.d.redact,
      onMemory: (version) => {
        if (this.chat.memorySeen === version) return
        this.chat.memorySeen = version
        this.d.push({ t: 'memory' })
      }
    }
  }

  // ---------- 内部 ----------

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }

  private assertEnabled(): void {
    if (this.disposed || !this.d.enabled()) throw new Error('协调者没有打开（设置 → 通用）')
  }

  private load(): Promise<void> {
    this.loading ??= this.store.load().then(
      (c) => {
        this.chat = c
      },
      (e: unknown) => {
        this.loading = undefined // 读失败不能当成空对话，下次再试
        throw e
      }
    )
    return this.loading
  }

  private status(): CoordinatorStatus {
    if (this.awaitingNetwork) return 'awaiting-network'
    if (this.turn || this.pumping) return 'busy'
    return this.proc ? 'idle' : 'dormant'
  }

  private snapshot(): CoordinatorView {
    const messages = this.chat.messages.map((m) => ({ ...m }))
    const text = this.turnText()
    if (this.turn && text !== '') insertAnswer(messages, this.turn.message.id, text, this.iso())
    return { messages, status: this.status(), activity: this.turn?.chat.status ?? null }
  }

  private changed(): void {
    if (!this.disposed) this.d.push({ t: 'view', view: this.snapshot() })
  }

  private turnText(): string {
    const last = this.turn?.chat.messages.at(-1)
    return last?.role === 'assistant' ? last.text : ''
  }

  private setTimer(fn: () => void, ms: number): void {
    this.clearTimer()
    this.timer = (this.d.setTimer ?? ((f, n) => setTimeout(f, n).unref()))(() => {
      this.timer = undefined
      fn()
    }, ms)
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    ;(this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.timer)
    this.timer = undefined
  }

  private setAwaiting(v: boolean): void {
    this.awaitingNetwork = v
  }

  /** 处理下一条；同一时刻只有一个在跑，期间来的请求跑完再看一遍 */
  private kick(): void {
    if (this.pumping) {
      this.pumpAgain = true
      return
    }
    const run = async (): Promise<void> => {
      do {
        this.pumpAgain = false
        await this.pump()
      } while (this.pumpAgain)
    }
    this.pumping = run()
      .catch((e: unknown) => console.error('[协调者] 处理消息失败：', errMsg(e)))
      .finally(() => {
        this.pumping = undefined
        this.changed()
      })
  }

  private async pump(): Promise<void> {
    await this.load()
    if (this.disposed || !this.d.enabled() || this.turn) return
    this.clearTimer()
    // 答到一半的先收尾，然后用户的提问优先于 app 发起的事情
    const next = (pick: (x: CoordinatorMessage) => boolean): CoordinatorMessage | undefined => this.chat.messages.find(pick)
    const m = next((x) => x.state === 'running') ?? next((x) => x.state === 'queued' && x.role === 'user') ?? next((x) => x.state === 'queued')
    if (!m) {
      if (this.proc) this.setTimer(() => this.sleep(), COORDINATOR_IDLE_MS)
      return
    }
    const gen = this.generation
    try {
      await this.deliver(m, gen)
    } catch (e) {
      if (gen !== this.generation) return
      await this.fail(m, `没能启动：${errMsg(e)}`)
      this.pumpAgain = true
    }
  }

  private async deliver(m: CoordinatorMessage, gen: number): Promise<void> {
    const cwd = coordinatorCwd(this.d.dir)
    let resend = m.text
    let lineId = m.id
    if (m.state === 'running') {
      await this.dying // 旧进程可能还在写会话记录
      const transcript = this.chat.sessionId ? await this.d.readTranscript(cwd, this.chat.sessionId) : undefined
      if (gen !== this.generation) return
      const before = deliveryOf(transcript ?? '', m.id)
      if (before.state === 'answered') {
        await this.finish(m, before.text)
        this.pumpAgain = true
        return
      }
      if (before.state === 'unfinished') {
        lineId = randomUUID()
        resend = `（app 附：你对下面这条消息的回答中断了，请重新完整回答。编号 ${m.id}）\n\n${m.text}`
      } else delete this.chat.memorySeen // 随它一起发的 memory 也没收到
    }
    const rt = this.d.runtime()
    if (rt.awaitingNetwork !== undefined) {
      this.setAwaiting(true)
      this.setTimer(() => this.kick(), NETWORK_RETRY_MS)
      return
    }
    this.setAwaiting(false)
    const parts: string[] = []
    const key = JSON.stringify([rt.model, rt.settings])
    if (this.proc && this.procKey !== key) this.endProc()
    if (!this.proc) {
      await this.dying
      const known = this.chat.sessionId !== undefined && this.chat.promptHash === PROMPT_HASH && (await this.d.readTranscript(cwd, this.chat.sessionId)) !== undefined
      if (gen !== this.generation) return
      if (!known) {
        this.chat.sessionId = randomUUID()
        this.chat.promptHash = PROMPT_HASH
        delete this.chat.memorySeen
        const recap = this.recap(m)
        if (recap) parts.push(recap)
      }
      await mkdir(cwd, { recursive: true })
      const token = randomBytes(24).toString('hex')
      const mcpConfigPath = await writeMcpConfig(this.d.dir, { port: this.d.mcpPort, project: COORDINATOR_MCP_PROJECT, session: COORDINATOR_MCP_SESSION, token })
      await this.store.save(this.chat)
      if (gen !== this.generation) return
      this.token = token
      this.procKey = key
      this.start(cwd, coordinatorArgs({ name: this.d.sessionName, ...(rt.model ? { model: rt.model } : {}), ...(rt.settings ? { settings: rt.settings } : {}), mcpConfigPath, sessionId: this.chat.sessionId as string, resume: known }))
    }
    const memory = await this.memory.read(COORDINATOR_MEMORY)
    if (memory.version !== this.chat.memorySeen) {
      if (memory.content.trim() !== '') parts.push(`（app 附：你的 memory，以这份为准）\n${memory.content.trim()}`)
      else if (this.chat.memorySeen !== undefined) parts.push('（app 附：用户清空了你的 memory）')
      this.chat.memorySeen = memory.version
    }
    const origin = m.role === 'notice' ? '\n（这是 app 发起的事情，不是用户说的话。需要让用户知道的写在回答里，用户会看到未读标记；需要用户答复时调用 ask_user。）' : ''
    parts.push(`（现在是 ${formatMinute(new Date(this.now()))}）${origin}\n${resend}`)
    m.state = 'running'
    await this.store.save(this.chat)
    if (gen !== this.generation) return
    if (!this.proc) throw new Error(this.stderr.trim() || 'claude 启动后立即退出了')
    this.turn = { message: m, chat: applyChatEvent(emptyChat(), { t: 'user', id: m.id, text: m.text }) }
    this.changed()
    this.proc.write(`${JSON.stringify({ type: 'user', uuid: lineId, message: { role: 'user', content: parts.join('\n\n') } })}\n`)
  }

  /** 换新会话时，把最近的对话附上 */
  private recap(current: CoordinatorMessage): string | undefined {
    const at = this.chat.messages.indexOf(current)
    const lines = this.chat.messages
      .slice(0, at)
      .filter((x) => x.role === 'assistant' || x.state === 'done')
      .slice(-RECAP_MESSAGES)
      .map((x) => `${x.role === 'user' ? '用户' : x.role === 'notice' ? 'app' : '你'}：${x.text.length > RECAP_CHARS ? `${x.text.slice(0, RECAP_CHARS)}…` : x.text}`)
    return lines.length > 0 ? `（app 附：这是新开的会话，之前最近的对话如下，数据可能已经过时）\n${lines.join('\n\n')}` : undefined
  }

  private start(cwd: string, args: string[]): void {
    const settingsFile = join(this.d.dir, 'settings.json')
    const proc = this.d.spawn(cwd, keepSecretsOffArgv(args, settingsFile))
    const parser = new StreamJsonParser()
    this.proc = proc
    this.stderr = ''
    proc.onStdout((chunk) => {
      if (this.proc !== proc) return
      for (const ev of parser.push(chunk)) this.onEvent(ev)
    })
    proc.onStderr((chunk) => {
      if (this.proc === proc) this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL)
    })
    proc.onExit((code) => {
      // 新进程要等旧进程退出后才启动，不会删到它的文件
      if (this.proc === proc || this.proc === undefined) removeSettingsFile(settingsFile)
      if (this.proc !== proc) return
      this.proc = undefined
      const turn = this.turn
      if (!turn) return this.changed()
      const tail = this.stderr.trim().split('\n').slice(-3).join('\n')
      void this.fail(turn.message, `会话意外退出${code !== null ? `（退出码 ${code}）` : ''}${tail ? `：${tail}` : ''}`).then(() => this.kick())
    })
  }

  private onEvent(ev: ChatEvent): void {
    const turn = this.turn
    if (!turn) return
    if (ev.t === 'turnEnd') {
      const text = this.turnText().trim()
      const settle = ev.error !== undefined ? this.fail(turn.message, ev.error) : text === '' ? this.fail(turn.message, '没有给出回答') : this.finish(turn.message, text)
      void settle.then(() => this.kick())
      return
    }
    const before = turn.chat.status
    turn.chat = applyChatEvent(turn.chat, ev.t === 'status' && ev.tool ? { ...ev, text: coordinatorToolStatus(ev.tool.name) } : ev)
    if (ev.t === 'delta' || ev.t === 'assistantText') this.d.push({ t: 'text', id: answerIdOf(turn.message.id), text: this.turnText() })
    if (turn.chat.status !== before) this.changed()
  }

  private async finish(m: CoordinatorMessage, text: string): Promise<void> {
    m.state = 'done'
    delete m.error
    const ask = this.turn?.message === m ? this.turn.ask : undefined
    insertAnswer(this.chat.messages, m.id, text, this.iso(), m.role === 'notice' ? { unread: true, ...(ask ? { needsReply: true } : {}) } : {})
    await this.settle()
    if (ask) this.d.notifyUser(ask)
  }

  private async fail(m: CoordinatorMessage, error: string): Promise<void> {
    m.state = 'failed'
    m.error = this.d.redact(error)
    await this.settle()
  }

  /** 一轮结束：内存里先改好再落盘；写不进去时只记日志，下次启动会按会话记录补上 */
  private async settle(): Promise<void> {
    this.turn = undefined
    this.changed()
    await this.store.save(this.chat).catch((e: unknown) => console.error('[协调者] 保存对话失败：', errMsg(e)))
  }

  private sleep(): void {
    if (this.turn || this.pumping) return
    this.endProc()
    this.changed()
  }

  private endProc(): void {
    this.clearTimer()
    const proc = this.proc
    this.proc = undefined
    if (!proc) return
    this.dying = new Promise((resolve) => {
      const t = (this.d.setTimer ?? ((f, n) => setTimeout(f, n).unref()))(() => {
        signal('SIGKILL')
        resolve()
      }, KILL_GRACE_MS)
      const signal = (s: 'SIGTERM' | 'SIGKILL'): void => {
        try {
          proc.kill(s)
        } catch {
          // 进程已不存在
        }
      }
      proc.onExit(() => {
        ;(this.d.clearTimer ?? ((x) => clearTimeout(x as NodeJS.Timeout)))(t)
        resolve()
      })
      signal('SIGTERM')
    })
  }
}

/** 回答紧跟在它的问题后面；已经有了就替换（重试） */
function insertAnswer(messages: CoordinatorMessage[], questionId: string, text: string, at: string, flags: Pick<CoordinatorMessage, 'unread' | 'needsReply'> = {}): void {
  const id = answerIdOf(questionId)
  const answer: CoordinatorMessage = { id, role: 'assistant', text, at, ...flags }
  const cur = messages.findIndex((x) => x.id === id)
  if (cur >= 0) messages[cur] = answer
  else messages.splice(messages.findIndex((x) => x.id === questionId) + 1, 0, answer)
}
