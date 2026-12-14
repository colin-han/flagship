import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { BoardTask, Phase } from '@flagship/board-core'
import { createApi, ROUTE_PREFIX, sameOrigin, type ApiResponse } from '../api'
import { WorkspaceBoard } from '../board'
import type { KvTableLike } from '../kv'
import { KeyedMutex } from '../mutex'
import { POLICY_RETIREMENT, POLICY_SECTION, POLICY_TEXT } from '../policy'
import { QuestionBridge } from '../questions'
import { DomainStorage, type BoardTables } from '../storage'
import { BOARD_TOOLS } from '../tools'
import type { DshAnswer, DshQuestion, PluginDiscussion, PluginEvent, TrackedQuestion } from '../types'

// Flagship 讨论组件的 DSH host 插件（D-108 M1）。只做接线：存储域、模型工具、提示词段、提问接管、tab 的 HTTP 路由。
// 用到的 DSH 接口与行为见 docs/requirements/dsh-integration.md §9（TK-504 实测）。

export const name = '@flagship/dsh-plugin'

// ---------- DSH 接口的最小形状（运行时由 DSH 注入） ----------

interface Agent {
  readonly id: string
  followup(message: UserMessage): void
}
interface WorkspaceEntry {
  id: string
  record?: { path?: string; title?: string; sessionIds?: readonly string[] }
}
interface DomainHandle {
  table<V>(name: string): KvTableLike<V>
  close(): Promise<void>
}
interface DomainChange {
  domain: string
  table: string
  key: string
  operation: string
}
interface QuestionRequest {
  questions?: DshQuestion[]
  agent?: { id: string }
  wait?: { callId?: string; timed?: boolean }
  signal?: AbortSignal
}
interface SessionEvent {
  type?: string
  data?: { source?: { kind?: string; callId?: string }; content?: { type: string; text?: string }[] }
}
type Dispose = () => void
interface HostContext {
  plugin(p: { name: string; inject: string[]; apply(c: HostContext): void | Promise<void> }): void
  on(event: 'user-questions/request', fn: (req: QuestionRequest, next: () => Promise<DshAnswer>) => Promise<DshAnswer>, opts: { prepend: boolean }): Dispose
  on(event: 'session/event', fn: (session: { id?: string } | undefined, event: SessionEvent) => void): Dispose
  on(event: 'domain/changed', fn: (change: DomainChange) => void): Dispose
  effect(fn: () => Dispose | (() => Promise<void>), label?: string): void
  logger?(name: string): { info(...a: unknown[]): void; warn(...a: unknown[]): void }
  storageDomain: { open(spec: unknown): Promise<DomainHandle> }
  tools: { register(def: unknown): Dispose }
  systemPrompt: { section(s: { name: string; order: number; text: string; interpolate: boolean; retirement: string }): Dispose }
  workspaceRegistry: { list(): WorkspaceEntry[] }
  agents: { get(id: string): Agent | undefined }
  sessionController: { resolveAgent(id: string): Promise<{ agent?: Agent } | undefined> }
  userQuestions: { answer(agent: Agent, callId: string, answer: DshAnswer): boolean }
  webServer: { register(route: { kind: 'prefix'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): Dispose }
}

// ---------- 存储域 ----------

const loose = <T extends z.ZodRawShape>(shape: T) => z.looseObject(shape)
export const BOARD_DOMAIN = 'flagship_board'
const spec = defineDomain({
  name: BOARD_DOMAIN,
  version: 1,
  tables: {
    discussions: domainTable(loose({ id: z.string(), title: z.string(), status: z.string(), body: z.string() })),
    tasks: domainTable(loose({ id: z.string() })),
    phases: domainTable(loose({ id: z.string() })),
    events: domainTable(loose({ actor: z.string(), kind: z.string(), text: z.string() })),
    questions: domainTable(loose({ callId: z.string(), workspaceId: z.string(), sessionId: z.string(), status: z.string() })),
    focus: domainTable(z.object({ discussionId: z.string(), at: z.string() }))
  }
})

interface Opened {
  tables: BoardTables
  questions: KvTableLike<TrackedQuestion>
  focus: KvTableLike<{ discussionId: string; at: string }>
}

const MAX_BODY = 1024 * 1024

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('请求体不是合法的 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function send(res: ServerResponse, r: ApiResponse): void {
  const text = JSON.stringify(r.body)
  res.writeHead(r.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

export function apply(ctx: HostContext): void {
  const mutex = new KeyedMutex()
  let opened: Opened | undefined
  const changeListeners = new Set<(c: DomainChange) => void>()
  const log = ctx.logger?.('flagship-board')

  const need = (): Opened => {
    if (!opened) throw new Error('Flagship 讨论存储还没就绪')
    return opened
  }
  const boardFor = (workspaceId: string): WorkspaceBoard => new WorkspaceBoard(new DomainStorage(need().tables, workspaceId), mutex)

  let registry: HostContext['workspaceRegistry'] | undefined
  const workspaceOfSession = (sessionId: string): { id: string; title?: string } | undefined => {
    const ws = registry?.list().find((w) => (w.record?.sessionIds ?? []).map(String).includes(sessionId))
    return ws ? { id: ws.id, ...(ws.record?.title ? { title: ws.record.title } : {}) } : undefined
  }

  let agentsApi: { agents: HostContext['agents']; sessionController: HostContext['sessionController'] } | undefined
  const agentOf = async (sessionId: string): Promise<Agent | undefined> => {
    if (!agentsApi) return undefined
    return agentsApi.agents.get(sessionId) ?? (await agentsApi.sessionController.resolveAgent(sessionId))?.agent
  }

  let userQuestions: HostContext['userQuestions'] | undefined
  const bridge = new QuestionBridge({
    boardFor,
    focusOf: (sessionId) => opened?.focus.get(sessionId)?.discussionId,
    setFocus: async (sessionId, discussionId) => {
      await need().focus.put(sessionId, { discussionId, at: new Date().toISOString() })
    },
    tracked: {
      get: (k) => need().questions.get(k),
      entries: () => need().questions.entries(),
      put: (k, v) => need().questions.put(k, v),
      delete: (k) => need().questions.delete(k)
    },
    lateAnswer: async (sessionId, callId, answer) => {
      const agent = await agentOf(sessionId)
      return agent !== undefined && userQuestions !== undefined && userQuestions.answer(agent, callId, answer)
    }
  })

  const notifySubscribers = async (workspaceId: string, d: PluginDiscussion, text: string, skip?: string): Promise<void> => {
    for (const s of d.subscribers) {
      if (s === skip || workspaceOfSession(s)?.id !== workspaceId) continue
      try {
        const agent = await agentOf(s)
        agent?.followup(createUserMessage({ content: [{ type: 'text', text: `[Flagship 讨论] ${text}` }], source: { kind: 'user' } }))
      } catch (e) {
        log?.warn(`通知订阅者 ${s} 失败：`, e)
      }
    }
  }

  // 1. 存储域
  ctx.plugin({
    name: 'flagship-board-storage',
    inject: ['storageDomain'],
    async apply(c) {
      const domain = await c.storageDomain.open(spec)
      opened = {
        tables: { discussions: domain.table<PluginDiscussion>('discussions'), tasks: domain.table<BoardTask>('tasks'), phases: domain.table<Phase>('phases'), events: domain.table<PluginEvent>('events') },
        questions: domain.table<TrackedQuestion>('questions'),
        focus: domain.table<{ discussionId: string; at: string }>('focus')
      }
      c.on('domain/changed', (change) => {
        if (change.domain === BOARD_DOMAIN) for (const fn of changeListeners) fn(change)
      })
      c.effect(() => async () => {
        opened = undefined
        await domain.close()
      })
    }
  })

  // 2. 会话 / workspace 查询
  ctx.plugin({
    name: 'flagship-board-sessions',
    inject: ['workspaceRegistry', 'agents', 'sessionController', 'userQuestions'],
    apply(c) {
      registry = c.workspaceRegistry
      agentsApi = { agents: c.agents, sessionController: c.sessionController }
      userQuestions = c.userQuestions
      c.effect(() => () => {
        registry = undefined
        agentsApi = undefined
        userQuestions = undefined
      })
    }
  })

  // 3. 模型工具 + 提示词段
  ctx.plugin({
    name: 'flagship-board-tools',
    inject: ['tools', 'systemPrompt'],
    apply(c) {
      for (const tool of BOARD_TOOLS) {
        c.tools.register(
          defineTool({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
            async execute(args, exec: ToolExecution) {
              const session = exec.agent?.id
              if (!session) throw new Error('讨论工具需要在会话里调用')
              const ws = workspaceOfSession(String(session))
              if (!ws) throw new Error('当前会话不属于任何 workspace，没有讨论区')
              return tool.run({ board: boardFor(ws.id), session: String(session), touch: async (id) => {
                    await need().focus.put(String(session), { discussionId: id, at: new Date().toISOString() })
                  } }, args)
            }
          })
        )
      }
      c.systemPrompt.section({ name: POLICY_SECTION, order: 900, text: POLICY_TEXT, interpolate: false, retirement: POLICY_RETIREMENT })
    }
  })

  // 4. 接管 ask_user_question：必须前置注册，否则浏览器卡片的转发监听器先认领（TK-504 §9.1）
  ctx.on(
    'user-questions/request',
    async (req, next) => {
      const sessionId = req.agent?.id ? String(req.agent.id) : undefined
      const ws = sessionId ? workspaceOfSession(sessionId) : undefined
      if (!sessionId || !ws || !opened || !req.questions?.length) return next()
      return bridge.ask({ sessionId, workspaceId: ws.id, questions: req.questions, ...(req.wait?.callId ? { callId: String(req.wait.callId) } : {}), ...(req.signal ? { signal: req.signal } : {}) })
    },
    { prepend: true }
  )

  // 5. 用户在 DSH 原生卡片里答了迟到的提问：讨论里同步记一条
  ctx.on('session/event', (_session, event) => {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user-question-reply') return
    const callId = event.data.source.callId
    const text = event.data.content?.find((b) => b.type === 'text')?.text
    if (!callId || !text || !opened) return
    try {
      const payload = JSON.parse(text) as { answers?: DshAnswer['answers'] }
      if (Array.isArray(payload.answers)) void bridge.onNativeReply(String(callId), { answers: payload.answers }).catch((e: unknown) => log?.warn('同步原生作答失败：', e))
    } catch {
      // 不是 answer_to_pending_question 的 JSON：忽略
    }
  })

  // 6. tab 的 HTTP 路由（鉴权沿用页面的 required；写操作只收 POST + JSON 且校验同源）
  const api = createApi({ boardFor, bridge, workspaceOfSession, workspaceExists: (id) => registry?.list().some((w) => w.id === id) ?? false, notifySubscribers })
  ctx.plugin({
    name: 'flagship-board-http',
    inject: ['webServer'],
    apply(c) {
      c.webServer.register({
        kind: 'prefix',
        // prefix 路由 p 匹配 p 与 p/<任意>，注册时不带结尾的 /
        path: ROUTE_PREFIX.slice(0, -1),
        async handler(req, res) {
          const url = new URL(req.url ?? '/', 'http://placeholder')
          const path = url.pathname.slice(ROUTE_PREFIX.length)
          if (req.method === 'GET' && path === 'api/events') return serveEvents(url.searchParams.get('workspaceId') ?? '', req, res)
          if (req.method === 'POST') {
            if (!sameOrigin(req.headers.origin, req.headers.host)) return send(res, { status: 403, body: { error: 'Origin 与页面不同源' } })
            if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, { status: 415, body: { error: '只接受 application/json' } })
            let body: unknown
            try {
              body = await readJson(req)
            } catch (e) {
              return send(res, { status: 400, body: { error: e instanceof Error ? e.message : String(e) } })
            }
            return send(res, await api({ method: 'POST', path, query: url.searchParams, body }))
          }
          return send(res, await api({ method: req.method ?? 'GET', path, query: url.searchParams }))
        }
      })
    }
  })

  // SSE：把本 workspace 的存储域变化（domain/changed）推给 tab
  function serveEvents(workspaceId: string, req: IncomingMessage, res: ServerResponse): void {
    if (!(registry?.list().some((w) => w.id === workspaceId) ?? false)) return send(res, { status: 404, body: { error: `workspace ${workspaceId} 不存在` } })
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
    res.write(': connected\n\n')
    const prefix = `${workspaceId}/`
    const listener = (change: DomainChange): void => {
      if (change.table !== 'discussions' || !change.key.startsWith(prefix)) return
      res.write(`event: change\ndata: ${JSON.stringify({ id: change.key.slice(prefix.length), operation: change.operation })}\n\n`)
    }
    changeListeners.add(listener)
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000)
    const stop = (): void => {
      clearInterval(ping)
      changeListeners.delete(listener)
    }
    req.on('close', stop)
    res.on('close', stop)
  }
}
