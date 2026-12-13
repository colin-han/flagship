import { validateQuestions, type DiscussionStatus, type FormQuestion } from '@flagship/board-core'

// 模型工具的参数校验（D-108 M1）。DSH 的 defineTool 已按参数 schema 做了类型检查，这里再按 Flagship 的语义收紧
// （非空、状态取值、题目规则），出错抛带原因的 Error，原样作为工具错误返回给模型。

const STATUSES: readonly DiscussionStatus[] = ['needs-user', 'answered', 'discussing', 'settled', 'closed']
const DISCUSSION_ID = /^D-\d+$/

type Raw = Record<string, unknown>

const isRecord = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v)

function obj(raw: unknown): Raw {
  if (!isRecord(raw)) throw new Error('参数必须是对象')
  return raw
}

function str(raw: Raw, key: string, opts: { required?: boolean; nonEmpty?: boolean } = {}): string | undefined {
  const v = raw[key]
  if (v === undefined || v === null) {
    if (opts.required) throw new Error(`缺少参数 ${key}`)
    return undefined
  }
  if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
  if (opts.nonEmpty && v.trim() === '') throw new Error(`${key} 不能为空`)
  return v
}

function bool(raw: Raw, key: string): boolean | undefined {
  const v = raw[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw new Error(`${key} 必须是布尔值`)
  return v
}

function discussionId(raw: Raw): string {
  const id = (str(raw, 'id', { required: true }) as string).trim()
  if (!DISCUSSION_ID.test(id)) throw new Error(`id 必须是 D-<数字>，收到 ${JSON.stringify(id)}`)
  return id
}

function status(raw: Raw): DiscussionStatus | undefined {
  const v = str(raw, 'status')
  if (v === undefined) return undefined
  if (!(STATUSES as readonly string[]).includes(v)) throw new Error(`status 只能是 ${STATUSES.join(' / ')}`)
  return v as DiscussionStatus
}

function questions(raw: Raw): FormQuestion[] | undefined {
  const v = raw.questions
  if (v === undefined || v === null) return undefined
  return validateQuestions(v)
}

export interface CreateArgs {
  title: string
  body: string
  needsUser: boolean
  questions?: FormQuestion[]
  quick?: boolean
}

export function parseCreateArgs(input: unknown): CreateArgs {
  const raw = obj(input)
  const needsUser = bool(raw, 'needsUser')
  if (needsUser === undefined) throw new Error('缺少参数 needsUser')
  const qs = questions(raw)
  const quick = bool(raw, 'quick')
  return {
    title: (str(raw, 'title', { required: true, nonEmpty: true }) as string).trim(),
    body: str(raw, 'body', { required: true }) as string,
    needsUser,
    ...(qs ? { questions: qs } : {}),
    ...(quick ? { quick: true } : {})
  }
}

export interface ReplyArgs {
  id: string
  body: string
  status?: DiscussionStatus
  questions?: FormQuestion[]
}

export function parseReplyArgs(input: unknown): ReplyArgs {
  const raw = obj(input)
  const st = status(raw)
  const qs = questions(raw)
  const body = str(raw, 'body', { required: true }) as string
  if (body.trim() === '' && !qs) throw new Error('body 不能为空')
  return { id: discussionId(raw), body, ...(st ? { status: st } : {}), ...(qs ? { questions: qs } : {}) }
}

export interface UpdateTopicArgs {
  id: string
  content: string
  reason: string
}

export function parseUpdateTopicArgs(input: unknown): UpdateTopicArgs {
  const raw = obj(input)
  if (raw.format !== undefined && raw.format !== 'md') throw new Error('DSH 插件只支持 md 主题（format=md）')
  if (raw.files !== undefined) throw new Error('DSH 插件不支持 html 主题（files）；用 content 传 md 全文')
  return {
    id: discussionId(raw),
    content: str(raw, 'content', { required: true, nonEmpty: true }) as string,
    reason: str(raw, 'reason', { required: true, nonEmpty: true }) as string
  }
}

export function parseIdArgs(input: unknown): { id: string } {
  return { id: discussionId(obj(input)) }
}

export function parseListArgs(input: unknown): { status?: DiscussionStatus } {
  const st = status(obj(input ?? {}))
  return st ? { status: st } : {}
}
