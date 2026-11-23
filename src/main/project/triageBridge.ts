import { attachmentSection } from '../../shared/attachments'
import type { Attachment, ConfigTarget, Discussion, SessionStatus } from '../../shared/types'

/** app 自身在看板上的身份（如 D-1 的创建者），不是可 SendMessage 的会话。 */
export const APP_ACTOR = 'flagship-app'
const NON_SESSION_ACTORS: ReadonlySet<string> = new Set([APP_ACTOR, 'user'])

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g

/**
 * 注入前清洗（R7）：换行统一为 \n；删除 \n、\t 以外的 C0 控制字符和 \x7f（含 ESC，防止提前结束粘贴）；
 * 去掉开头空白后若以 / 或 ! 开头则加前缀 `› `（避免被当作斜杠命令或 shell 执行）。
 */
export function sanitizeInput(text: string): string {
  const s = text.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '')
  return /^\s*[/!]/.test(s) ? `› ${s}` : s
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
}

/**
 * app 唯一的注入点：把用户输入和 app 事件写入 triage 的 PTY。
 * triage 不是 idle/busy（如 waiting 时注入会变成对话框答案、offline 时无处可写）时先入队，
 * 由 main 在会话状态变化时调用 flush() 按序写出。
 */
export class TriageBridge {
  private readonly queue: { text: string; seq?: number }[] = []
  private flushing = false

  constructor(private readonly opts: TriageBridgeOptions) {}

  /** 排队中还没写出的消息数。 */
  get pending(): number {
    return this.queue.length
  }

  /**
   * 用户输入。seq 是该输入的 user_input 事件编号：注入时首行带 `[input #seq]`，
   * triage 转发后用 route_note(inputSeq) 把转发记录关联回这条输入。
   * mentions 是 app 解析出的 @ 指名会话：首行追加 `[to: a, b]`，triage 只照此原样转发、不判断收件人。
   * projectConfirmed：用户发送时已确认目标项目（确认框选了"仍发到本项目"，或改发 / 移来的消息）：首行追加 `[已确认本项目]`，triage 不再做防发错项目检查。
   * configTargets 是被 @ 的 Monitor / scheduler（TK-149）：首行追加 `[调整 Monitor <名>]`，收件人里已含 architect，由它按用户要求调整对象本身。
   * attachments 是随消息发送的图片：正文之后追加「附件：」小节（`[Image #n] 绝对路径`），triage 原样转发。
   */
  userInput(text: string, seq?: number, mentions: readonly string[] = [], attachments?: readonly Attachment[], projectConfirmed = false, configTargets: readonly ConfigTarget[] = []): void {
    // 同一编号的输入还在队列里（triage 暂时不可写）时，重发不再入队第二份，避免 triage 恢复后收到重复消息。
    if (seq !== undefined && this.queue.some((q) => q.seq === seq)) return
    const to = mentions.length > 0 ? ` [to: ${mentions.join(', ')}]` : ''
    const adjust = configTargets.map((t) => ` [调整 ${t.kind === 'monitor' ? 'Monitor' : t.kind} ${t.name}]`).join('')
    const confirmed = projectConfirmed ? ' [已确认本项目]' : ''
    this.enqueue(seq === undefined ? text : `[input #${seq}]${to}${adjust}${confirmed}\n${sanitizeInput(text)}${attachmentSection(attachments)}`, seq)
  }

  discussionReplied(d: Discussion, replyBody: string): void {
    const subs = d.subscribers.filter((s) => !NON_SESSION_ACTORS.has(s))
    this.enqueue(
      `[flagship-event] 用户回复了 ${d.id}《${d.title}》，请用 SendMessage 转发给订阅者：${subs.length > 0 ? subs.join(', ') : '（无）'}。回复内容：\n${replyBody}`
    )
  }

  /** 兜底提醒：讨论停在"已回答"太久、订阅者没有后续动作（不改状态，只提醒）。 */
  discussionAnsweredReminder(d: Discussion, minutes: number): void {
    const subs = d.subscribers.filter((s) => !NON_SESSION_ACTORS.has(s))
    this.enqueue(
      `[flagship-event] 提醒：${d.id}《${d.title}》用户已回答超过 ${minutes} 分钟，仍停在"已回答"。请用 SendMessage 提醒订阅者：${subs.length > 0 ? subs.join(', ') : '（无）'}（内容：${d.id} 用户已回答，请处理并更新状态——没有后续问题改 settled，还需用户回答用 needs-user，需会话间继续讨论用 discussing）。`
    )
  }

  /** 按序写出队列；不会抛出。写出失败时该条保留在队首、停止本次 flush，并通过 onError 上报。 */
  flush(): void {
    if (this.flushing) return // write 回调中同步触发的 flush（重入）由外层循环继续处理
    this.flushing = true
    try {
      while (this.queue.length > 0) {
        const status = this.opts.getStatus()
        if (status === 'dormant') this.opts.wake?.()
        if (status !== 'idle' && status !== 'busy') return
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
        this.queue.shift()
      }
    } finally {
      this.flushing = false
    }
  }

  private enqueue(text: string, seq?: number): void {
    this.queue.push({ text: sanitizeInput(text), seq })
    this.flush()
  }
}
