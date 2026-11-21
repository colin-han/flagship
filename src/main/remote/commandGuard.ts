import { COMMAND_DEDUP_SIZE, COMMAND_MAX_AGE_MS, type RemoteCommand, type RemoteFormAnswers } from '../../shared/remote'

/** 手机发来的文字上限（与主入口输入同级，防止超大指令）。 */
const MAX_TEXT = 20_000
const ID_RE = /^[A-Za-z0-9-]{8,64}$/
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/
const DISCUSSION_RE = /^D-\d{1,9}$/
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

function str(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max
}

function parseAnswers(v: unknown): RemoteFormAnswers | undefined {
  if (v === undefined) return undefined
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('answers 格式不对')
  const out: RemoteFormAnswers = {}
  const entries = Object.entries(v as Record<string, unknown>)
  if (entries.length > 50) throw new Error('answers 题目太多')
  for (const [k, a] of entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(k)) throw new Error('answers 题目 id 不合法')
    if (!a || typeof a !== 'object') throw new Error('answers 格式不对')
    const { picked, text } = a as { picked?: unknown; text?: unknown }
    if (!Array.isArray(picked) || picked.length > 50 || !picked.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 100)) throw new Error('answers.picked 不合法')
    if (text !== undefined && (typeof text !== 'string' || text.length > MAX_TEXT)) throw new Error('answers.text 不合法')
    out[k] = text === undefined || text === '' ? { picked: picked as number[] } : { picked: picked as number[], text }
  }
  return out
}

/**
 * 白名单校验：只认 answer / message / session 三种，字段逐个校验，多余字段丢弃。不合法抛错（错误信息进 ack）。
 * 解密之后才调用：解密成功只说明消息来自持有密钥的手机，内容仍按不可信处理。
 */
export function parseCommand(raw: unknown): RemoteCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('指令格式不对')
  const c = raw as Record<string, unknown>
  if (typeof c.id !== 'string' || !ID_RE.test(c.id)) throw new Error('指令 id 不合法')
  if (typeof c.ts !== 'string' || Number.isNaN(Date.parse(c.ts))) throw new Error('指令时间戳不合法')
  if (typeof c.project !== 'string' || !SLUG_RE.test(c.project)) throw new Error('项目标识不合法')
  const base = { id: c.id, ts: c.ts, project: c.project }
  switch (c.type) {
    case 'answer': {
      if (typeof c.discussionId !== 'string' || !DISCUSSION_RE.test(c.discussionId)) throw new Error('讨论编号不合法')
      const answers = parseAnswers(c.answers)
      const text = c.text === undefined || c.text === '' ? undefined : c.text
      if (text !== undefined && !str(text, MAX_TEXT)) throw new Error('答复文字不合法')
      if (c.formKey !== undefined && (typeof c.formKey !== 'string' || !/^[A-Za-z0-9_:-]{1,64}$/.test(c.formKey))) throw new Error('formKey 不合法')
      if (!answers && text === undefined) throw new Error('答复内容为空')
      return {
        ...base,
        type: 'answer',
        discussionId: c.discussionId,
        ...(typeof c.formKey === 'string' ? { formKey: c.formKey } : {}),
        ...(answers ? { answers } : {}),
        ...(text !== undefined ? { text } : {})
      }
    }
    case 'message': {
      if (!str(c.text, MAX_TEXT) || c.text.trim() === '') throw new Error('消息为空或太长')
      return { ...base, type: 'message', text: c.text }
    }
    case 'session': {
      if (typeof c.session !== 'string' || !SESSION_RE.test(c.session)) throw new Error('会话名不合法')
      if (c.action !== 'pause' && c.action !== 'resume' && c.action !== 'restart') throw new Error('会话操作不在白名单内')
      return { ...base, type: 'session', session: c.session, action: c.action }
    }
    default:
      throw new Error(`不支持的指令类型：${String(c.type)}`)
  }
}

/** 防重放：时间戳早于 10 分钟（或明显来自未来）就拒绝；最近 1000 个 id 去重。 */
export class ReplayGuard {
  private readonly seen = new Set<string>()
  private readonly order: string[] = []

  constructor(
    private readonly now: () => number,
    private readonly maxAgeMs = COMMAND_MAX_AGE_MS,
    private readonly size = COMMAND_DEDUP_SIZE
  ) {}

  /** 检查并登记；不通过返回原因（不登记），通过返回 null。 */
  admit(id: string, ts: string): string | null {
    const t = Date.parse(ts)
    const now = this.now()
    if (Number.isNaN(t)) return '时间戳不合法'
    if (now - t > this.maxAgeMs) return '指令已过期（超过 10 分钟）'
    if (t - now > this.maxAgeMs) return '指令时间戳在未来（手机时钟不准？）'
    if (this.seen.has(id)) return '重复的指令'
    this.seen.add(id)
    this.order.push(id)
    while (this.order.length > this.size) {
      const old = this.order.shift()
      if (old !== undefined) this.seen.delete(old)
    }
    return null
  }
}
