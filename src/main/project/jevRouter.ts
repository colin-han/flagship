import type { ConfigTarget } from '../../shared/types'

/**
 * Jev 路由核心（D-88 / TK-432）：把「用户输入该交给哪个会话」建模成 TypeSafe Jev（System One）的结构化问题。
 * 纯函数 + 注入了 fetch / sleep 的客户端，离线评测与以后的影子模式共用；不依赖 Electron，也不碰磁盘。
 * API 以官方文档为准：POST /v1/systemone，Choice（选项放 criteria）与 Noul 题，返回 answers 与 usage.input_tokens。
 */

export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone'
export const JEV_MODEL = 'jev-latest'
/** 输入每百万 token 的美元价格（输出免费，官方定价） */
export const JEV_PRICE_PER_MTOK = 0.042

/** state 里各字段的长度上限（字符），控制费用与上下文 */
const MAX_INPUT_CHARS = 2000
const MAX_RECENT_CHARS = 300
const MAX_TITLE_CHARS = 80
const MAX_TASKS = 30
const RECENT_COUNT = 3

export interface RosterEntry {
  /** SendMessage 用的会话名（Choice 的选项） */
  name: string
  /** 职责一句话 */
  duty: string
}

export interface RecentInput {
  text: string
  /** 当时被送到的会话名 */
  recipients: string[]
}

export interface BoardItem {
  id: string
  title: string
}

export interface RouteInput {
  text: string
  mentions?: string[]
  configTargets?: ConfigTarget[]
  targetRef?: string
  replyTo?: { seq: number }
}

export interface RouteContext {
  roster: readonly RosterEntry[]
  recent: readonly RecentInput[]
  /** 未完成任务的「任务号 + 标题」 */
  board: readonly BoardItem[]
}

/** 带明确标记的输入：收件人由标记决定，不调用 Jev。 */
export type ExplicitKind = 'mention' | 'config' | 'target' | 'reply' | 'skill'

export const EXPLICIT_LABEL: Record<ExplicitKind, string> = {
  mention: '@ 会话',
  config: '@ Monitor / 计划任务',
  target: '@ 讨论 / 任务 / 阶段',
  reply: '回复某条消息',
  skill: 'skill 请求'
}

/** 输入是否带明确标记；没有则返回 undefined（需要 Jev 判断）。 */
export function explicitKind(input: RouteInput): ExplicitKind | undefined {
  if ((input.mentions?.length ?? 0) > 0) return 'mention'
  if ((input.configTargets?.length ?? 0) > 0) return 'config'
  if (input.targetRef) return 'target'
  if (input.replyTo) return 'reply'
  if (/^\/[A-Za-z][\w:.-]*(\s|$)/.test(input.text.trimStart())) return 'skill'
  return undefined
}

const clip = (s: string, n: number): string => {
  const chars = Array.from(s.replace(/\s+/g, ' ').trim())
  return chars.length > n ? `${chars.slice(0, n).join('')}…` : chars.join('')
}

/** Jev 的 state：用户原文 + 最近几条输入及路由结果 + 会话名单与职责 + 看板摘要（只放任务号和标题）。 */
export function buildState(input: Pick<RouteInput, 'text'>, ctx: RouteContext): Record<string, unknown> {
  return {
    user_message: clip(input.text, MAX_INPUT_CHARS),
    recent_messages: ctx.recent.slice(-RECENT_COUNT).map((r) => ({ message: clip(r.text, MAX_RECENT_CHARS), routed_to: r.recipients })),
    sessions: ctx.roster.map((r) => ({ name: r.name, duty: r.duty })),
    open_tasks: ctx.board.slice(0, MAX_TASKS).map((t) => `${t.id} ${clip(t.title, MAX_TITLE_CHARS)}`)
  }
}

export interface JevQuestions {
  recipient: { type: 'choice'; instructions: string; criteria: Record<string, string> }
  is_board_question: { type: 'noul'; instructions: string }
}

/** 两道题：recipient（Choice，选项是会话名、criteria 是职责说明）、is_board_question（Noul：只靠看板记录能否回答）。 */
export function buildQuestions(roster: readonly RosterEntry[]): JevQuestions {
  return {
    recipient: {
      type: 'choice',
      instructions:
        'Which session should receive the user_message. Choose the session whose duty fits it best; when unsure, choose the architect session. Use recent_messages for context and open_tasks to see whether the message refers to a task on the board.',
      criteria: Object.fromEntries(roster.map((r) => [r.name, r.duty]))
    },
    is_board_question: {
      type: 'noul',
      instructions:
        'The user_message asks about, or asks to change, something that exists only on the task board (task status, owner, progress notes, priority, title, discussion status) and can be answered from board records alone, without investigating product behavior or code. Git push/merge/release, services, configuration and .gitignore are not board questions.'
    }
  }
}

/** 各路由器（Jev / Haiku …）共同的回答：选中的会话名 + 用量与费用；confidence 只有 Jev 给得出。 */
export interface RouteAnswer {
  recipient: string
  confidence?: number
  inputTokens: number
  /** 这一次调用的费用（美元）；拿不到时为空 */
  costUsd?: number
}

/** 路由器接口（TK-443）：离线评测对每个模型走同一套上下文与输出结构（收件人会话名）。 */
export interface Router {
  /** 稳定标识，如 jev / haiku */
  readonly id: string
  route(input: Pick<RouteInput, 'text'>, ctx: RouteContext, signal?: AbortSignal): Promise<RouteAnswer>
}

export interface JevAnswer extends RouteAnswer {
  /** 选中的会话名 */
  recipient: string
  confidence: number
  probabilities: Record<string, number>
  /** is_board_question 为「是」的概率（0–1） */
  boardProbability: number
  inputTokens: number
}

/** 客户端用的最小 fetch（全局 fetch 满足；测试注入假实现） */
export type JevFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }
) => Promise<{ status: number; headers?: { get(name: string): string | null }; text(): Promise<string> }>

export class JevError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** 出错的响应里仍带了 usage 时的输入 token 数（成本记账用，TK-485） */
    readonly inputTokens?: number
  ) {
    super(message)
  }
}

export interface JevClientDeps {
  fetch: JevFetch
  apiKey: () => string | undefined
  sleep: (ms: number) => Promise<void>
  /** 429 / 529 的最多重试次数（默认 3） */
  maxRetries?: number
  model?: string
}

const BACKOFF_BASE_MS = 500
const BACKOFF_MAX_MS = 10_000

/** 等待时长：优先 retry-after-ms、retry-after（秒），否则指数退避；上限 10 秒。 */
export function retryDelayMs(headers: { get(name: string): string | null } | undefined, attempt: number): number {
  const ms = Number(headers?.get('retry-after-ms'))
  if (Number.isFinite(ms) && ms > 0) return Math.min(ms, BACKOFF_MAX_MS)
  const s = Number(headers?.get('retry-after'))
  if (Number.isFinite(s) && s > 0) return Math.min(s * 1000, BACKOFF_MAX_MS)
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 解析 System One 响应；结构不符时抛错（带上缺的字段，便于对照文档）。 */
export function parseAnswer(body: unknown): JevAnswer {
  if (!isRecord(body) || !isRecord(body.answers)) throw new JevError('响应缺少 answers')
  const rec = body.answers.recipient
  if (!isRecord(rec) || typeof rec.choice !== 'string' || typeof rec.confidence !== 'number') throw new JevError('响应缺少 recipient.choice / confidence')
  const board = body.answers.is_board_question
  const probs = isRecord(rec.probabilities) ? Object.fromEntries(Object.entries(rec.probabilities).filter(([, v]) => typeof v === 'number') as [string, number][]) : {}
  const usage = isRecord(body.usage) ? body.usage : {}
  return {
    recipient: rec.choice,
    confidence: rec.confidence,
    probabilities: probs,
    boardProbability: isRecord(board) && typeof board.noul === 'number' ? board.noul : 0,
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  }
}

export interface JevClient extends Router {
  route(input: Pick<RouteInput, 'text'>, ctx: RouteContext, signal?: AbortSignal): Promise<JevAnswer>
}

/** Jev 客户端：429 / 529 按 retry-after 或指数退避重试；其他错误状态直接抛 JevError（带状态码，不含密钥与请求内容）。 */
export function createJevClient(deps: JevClientDeps): JevClient {
  const maxRetries = deps.maxRetries ?? 3
  return {
    id: 'jev',
    async route(input, ctx, signal) {
      const key = deps.apiKey()
      if (!key) throw new JevError('没有配置 Jev API key（TYPESAFE_API_KEY）')
      const body = JSON.stringify({ model: deps.model ?? JEV_MODEL, state: buildState(input, ctx), questions: buildQuestions(ctx.roster) })
      for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) throw new JevError('已取消')
        const res = await deps.fetch(JEV_ENDPOINT, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body, signal })
        if ((res.status === 429 || res.status === 529) && attempt < maxRetries) {
          await deps.sleep(retryDelayMs(res.headers, attempt))
          continue
        }
        const text = await res.text()
        if (res.status < 200 || res.status >= 300) throw new JevError(`Jev 返回 ${res.status}`, res.status)
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch {
          throw new JevError('Jev 响应不是 JSON', res.status)
        }
        let a: JevAnswer
        try {
          a = parseAnswer(json)
        } catch (e) {
          // 响应结构不符但带了 usage：这次调用仍计费，把用量带在错误上供记账
          const used = isRecord(json) && isRecord(json.usage) && typeof json.usage.input_tokens === 'number' ? json.usage.input_tokens : undefined
          throw e instanceof JevError && used !== undefined ? new JevError(e.message, res.status, used) : e
        }
        return { ...a, costUsd: (a.inputTokens / 1_000_000) * JEV_PRICE_PER_MTOK }
      }
    }
  }
}
