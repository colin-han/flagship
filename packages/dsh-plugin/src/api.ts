import { DISCUSSION_KIND_LABEL, discussionKindOf, parseDiscussionBody, questionComments, stripForm, USER_AUTHOR, type FormAnswers } from '@flagship/board-core'
import type { WorkspaceBoard } from './board'
import type { QuestionBridge } from './questions'
import type { PluginDiscussion } from './types'

// 讨论 tab ↔ host 的 HTTP 接口（D-108 M1，architect 定：插件自己的 HTTP 路由 `/flagship-board/*`，鉴权沿用页面的 required）。
// 这里是与传输无关的路由逻辑：每个请求带 workspaceId；写操作还要带 sessionId，且该会话必须属于这个 workspace。

export const ROUTE_PREFIX = '/flagship-board/'

/** 写操作的同源校验：Origin 必须与请求的 Host 一致（页面与 DSH Web 同源）。 */
export function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

export interface ApiPorts {
  boardFor(workspaceId: string): WorkspaceBoard
  bridge: QuestionBridge
  /** 会话所属的 workspace（遍历 workspaceRegistry 的 record.sessionIds）；找不到返回 undefined */
  workspaceOfSession(sessionId: string): { id: string; title?: string } | undefined
  workspaceExists(workspaceId: string): boolean
  /** 用户在讨论里回复后通知订阅者会话（skip：已经直接收到答案的会话） */
  notifySubscribers(workspaceId: string, d: PluginDiscussion, text: string, skip?: string): Promise<void>
}

export interface ApiRequest {
  method: string
  /** 路由前缀之后的路径，如 `api/discussions` */
  path: string
  query: URLSearchParams
  body?: unknown
}

export interface ApiResponse {
  status: number
  body: unknown
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function field(body: unknown, key: string, required = true): string {
  const v = isRecord(body) ? body[key] : undefined
  if (v === undefined || v === null || v === '') {
    if (required) throw new ApiError(400, `缺少 ${key}`)
    return ''
  }
  if (typeof v !== 'string') throw new ApiError(400, `${key} 必须是字符串`)
  return v
}

function formAnswers(body: unknown): FormAnswers {
  const raw = isRecord(body) ? body.answers : undefined
  if (!isRecord(raw)) throw new ApiError(400, '缺少 answers')
  const out: FormAnswers = {}
  for (const [id, v] of Object.entries(raw)) {
    if (!isRecord(v)) throw new ApiError(400, `answers.${id} 格式不对`)
    const picked = Array.isArray(v.picked) ? v.picked.filter((n): n is number => Number.isInteger(n)) : []
    out[id] = { picked, text: typeof v.text === 'string' ? v.text : '' }
  }
  return out
}

/** 列表里的一项。 */
export interface DiscussionSummary {
  id: string
  title: string
  status: string
  kind: string
  pendingQuestions: number
  updatedAt: string
}

/** 详情：主题 + 讨论记录（表单另给结构化数据，正文里去掉表单 markup）。 */
export interface DiscussionDetail extends DiscussionSummary {
  topic: string
  createdBy: string
  subscribers: string[]
  questionVersion: number
  entries: { index: number; at: string; author: string; isUser: boolean; text: string; formKey?: string }[]
  forms: { key: string; index: number; questions: unknown; answered: boolean; summary?: string; resolution?: string; askedBy?: string; delivery?: string }[]
}

const summaryOf = (d: PluginDiscussion): DiscussionSummary => ({
  id: d.id,
  title: d.title,
  status: d.status,
  kind: DISCUSSION_KIND_LABEL[discussionKindOf(d)],
  pendingQuestions: d.pendingQuestions ?? 0,
  updatedAt: d.updatedAt
})

export function createApi(ports: ApiPorts): (req: ApiRequest) => Promise<ApiResponse> {
  const scope = (workspaceId: string, sessionId?: string): WorkspaceBoard => {
    if (!ports.workspaceExists(workspaceId)) throw new ApiError(404, `workspace ${workspaceId} 不存在`)
    if (sessionId !== undefined && ports.workspaceOfSession(sessionId)?.id !== workspaceId) throw new ApiError(403, `会话 ${sessionId} 不属于 workspace ${workspaceId}`)
    return ports.boardFor(workspaceId)
  }

  const detail = (workspaceId: string, d: PluginDiscussion): DiscussionDetail => {
    const parsed = parseDiscussionBody(d.body)
    const comments = questionComments(d.body)
    const byIndex = new Map(comments.map((c) => [c.index, c]))
    return {
      ...summaryOf(d),
      topic: parsed?.question ?? d.body,
      createdBy: d.createdBy,
      subscribers: d.subscribers,
      questionVersion: d.questionVersion ?? 1,
      entries: (parsed?.entries ?? []).map((e, index) => ({
        index,
        at: e.at,
        author: e.author,
        isUser: e.author === USER_AUTHOR,
        text: stripForm(e.body),
        ...(byIndex.has(index) ? { formKey: byIndex.get(index)?.key } : {})
      })),
      forms: comments.map((c) => {
        const t = ports.bridge.findTracked(workspaceId, d.id, c.key)
        return {
          key: c.key,
          index: c.index,
          questions: c.questions,
          answered: c.answered,
          ...(c.summary ? { summary: c.summary } : {}),
          ...(c.resolution ? { resolution: c.resolution } : {}),
          ...(t ? { askedBy: t.sessionId, delivery: t.status } : {})
        }
      })
    }
  }
  return async (req) => {
    try {
      const get = req.method === 'GET'
      const post = req.method === 'POST'
      if (get && req.path === 'api/context') {
        const sessionId = req.query.get('sessionId') ?? ''
        const ws = ports.workspaceOfSession(sessionId)
        if (!ws) throw new ApiError(404, `找不到会话 ${sessionId} 所属的 workspace`)
        return { status: 200, body: { workspaceId: ws.id, title: ws.title ?? ws.id } }
      }
      if (get && req.path === 'api/discussions') {
        const board = scope(req.query.get('workspaceId') ?? '')
        return { status: 200, body: { discussions: (await board.list()).map(summaryOf) } }
      }
      if (get && req.path === 'api/discussion') {
        const workspaceId = req.query.get('workspaceId') ?? ''
        const board = scope(workspaceId)
        const d = await board.get(req.query.get('id') ?? '').catch((e: unknown) => {
          throw new ApiError(404, e instanceof Error ? e.message : String(e))
        })
        return { status: 200, body: detail(workspaceId, d) }
      }
      if (!post) throw new ApiError(get ? 404 : 405, get ? `未知接口 ${req.path}` : '只接受 GET / POST')
      const workspaceId = field(req.body, 'workspaceId')
      const sessionId = field(req.body, 'sessionId')
      const id = field(req.body, 'id')
      const board = scope(workspaceId, sessionId)
      if (req.path === 'api/answer') {
        const { reply, result } = await ports.bridge.answer(workspaceId, id, field(req.body, 'formKey'), formAnswers(req.body), field(req.body, 'note', false), sessionId)
        const skip = result.delivered === 'in-window' || result.delivered === 'late' ? sessionId : undefined
        await ports.notifySubscribers(workspaceId, reply.discussion, `用户在 ${id} 回答了提问：\n${stripForm(parseDiscussionBody(reply.discussion.body)?.entries.at(-1)?.body ?? '')}`, skip)
        return { status: 200, body: { discussion: reply.discussion.id, status: reply.discussion.status, delivery: result } }
      }
      if (req.path === 'api/reply') {
        const text = field(req.body, 'body')
        const r = await board.reply(id, USER_AUTHOR, text)
        await ports.notifySubscribers(workspaceId, r.discussion, `用户在 ${id} 回复：\n${text}`)
        return { status: 200, body: { discussion: id, status: r.discussion.status } }
      }
      if (req.path === 'api/settle') {
        const d = await board.settleByUser(id, field(req.body, 'conclusion', false), field(req.body, 'note', false))
        await ports.notifySubscribers(workspaceId, d, `用户把 ${id} 定论了。`)
        return { status: 200, body: { discussion: id, status: d.status } }
      }
      if (req.path === 'api/close') {
        const reason = field(req.body, 'reason')
        const r = await board.reply(id, USER_AUTHOR, reason, 'closed')
        await ports.notifySubscribers(workspaceId, r.discussion, `用户关闭了 ${id}：${reason}`)
        return { status: 200, body: { discussion: id, status: r.discussion.status } }
      }
      throw new ApiError(404, `未知接口 ${req.path}`)
    } catch (e) {
      if (e instanceof ApiError) return { status: e.status, body: { error: e.message } }
      return { status: 400, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }
}
