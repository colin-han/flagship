import { editedVersionOf, parseAnswer, parseForm, type DiscussionEntry } from '@flagship/board-core'
import type { Attachment, FlagshipEvent } from '../../../shared/types'

/**
 * 时间线记录（docs/requirements/unified-timeline.md §5）与旧格式之间的转换。纯函数，不碰数据库和文件。
 * 旧格式有三种：events.jsonl 的一行、讨论正文里的一条讨论记录、任务 frontmatter 里的一条留言。
 */

export type EntryType = 'message' | 'event'
export type ObjectRole = 'mention' | 'posted' | 'reply' | 'origin' | 'about'

/** 一条讨论记录或任务留言特有的内容。 */
export interface LogData {
  /** 记录里显示的时间（本地时间，到分钟）：原样保存，换时区后读到的也不变 */
  at: string
  /** 讨论记录原文的写法和现在的不一样（多了空行等）时，保存原文 */
  raw?: string
  /** 第一条之前的空白和现在的写法不一样时，保存原文 */
  lead?: string
  /** 任务留言：回复的那条留言找不到时保存它的序号 */
  replyToNo?: number
  delivery?: string
  /** 任务留言：只是先回一句 */
  ack?: boolean
}

export interface EntryData {
  /**
   * 对应的事件里没有单独成列的字段，按原来的先后；没有对应事件的讨论记录和留言不带它。
   * text / attachments 为 null 只表示它们在事件里的位置，内容在正文列和附件表里。
   */
  event?: Record<string, unknown>
  /** 正文不能用 UTF-8 原样保存（有不成对的代理字符）时，保存 JSON 写法 */
  text?: string
  /** 答复关系是按送达先后推断的，不是 agent 给的 */
  guessed?: true
  log?: LogData
  questions?: unknown
  answers?: unknown
}

export interface Entry {
  seq: number
  ts: string
  type: EntryType
  kind: string
  author: string
  body: string
  replyTo?: number
  cause?: number
  data: EntryData
  objects: { object: string; role: ObjectRole; no?: number }[]
  attachments: Attachment[]
}

/** 沟通消息；其余都是进展。question_to_user 只是「有一个新讨论在等回答」，题目本身在讨论记录里。 */
const MESSAGE_KINDS: ReadonlySet<string> = new Set(['user_input', 'message_to_user', 'post_to_user'])
const OBJECT_REF = /^(D|TK|S|M|P)-\d+$/

const isPlainAttachments = (list: unknown): list is Attachment[] =>
  Array.isArray(list) &&
  list.length > 0 &&
  new Set(list.map((a) => (a as Attachment).n)).size === list.length &&
  list.every((a: unknown, i) => {
    const x = a as Attachment
    return typeof a === 'object' && a !== null && Object.keys(a).length === 3 && Number.isInteger(x.n) && typeof x.path === 'string' && x.path.isWellFormed() && typeof x.mime === 'string' && (i === 0 || x.n > (list[i - 1] as Attachment).n)
  })

/** 事件 → 记录。decodeEvent(encodeEvent(e)) 与 e 逐字段相同。 */
export function encodeEvent(e: FlagshipEvent): Entry {
  const { seq, ts, actor, kind, text, attachments } = e
  const message = MESSAGE_KINDS.has(kind)
  const plain = isPlainAttachments(attachments)
  const objects: Entry['objects'] = []
  // 用户用 @ 选中的算 mention；点「回复」、在详情里发的，以及没记下来源的旧消息算 posted
  if (typeof e.targetRef === 'string' && OBJECT_REF.test(e.targetRef)) objects.push({ object: e.targetRef, role: e.viaMention === true ? 'mention' : 'posted' })
  if (typeof e.ref === 'string' && OBJECT_REF.test(e.ref) && !objects.some((o) => o.object === e.ref)) objects.push({ object: e.ref, role: 'about' })
  const replyTo = kind === 'user_input' ? e.replyTo?.seq : message ? e.inputSeq : undefined
  const event: Record<string, unknown> = message ? { kind } : {}
  const keys = Object.keys(e)
  for (const k of keys) {
    if (k === 'seq' || k === 'ts' || k === 'actor' || k === 'kind') continue
    if (k === 'text') {
      if (k !== keys.at(-1)) event[k] = null
    } else event[k] = k === 'attachments' && plain ? null : e[k as keyof FlagshipEvent]
  }
  return {
    seq,
    ts,
    type: message ? 'message' : 'event',
    kind: message ? 'text' : kind,
    author: actor,
    body: text,
    ...(Number.isInteger(replyTo) ? { replyTo } : {}),
    ...(!message && Number.isInteger(e.inputSeq) ? { cause: e.inputSeq } : {}),
    data: { event },
    objects,
    attachments: plain ? attachments : []
  }
}

/** 记录 → 事件；没有对应事件的（见 {@link EntryData.event}）返回 undefined。 */
export function decodeEvent(r: Pick<Entry, 'seq' | 'ts' | 'kind' | 'author' | 'body' | 'data' | 'attachments'>): FlagshipEvent | undefined {
  const ev = r.data.event
  if (!ev) return undefined
  const out: Record<string, unknown> = { seq: r.seq, ts: r.ts, actor: r.author, kind: r.kind }
  for (const k in ev) out[k] = ev[k]
  if (out.text === undefined || out.text === null) out.text = r.body
  if (out.attachments === null) out.attachments = r.attachments
  return out as unknown as FlagshipEvent
}

/** 讨论记录或任务留言。event 是写它时一起记的那条事件（“回复讨论 D-n”“在 TK-n 留言 #k”），合成同一条。 */
export interface LogRecord {
  object: string
  no: number
  author: string
  body: string
  log: LogData
  replyTo?: number
}

export function encodeLog(r: LogRecord, seq: number, ts: string, event?: FlagshipEvent): Entry {
  const isDiscussion = r.object.startsWith('D-')
  const edited = isDiscussion && editedVersionOf(r.body) !== undefined
  const questions = isDiscussion && !edited ? (parseForm(r.body) ?? undefined) : undefined
  const answer = isDiscussion && !edited ? (parseAnswer(r.body) ?? undefined) : undefined
  const legacy = event ? encodeEvent(event) : undefined
  const input = event && Number.isInteger(event.inputSeq) ? event.inputSeq : undefined
  const replyTo = r.replyTo ?? (r.author === 'user' ? undefined : input)
  // 用户在主入口 @ 它发的
  const mentioned = legacy?.objects.some((o) => o.object === r.object && o.role === 'mention')
  return {
    seq,
    ts,
    type: edited ? 'event' : 'message',
    kind: edited ? 'topic_updated' : answer ? 'answer' : questions ? 'question' : 'text',
    author: r.author,
    body: r.body,
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(input !== undefined && input !== replyTo ? { cause: input } : {}),
    data: {
      ...(event && legacy ? { event: { ...legacy.data.event, kind: event.kind, text: event.text } } : {}),
      log: r.log,
      ...(questions ? { questions } : {}),
      ...(answer ? { answers: answer.answers } : {})
    },
    objects: [{ object: r.object, role: edited ? 'about' : mentioned ? 'mention' : 'posted', no: r.no }],
    attachments: legacy?.attachments ?? []
  }
}

/** 答复指向的题目在讨论记录里的下标（从 0 起）；不是答复、或题目在主题里时返回 undefined。 */
export function answeredIndex(body: string): number | undefined {
  const m = /^entry-(\d+)$/.exec(parseAnswer(body)?.form ?? '')
  return m ? Number(m[1]) : undefined
}

// ---------- 讨论正文 ----------

const HEADING = '## 讨论记录'
const ENTRY_HEAD = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (\S.*?)\s*$/
const FENCE = /^\s*(```|~~~)/

export interface SplitLog {
  /** 第一条记录之前的部分（主题、`## 讨论记录` 标题），去掉了结尾空白 */
  base: string
  entries: Array<DiscussionEntry & Pick<LogData, 'raw' | 'lead'>>
}

const headLine = (at: string, author: string): string => `### ${at} · ${author}`
const canonical = (e: DiscussionEntry): string => `${headLine(e.at, e.author)}\n\n${e.body}`

/**
 * 把讨论正文切成主题部分和逐条记录。切分规则与界面用的 parseDiscussionBody 相同，但**保留原文**：
 * joinLog(splitLog(body)) 与 body 逐字相同。没有 `## 讨论记录` 标题或一条记录都没有时返回 undefined。
 */
export function splitLog(body: string): SplitLog | undefined {
  const heads: Array<{ start: number; at: string; author: string }> = []
  let inFence = false
  let inLog = false
  let pos = 0
  for (const line of body.split('\n')) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line
    if (FENCE.test(text)) inFence = !inFence
    if (!inFence && !inLog && text.trimEnd() === HEADING) inLog = true
    else if (!inFence && inLog) {
      const m = ENTRY_HEAD.exec(text)
      if (m) heads.push({ start: pos, at: m[1] as string, author: m[2] as string })
    }
    pos += line.length + 1
  }
  const first = heads[0]
  if (!first) return undefined
  const head = body.slice(0, first.start)
  const base = head.trimEnd()
  const lead = head.slice(base.length)
  const entries = heads.map((h, i): SplitLog['entries'][number] => {
    const piece = body.slice(h.start, heads[i + 1]?.start ?? body.length)
    const prefix = `${headLine(h.at, h.author)}\n\n`
    const e: DiscussionEntry = { at: h.at, author: h.author, body: (piece.startsWith(prefix) ? piece.slice(prefix.length) : piece.slice(piece.indexOf('\n') + 1 || piece.length).trim()).trimEnd() }
    const expected = i === heads.length - 1 ? `${canonical(e)}\n` : `${canonical(e).trimEnd()}\n\n`
    return { ...e, ...(piece !== expected ? { raw: piece } : {}), ...(i === 0 && lead !== '\n\n' ? { lead } : {}) }
  })
  return { base, entries }
}

/** 主题部分加逐条记录 → 讨论正文；没有记录时原样返回 base。 */
export function joinLog(base: string, entries: SplitLog['entries']): string {
  if (entries.length === 0) return base
  const last = entries.length - 1
  return base.trimEnd() + (entries[0]?.lead ?? '\n\n') + entries.map((e, i) => e.raw ?? (i === last ? `${canonical(e)}\n` : `${canonical(e).trimEnd()}\n\n`)).join('')
}

/** 讨论文件里第一条记录之前的部分（记录存进数据库后，文件只留这一段）。 */
export const logBase = (body: string): string => {
  // 平时文件里已经只有这一段，不必逐行切分
  const at = body.indexOf(HEADING)
  if (at < 0 || !body.includes('\n### ', at)) return body
  const s = splitLog(body)
  return s ? `${s.base}\n` : body
}
