/**
 * 建项目助手的聊天（TK-478）：助手会话是 `claude -p --input-format stream-json --output-format stream-json`，
 * 主进程把它输出的 JSON 行解析成 {@link ChatEvent}，主进程与界面用同一个 {@link applyChatEvent} 组装成消息列表。
 * 纯函数，不依赖 node / DOM。
 */

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  /** markdown 原文（助手的回复流式追加） */
  text: string
}

export interface ChatState {
  messages: ChatMessage[]
  /** 助手正在处理本轮（从用户发出到收到 result） */
  busy: boolean
  /** 当前在做什么（「正在读取仓库…」）；null = 没有 */
  status: string | null
  /** 最近一次出错（本轮失败 / 进程异常退出）；新一轮开始时清除 */
  error: string | null
}

export type ChatEvent =
  /** 用户发出的消息（hidden = 开场时 app 代发的指令，不显示） */
  | { t: 'user'; id: string; text: string; hidden?: boolean }
  /** 助手开始一条新消息（同一轮里的多条消息合并进同一个气泡） */
  | { t: 'assistantStart'; id: string }
  /** 流式文本 */
  | { t: 'delta'; id: string; text: string }
  /** 整条文本（没有收到流式文本时的兜底） */
  | { t: 'assistantText'; id: string; text: string }
  | { t: 'status'; text: string | null; /** 这次状态来自一次工具调用（id 用于去重：流式与整条消息各报一次）；只用于留档，界面不显示 */ tool?: { id: string; name: string } }
  /** 系统提示（如「已切换到仓库 …」，TK-481）：显示在聊天里，不是任何一方说的话，也不开始新一轮 */
  | { t: 'notice'; id: string; text: string }
  /** 本轮结束；error = 本轮失败的说明 */
  | { t: 'turnEnd'; error?: string }
  /** 助手进程退出（再发消息会自动续上会话） */
  | { t: 'exited'; error?: string }

export const emptyChat = (): ChatState => ({ messages: [], busy: false, status: null, error: null })

/** 应用一个事件，返回新状态（不修改入参）。 */
export function applyChatEvent(state: ChatState, ev: ChatEvent): ChatState {
  const messages = [...state.messages]
  const last = messages.at(-1)
  switch (ev.t) {
    case 'user':
      if (!ev.hidden) messages.push({ id: ev.id, role: 'user', text: ev.text })
      return { messages, busy: true, status: '正在思考…', error: null }
    case 'assistantStart':
      // 本轮已有助手气泡（工具调用前后的多条消息）：沿用，下一段文字另起一段
      if (last?.role === 'assistant' && state.busy) {
        if (last.text !== '' && !last.text.endsWith('\n\n')) messages[messages.length - 1] = { ...last, text: `${last.text}\n\n` }
        return { ...state, messages }
      }
      messages.push({ id: ev.id, role: 'assistant', text: '' })
      return { ...state, messages }
    case 'delta':
    case 'assistantText': {
      if (last?.role !== 'assistant') messages.push({ id: ev.id, role: 'assistant', text: ev.text })
      else messages[messages.length - 1] = { ...last, text: last.text + ev.text }
      return { ...state, messages, status: null }
    }
    case 'status':
      return { ...state, status: ev.text }
    case 'notice':
      messages.push({ id: ev.id, role: 'system', text: ev.text })
      return { ...state, messages }
    case 'turnEnd':
      return { messages: dropEmptyTail(messages), busy: false, status: null, error: ev.error ?? null }
    case 'exited':
      return { messages: dropEmptyTail(messages), busy: false, status: null, error: ev.error ?? state.error }
  }
}

const dropEmptyTail = (messages: ChatMessage[]): ChatMessage[] => {
  const last = messages.at(-1)
  return last?.role === 'assistant' && last.text.trim() === '' ? messages.slice(0, -1) : messages
}

/** 工具名 → 状态文字 */
export function toolStatus(name: string): string {
  const short = name.replace(/^mcp__flagship__/, '')
  if (short === 'setup_create') return '正在创建项目…'
  if (short === 'setup_get') return '正在查看预览…'
  if (short.startsWith('setup_')) return '正在更新预览…'
  if (name === 'Bash') return '正在查看 git 信息…'
  if (['Read', 'Glob', 'Grep', 'LS'].includes(name)) return '正在读取仓库…'
  return `正在执行 ${short}…`
}

/** stream-json 的一条 user 输入行 */
export const userInputLine = (text: string): string => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** tool_use 块 → status 事件（带工具名与 id，供创建对话留档） */
function toolEvent(b: Json): ChatEvent {
  const name = str(b['name']) ?? ''
  const id = str(b['id'])
  return { t: 'status', text: toolStatus(name), ...(id ? { tool: { id, name } } : {}) }
}

/**
 * 解析 stream-json 输出（逐行）：带 `--include-partial-messages` 时用流式文本，没有流式文本的消息用整条兜底。
 * 也从中取出会话 id（续上会话用）。
 */
export class StreamJsonParser {
  sessionId: string | undefined
  private buf = ''
  private readonly streamed = new Set<string>()
  private readonly started = new Set<string>()

  /** 喂一段 stdout，返回解析出的事件（不完整的行留到下次） */
  push(chunk: string): ChatEvent[] {
    this.buf += chunk
    const lines = this.buf.split('\n')
    this.buf = lines.pop() ?? ''
    return lines.flatMap((l) => this.line(l))
  }

  /** 解析一行（坏行、非 JSON 行忽略） */
  line(raw: string): ChatEvent[] {
    const text = raw.trim()
    if (!text.startsWith('{')) return []
    let o: unknown
    try {
      o = JSON.parse(text)
    } catch {
      return []
    }
    return isObj(o) ? this.event(o) : []
  }

  private event(o: Json): ChatEvent[] {
    const sid = str(o['session_id'])
    if (sid) this.sessionId = sid
    switch (o['type']) {
      case 'stream_event':
        return isObj(o['event']) ? this.streamEvent(o['event']) : []
      case 'assistant':
        return isObj(o['message']) ? this.assistant(o['message']) : []
      case 'result': {
        const isError = o['is_error'] === true || (str(o['subtype']) ?? 'success') !== 'success'
        return [isError ? { t: 'turnEnd', error: str(o['result']) || '助手这一轮出错了，请重试' } : { t: 'turnEnd' }]
      }
      default:
        return []
    }
  }

  private current: string | undefined

  private ensureStart(id: string): ChatEvent[] {
    if (this.started.has(id)) return []
    this.started.add(id)
    return [{ t: 'assistantStart', id }]
  }

  private streamEvent(e: Json): ChatEvent[] {
    switch (e['type']) {
      case 'message_start': {
        const id = isObj(e['message']) ? str(e['message']['id']) : undefined
        if (!id) return []
        this.current = id
        return this.ensureStart(id)
      }
      case 'content_block_start': {
        const b = e['content_block']
        if (!isObj(b)) return []
        if (b['type'] === 'tool_use') return [toolEvent(b)]
        if (b['type'] === 'thinking') return [{ t: 'status', text: '正在思考…' }]
        return []
      }
      case 'content_block_delta': {
        const d = e['delta']
        const id = this.current
        if (!id || !isObj(d) || d['type'] !== 'text_delta') return []
        const t = str(d['text']) ?? ''
        if (t === '') return []
        this.streamed.add(id)
        return [{ t: 'delta', id, text: t }]
      }
      default:
        return []
    }
  }

  private assistant(m: Json): ChatEvent[] {
    const id = str(m['id'])
    const content = m['content']
    if (!id || !Array.isArray(content)) return []
    const out: ChatEvent[] = [...this.ensureStart(id)]
    for (const b of content) {
      if (!isObj(b)) continue
      if (b['type'] === 'tool_use') out.push(toolEvent(b))
      else if (b['type'] === 'text' && !this.streamed.has(id)) {
        const t = str(b['text']) ?? ''
        if (t) out.push({ t: 'assistantText', id, text: t })
      }
    }
    return out
  }
}

/** 开场介绍（不调用模型，立即显示） */
export const SETUP_INTRO =
  '你好！我是建项目助手。我会先读一下这个仓库，帮你确认**项目名称、主工作分支和目标**，并起草需求文档（D-1）和第一批话题 / 任务。\n\n右侧预览可以随时查看和修改。准备好后直接告诉我「创建项目」，或者点右下角的按钮。'

/** 开场介绍下的可点击示例 */
export const SETUP_EXAMPLES = ['先帮我看看这个仓库是做什么的', '主工作分支用 main，按默认设置直接创建', '帮我拆出第一批任务']


// ---- 创建对话留档（TK-520） ----

/** 留档里的一行：用户 / 助手的可见文本，系统提示，或一次工具调用（只记工具名，不记参数和输出） */
export interface SetupChatLogEntry {
  role: 'user' | 'assistant' | 'system' | 'tool'
  text: string
  /** epoch ms */
  at: number
}

/** 项目数据目录里的 `setup-chat.json`：用 setup 助手创建项目时当初的对话，主入口时间线顶部的「项目创建对话」卡片读它。 */
export interface SetupChatLog {
  slug: string
  /** 项目创建时间（epoch ms） */
  createdAt: number
  messages: SetupChatLogEntry[]
}

/** 工具名去掉 MCP 前缀，留档只记这一行摘要。 */
export const toolLogName = (name: string): string => name.replace(/^mcp__flagship__/, '')

/**
 * 把聊天消息与工具调用按发生顺序合成留档（纯函数）。
 * tools 的 after = 该工具调用发生时聊天里已有的消息条数：工具排在第 after 条消息之后。
 * 空文本消息丢掉；消息没有记录时间时用 fallbackAt。
 */
export function buildSetupChatLog(
  o: { slug: string; createdAt: number; fallbackAt?: number },
  messages: readonly ChatMessage[],
  times: ReadonlyMap<string, number>,
  tools: readonly { name: string; at: number; after: number }[]
): SetupChatLog {
  const out: SetupChatLogEntry[] = []
  const flushTools = (count: number): void => {
    for (const t of tools) if (t.after === count) out.push({ role: 'tool', text: toolLogName(t.name), at: t.at })
  }
  flushTools(0)
  messages.forEach((m, i) => {
    if (m.text.trim() !== '') out.push({ role: m.role, text: m.text, at: times.get(m.id) ?? o.fallbackAt ?? o.createdAt })
    flushTools(i + 1)
  })
  return { slug: o.slug, createdAt: o.createdAt, messages: out }
}

/** 读到的留档是否合法（文件被改坏时不显示卡片）。 */
export function parseSetupChatLog(raw: unknown): SetupChatLog | null {
  if (!isObj(raw) || typeof raw['slug'] !== 'string' || typeof raw['createdAt'] !== 'number' || !Array.isArray(raw['messages'])) return null
  const messages: SetupChatLogEntry[] = []
  for (const m of raw['messages']) {
    if (!isObj(m)) continue
    const role = m['role']
    if ((role === 'user' || role === 'assistant' || role === 'system' || role === 'tool') && typeof m['text'] === 'string' && typeof m['at'] === 'number') messages.push({ role, text: m['text'], at: m['at'] })
  }
  return messages.length > 0 ? { slug: raw['slug'], createdAt: raw['createdAt'], messages } : null
}
