import { isWritableStatus } from '../../shared/sessionState'
import { attachmentSection } from '../../shared/attachments'
import type { Attachment, ConfigTarget, SessionStatus } from '../../shared/types'
import { APP_ACTOR } from '../../shared/actors'
import { inputPrefix } from '../../shared/messagePrefix'

export { APP_ACTOR }

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g

/**
 * 注入前清洗（R7）：换行统一为 \n；删除 \n、\t 以外的 C0 控制字符和 \x7f（含 ESC，防止提前结束粘贴）；
 * 去掉开头空白后若以 / 或 ! 开头则加前缀 `› `（避免被当作斜杠命令或 shell 执行）。
 */
export function sanitizeInput(text: string): string {
  const s = cleanControl(text)
  return /^\s*[/!]/.test(s) ? `› ${s}` : s
}

/** 只做换行统一与控制字符清洗（不加 `› ` 前缀）：用于已带 `[input #n]` 首行的正文——整条注入以 `[` 开头，不会被当作斜杠命令，用户的 `/skill` 请求保持原样让 triage 识别（TK-426）。 */
export function cleanControl(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '')
}

/** INPUT 序列（探针结论）：bracketed paste + 回车提交。 */
export function wrapInput(payload: string): string {
  return `\x1b[200~${payload}\x1b[201~\r`
}

export interface TriageBridgeOptions {
  write: (sessionName: string, text: string) => void
  triageName: string
  getStatus: () => SessionStatus | undefined
  /** triage 终端是否已可输入（PtyHub.isReady）；未就绪时静默保留队列，不算写入失败。 */
  isReady?: () => boolean
  /** 写入失败时回调（该条保留在队首，待下次 flush 重试）；main 负责记录日志与事件。 */
  onError?: (e: unknown) => void
  /** triage 休眠（空闲被守护进程回收）时唤醒它；唤醒后 flush 再次写出（TK-125） */
  wake?: () => void
  /**
   * 没能立即写出的消息落盘（TK-296）：限额 / 休眠 / 离线期间排队的用户输入，app 重启后由 restore 取回、不丢；写出后删除。
   * key 形如 `bridge:<n>`，与收件人是 triage 的 SessionInjector 条目共用同一个存储（以前缀区分）。
   */
  persist?: { add: (e: { key: string; text: string; createdAt: number }) => void; remove: (key: string) => void }
  /** 用户输入写给 triage 之后回调 */
  onWritten?: (seq: number) => void
  now?: () => number
}

/** 落盘条目的 key 前缀（与 SessionInjector 的 enqueueOnce key 区分）。 */
export const BRIDGE_KEY_PREFIX = 'bridge:'
/** 记住"刚写给 triage"的输入这么久（未送达检测据此给它留出转发时间）。 */
const WRITTEN_KEEP_MS = 10 * 60_000
/**
 * triage 冷启动 / 唤醒后，状态刚从 starting 变成 busy 时它还在跑启动提示（自检、恢复会话），终端 TUI 可能尚未真正接收输入：
 * 此时写入的用户输入会被吞掉（没有 routed、triage 回到 idle 后无人处理，TK-517）。
 * 所以冷启动（starting / dormant → busy）后的这段时间里，只有 triage 回到 idle（启动提示处理完）才写出；超过这个上限仍 busy 就照常写出，避免永远排队。
 */
export const STARTUP_HOLD_MAX_MS = 20_000

/** 冷启动保持期（TK-517）：TriageBridge 与直接送达的用户消息（SessionInjector immediate）共用。 */
export class StartupHold {
  private prevStatus: SessionStatus | undefined
  /** 冷启动（starting / dormant → busy）后启动保持期的起点；不在保持期为 undefined。 */
  private since: number | undefined
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly flush: () => void,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * 记录冷启动：状态从 starting / dormant 变成 busy 的时刻起算启动保持期（flush 在每次状态变化与轮询时都会调用，冷启动的 starting → busy 不会漏掉）。
   * 其他状态变化（waiting → busy、app 重启时会话本来就在 busy 等）不触发保持，行为不变。
   */
  observe(status: SessionStatus | undefined): void {
    const prev = this.prevStatus
    this.prevStatus = status
    if (status === 'busy' && (prev === 'starting' || prev === 'dormant')) this.since = this.now()
    else if (status !== 'busy') this.since = undefined
  }

  /** 刚冷启动后仍 busy（启动提示还没处理完）：暂不写出，并在上限到点时再 flush 一次（轮询之外的兜底）。 */
  active(status: SessionStatus | undefined): boolean {
    if (status !== 'busy' || this.since === undefined) return false
    const left = STARTUP_HOLD_MAX_MS - (this.now() - this.since)
    if (left <= 0) return false
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, left + 50)
      this.timer.unref?.()
    }
    return true
  }
}

/**
 * app 唯一的注入点：把用户输入和 app 事件写入 triage 的 PTY。
 * triage 不是 idle/busy（如 waiting 时注入会变成对话框答案、offline 时无处可写）时先入队，
 * 由 main 在会话状态变化时调用 flush() 按序写出。
 */
export class TriageBridge {
  private readonly queue: { text: string; seq?: number; /** 已落盘时的 key */ key?: string }[] = []
  /** 用户输入 seq → 最近一次写给 triage 的时间 */
  private readonly written = new Map<number, number>()
  private counter = 0
  private flushing = false
  private readonly hold: StartupHold

  constructor(private readonly opts: TriageBridgeOptions) {
    this.hold = new StartupHold(() => this.flush(), opts.now)
  }

  /** 排队中还没写出的消息数。 */
  get pending(): number {
    return this.queue.length
  }

  /** 排队中还没写出的用户输入编号（TK-296：未送达检测与界面「排队中」据此判断）。 */
  queuedSeqs(): Set<number> {
    return new Set(this.queue.flatMap((q) => (q.seq === undefined ? [] : [q.seq])))
  }

  /** 取走全部还没写出的条目（含落盘的那份）：停用 triage 时由 app 接手直接送达，返回其中的用户输入编号与正文（TK-555）。 */
  takeQueuedInputs(): { seq: number; text: string }[] {
    const taken = this.queue.splice(0)
    for (const q of taken) if (q.key) this.opts.persist?.remove(q.key)
    return taken.flatMap((q) => (q.seq === undefined ? [] : [{ seq: q.seq, text: q.text }]))
  }

  /** 该用户输入最近一次写给 triage 的时间（epoch ms）；没写过或已过保留期返回 undefined。 */
  writtenAt(seq: number): number | undefined {
    const t = this.written.get(seq)
    if (t === undefined) return undefined
    if (this.now() - t > WRITTEN_KEEP_MS) {
      this.written.delete(seq)
      return undefined
    }
    return t
  }

  /** 启动时把落盘的待投递消息按原顺序放回队列（不重复落盘），并尝试写出（triage 休眠会触发唤醒）。 */
  restore(entry: { key: string; text: string }): void {
    if (this.queue.some((q) => q.key === entry.key)) return
    const seq = /^\[input #(\d+)\]/.exec(entry.text)?.[1]
    // 同一编号的输入已在队列里（启动前用户已重发）：丢弃落盘的那份，避免 triage 收到重复消息
    if (seq !== undefined && this.queue.some((q) => q.seq === Number(seq))) {
      this.opts.persist?.remove(entry.key)
      return
    }
    this.queue.push({ text: entry.text, ...(seq !== undefined ? { seq: Number(seq) } : {}), key: entry.key })
    this.flush()
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  /**
   * 用户输入。seq 是该输入的 user_input 事件编号：注入时首行带 `[input #seq]`，
   * triage 转发后用 route_note(inputSeq) 把转发记录关联回这条输入。
   * mentions 是 app 解析出的 @ 指名会话：首行追加 `[to: a, b]`，triage 只照此原样转发、不判断收件人。
   * configTargets 是被 @ 的 Monitor / scheduler（TK-149）：首行追加 `[调整 Monitor <名>]`，收件人里已含 architect，由它按用户要求调整对象本身。
   * attachments 是随消息发送的图片：正文之后追加「附件：」小节（`[Image #n] 绝对路径`），triage 原样转发。
   */
  userInput(text: string, seq?: number, mentions: readonly string[] = [], attachments?: readonly Attachment[], configTargets: readonly ConfigTarget[] = []): void {
    // 同一编号的输入还在队列里（triage 暂时不可写）时，重发不再入队第二份，避免 triage 恢复后收到重复消息。
    if (seq !== undefined && this.queue.some((q) => q.seq === seq)) return
    const to = mentions.length > 0 ? ` [to: ${mentions.join(', ')}]` : ''
    const adjust = configTargets.map((t) => ` [调整 ${t.kind === 'monitor' ? 'Monitor' : t.kind} ${t.name}]`).join('')
    this.enqueue(seq === undefined ? text : `${inputPrefix(seq)}${to}${adjust}\n${cleanControl(text)}${attachmentSection(attachments)}`, seq)
  }

  /** app 给 triage 的通知（TK-300：转交纠错反馈等）：与用户输入走同一队列，triage 不可写时排队并落盘。 */
  notice(text: string): void {
    this.enqueue(text)
  }

  /** 按序写出队列；不会抛出。写出失败时该条保留在队首、停止本次 flush，并通过 onError 上报。 */
  flush(): void {
    if (this.flushing) return // write 回调中同步触发的 flush（重入）由外层循环继续处理
    this.flushing = true
    try {
      this.hold.observe(this.opts.getStatus())
      while (this.queue.length > 0) {
        const status = this.opts.getStatus()
        if (status === 'dormant') this.opts.wake?.()
        if (!isWritableStatus(status)) return
        if (this.hold.active(status)) return
        if (this.opts.isReady && !this.opts.isReady()) return
        try {
          this.opts.write(this.opts.triageName, wrapInput(this.queue[0].text))
        } catch (e) {
          try {
            this.opts.onError?.(e)
          } catch {
            // 上报回调自身出错不能影响队列；保持 flush 不抛出。
          }
          return
        }
        const done = this.queue.shift()
        if (done?.seq !== undefined) {
          this.written.set(done.seq, this.now())
          this.opts.onWritten?.(done.seq)
        }
        if (done?.key) this.opts.persist?.remove(done.key)
      }
    } finally {
      this.flushing = false
    }
  }

  private enqueue(text: string, seq?: number): void {
    const entry: (typeof this.queue)[number] = { text: sanitizeInput(text), seq }
    this.queue.push(entry)
    this.flush()
    // 没能立即写出（triage 休眠 / 限额 / 离线 / 终端未就绪）：落盘，app 重启后也不丢
    if (this.opts.persist && this.queue.includes(entry) && entry.key === undefined) {
      entry.key = `${BRIDGE_KEY_PREFIX}${this.now()}-${++this.counter}-${Math.random().toString(36).slice(2, 8)}` // 随机后缀：重启后计数器归零，避免与落盘的旧条目撞 key
      this.opts.persist.add({ key: entry.key, text: entry.text, createdAt: this.now() })
    }
  }
}
