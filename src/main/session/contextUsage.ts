import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SessionRuntime } from '../../shared/types'
import { hasExtendedContext, isClaudeModel, normalizeModelId } from '../../shared/modelName'

/**
 * context 窗口（settings.contextWindow 可改）：官方模型（opus / sonnet / haiku / claude-*）默认 100 万（extended），
 * 第三方模型带 `[1m]` 后缀为 100 万，否则 20 万（default）；`models` 按模型 id 前缀覆盖。
 */
export interface ContextWindows {
  default: number
  extended: number
  /** 模型 id 前缀 → 上限（如 `{"glm-5.3": 1000000}`）；最长前缀优先，按真实模型或配置值匹配 */
  models?: Record<string, number>
}
export const DEFAULT_CONTEXT_WINDOWS: ContextWindows = { default: 200_000, extended: 1_000_000 }

/** 上限的来源（悬停提示里说明）；config = 会话设置的 contextLimit，slot = Profile 槽位的 contextLimit（TK-59）。 */
export type ContextLimitSource = 'override' | 'official' | 'extended-suffix' | 'default' | 'config' | 'slot'

export interface ContextLimitInput {
  /** 会话配置的模型（别名或 id，可带 `[1m]`） */
  configured: string
  /** transcript 里的真实模型 id（TK-89）；有则优先用它判断官方 / 第三方 */
  actual?: string
  /** 会话的 Model Provider 是否官方（没有指向第三方 base URL）；缺省视为官方 */
  officialProfile?: boolean
}

/**
 * 推断 context 上限。优先级：settings 的按模型前缀覆盖 > 官方模型默认 1M > 第三方带 `[1m]` 的 1M > 默认 200k。
 * 官方 = 真实模型是 claude-*（没有真实模型时看配置：opus / sonnet / haiku 别名或 claude-*）且 profile 是官方的。
 * 占用超过推断上限时，监控会改按扩展窗口算（见 ContextMonitor）。
 */
export function resolveContextLimit(input: ContextLimitInput, windows: ContextWindows = DEFAULT_CONTEXT_WINDOWS): { limit: number; source: ContextLimitSource } {
  const names = [input.actual, input.configured].filter((n): n is string => !!n).map(normalizeModelId)
  const prefixes = Object.entries(windows.models ?? {}).sort((a, b) => b[0].length - a[0].length)
  for (const [prefix, limit] of prefixes) {
    const p = normalizeModelId(prefix)
    if (p !== '' && names.some((n) => n.startsWith(p))) return { limit, source: 'override' }
  }
  const cfg = normalizeModelId(input.configured)
  const officialModel = input.actual ? isClaudeModel(input.actual) : OFFICIAL_ALIASES.has(cfg) || isClaudeModel(cfg)
  if (officialModel && input.officialProfile !== false) return { limit: windows.extended, source: 'official' }
  if (hasExtendedContext(input.configured)) return { limit: windows.extended, source: 'extended-suffix' }
  return { limit: windows.default, source: 'default' }
}

const OFFICIAL_ALIASES: ReadonlySet<string> = new Set(['opus', 'sonnet', 'haiku', 'fable', 'opusplan', 'default'])

/** 兼容旧调用：只按配置值推断（官方 profile）。 */
export function contextLimitFor(model: string, windows: ContextWindows = DEFAULT_CONTEXT_WINDOWS): number {
  return resolveContextLimit({ configured: model }, windows).limit
}

/** Claude Code 的 transcript 目录名：cwd 中所有非字母数字字符都换成 `-`。 */
export const encodeProjectDir = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

export interface TranscriptUsage {
  /** 最后一条主线 assistant 消息的 usage 合计 ≈ 当前 context 占用 */
  tokens: number
  /** 该消息的时间戳（ISO），没有则 undefined */
  at?: string
  /** 该消息的真实模型 id（message.model） */
  model?: string
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/**
 * 从 transcript 文本（通常是文件末尾的一段）里取**最后一条**带 usage 的主线 assistant 消息，
 * context ≈ input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens。
 * 跳过：截断的行、不是合法 JSON 的行、子 agent（isSidechain）的消息、合成消息（<synthetic>）、没有 usage 的行。
 */
export function parseTranscriptTail(text: string): TranscriptUsage | undefined {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line === '' || !line.includes('"usage"')) continue
    let e: unknown
    try {
      e = JSON.parse(line)
    } catch {
      continue // 截断的行
    }
    if (typeof e !== 'object' || e === null) continue
    const rec = e as { type?: unknown; isSidechain?: unknown; timestamp?: unknown; message?: { model?: unknown; usage?: unknown } }
    if (rec.type !== 'assistant' || rec.isSidechain === true) continue
    if (rec.message?.model === '<synthetic>') continue
    const u = rec.message?.usage
    if (typeof u !== 'object' || u === null) continue
    const usage = u as Record<string, unknown>
    const tokens = num(usage['input_tokens']) + num(usage['cache_read_input_tokens']) + num(usage['cache_creation_input_tokens']) + num(usage['output_tokens'])
    if (tokens === 0) continue
    const model = typeof rec.message?.model === 'string' ? rec.message.model : undefined
    return { tokens, at: typeof rec.timestamp === 'string' ? rec.timestamp : undefined, ...(model ? { model } : {}) }
  }
  return undefined
}

/** 只读文件末尾的最后 maxBytes 字节（不全量读取）；偏移不在行首时丢掉第一行（可能被截断）。 */
export async function readTail(file: string, maxBytes: number): Promise<string> {
  const fh = await open(file, 'r')
  try {
    const { size } = await fh.stat()
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    await fh.read(buf, 0, buf.length, start)
    const text = buf.toString('utf8')
    if (start === 0) return text
    const nl = text.indexOf('\n')
    return nl === -1 ? '' : text.slice(nl + 1)
  } finally {
    await fh.close()
  }
}

const TAIL_BYTES = 256 * 1024
const TAIL_BYTES_MAX = 4 * 1024 * 1024

export interface ContextReaderDeps {
  /** ~/.claude/projects 所在目录，默认取当前用户的 */
  projectsDir?: string
  readTail?: (file: string, maxBytes: number) => Promise<string>
  exists?: (file: string) => Promise<boolean>
  listDirs?: (dir: string) => Promise<string[]>
}

async function fileExists(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/** 按 `<projectsDir>/<cwd 编码>/<sessionId>.jsonl` 定位 transcript；编码对不上时退而在各项目目录里按 sessionId 找。 */
export function createTranscriptLocator(deps: ContextReaderDeps): (cwd: string, sessionId: string) => Promise<string | undefined> {
  const projectsDir = deps.projectsDir ?? join(homedir(), '.claude', 'projects')
  const exists = deps.exists ?? fileExists
  const listDirs = deps.listDirs ?? ((d: string) => readdir(d))
  const found = new Map<string, string>() // sessionId → 已找到的文件，避免重复扫描
  return async (cwd, sessionId) => {
    const cached = found.get(sessionId)
    if (cached && (await exists(cached))) return cached
    const direct = join(projectsDir, encodeProjectDir(cwd), `${sessionId}.jsonl`)
    if (await exists(direct)) return direct
    for (const d of await listDirs(projectsDir)) {
      const f = join(projectsDir, d, `${sessionId}.jsonl`)
      if (await exists(f)) {
        found.set(sessionId, f)
        return f
      }
    }
    return undefined
  }
}

/**
 * 读取某会话当前的 context 占用：`<projectsDir>/<cwd 编码>/<sessionId>.jsonl` 的末尾。
 * 编码规则对不上时（路径含特殊字符）退而在各项目目录里按 sessionId 找。任何失败都返回 undefined（不报错）。
 */
export function createContextReader(deps: ContextReaderDeps = {}): (cwd: string, sessionId: string) => Promise<TranscriptUsage | undefined> {
  const read = deps.readTail ?? readTail
  const locate = createTranscriptLocator(deps)
  return async (cwd, sessionId) => {
    try {
      const file = await locate(cwd, sessionId)
      if (!file) return undefined
      // 先读 256KB；尾部没有 usage（如最后全是很大的 tool 结果）再放大，最多 4MB。
      for (const bytes of [TAIL_BYTES, TAIL_BYTES_MAX]) {
        const usage = parseTranscriptTail(await read(file, bytes))
        if (usage) return usage
      }
      return undefined
    } catch {
      return undefined
    }
  }
}

/** transcript 末尾最新一条主线 assistant 消息是 API 错误（`isApiErrorMessage`）时的内容（TK-224 限额检测）。 */
export interface TranscriptApiError {
  /** 错误文本（content 里的 text 拼接） */
  text: string
  /** 消息时间戳（ISO），没有则 undefined */
  at?: string
  /** 消息的 `error` 标记（如 `rate_limit`） */
  error?: string
}

/**
 * 取**最新一条**主线 assistant 消息：它是 API 错误就返回错误内容；是正常回复（说明限额已过 / 没出过错）或找不到返回 undefined。
 * 跳过截断的行、非法 JSON、子 agent（isSidechain）与非 assistant 记录。
 */
export function parseApiErrorTail(text: string): TranscriptApiError | undefined {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line === '' || !line.includes('"assistant"')) continue
    let e: unknown
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof e !== 'object' || e === null) continue
    const rec = e as { type?: unknown; isSidechain?: unknown; isApiErrorMessage?: unknown; error?: unknown; timestamp?: unknown; message?: { content?: unknown } }
    if (rec.type !== 'assistant' || rec.isSidechain === true) continue
    if (rec.isApiErrorMessage !== true) return undefined // 最新的是正常回复
    const c = rec.message?.content
    const body = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'object' && b !== null && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join(' ') : ''
    return { text: body.trim(), ...(typeof rec.timestamp === 'string' ? { at: rec.timestamp } : {}), ...(typeof rec.error === 'string' ? { error: rec.error } : {}) }
  }
  return undefined
}

/** 读某会话 transcript 末尾（256KB）里最新的 API 错误；读不到 / 没有错误返回 undefined。 */
/** 按 cwd 与 sessionId 读 transcript 末尾（TK-540 活动总结）；读不到返回 undefined。 */
export function createTranscriptTailReader(deps: ContextReaderDeps = {}): (cwd: string, sessionId: string, maxBytes: number) => Promise<string | undefined> {
  const read = deps.readTail ?? readTail
  const locate = createTranscriptLocator(deps)
  return async (cwd, sessionId, maxBytes) => {
    try {
      const file = await locate(cwd, sessionId)
      return file ? await read(file, maxBytes) : undefined
    } catch {
      return undefined
    }
  }
}

export function createApiErrorReader(deps: ContextReaderDeps = {}): (cwd: string, sessionId: string) => Promise<TranscriptApiError | undefined> {
  const read = deps.readTail ?? readTail
  const locate = createTranscriptLocator(deps)
  return async (cwd, sessionId) => {
    try {
      const file = await locate(cwd, sessionId)
      if (!file) return undefined
      return parseApiErrorTail(await read(file, TAIL_BYTES))
    } catch {
      return undefined
    }
  }
}

export interface ContextMonitorDeps {
  /** 当前被监控的会话（存活的会话才会读取） */
  sessions: () => readonly SessionRuntime[]
  read: (cwd: string, sessionId: string) => Promise<TranscriptUsage | undefined>
  windows?: ContextWindows
  now?: () => number
  /** 写回会话运行时状态（undefined = 清除） */
  /** 会话的 Model Provider 是否官方（缺省视为官方） */
  officialProfile?: (session: SessionRuntime) => boolean
  /** 会话的有效 context 上限（TK-59：会话设置 > 槽位缺省 400k，已与模型窗口取小；undefined limit = 不限，同未配置）；有则占用百分比按它计算（不超过模型窗口）。slot = 槽位名、raw = 截断前的原始上限（TK-61 左栏来源文案用） */
  configuredLimit?: (session: SessionRuntime) => { limit: number | undefined; source: 'session' | 'slot'; slot?: string; raw?: number } | undefined
  set: (sessionName: string, info: { tokens: number; limit: number; limitSource: ContextLimitSource; modelWindow?: number; limitSlot?: string; limitBeforeWindow?: number; at: string; model?: string } | undefined) => void
}

const ALIVE = new Set<SessionRuntime['status']>(['busy', 'idle', 'waiting'])

/** 低频（约 15 秒）轮询：为每个存活会话读取 transcript 末尾，更新 context 占用；读取失败留空不报错。 */
export class ContextMonitor {
  constructor(private readonly deps: ContextMonitorDeps) {}

  async tick(): Promise<void> {
    const now = new Date((this.deps.now ?? Date.now)()).toISOString()
    for (const s of this.deps.sessions()) {
      if (!ALIVE.has(s.status) || !s.sessionId || !s.cwd) {
        if (s.contextTokens !== undefined) this.deps.set(s.name, undefined) // 会话不在了：清掉旧数值
        continue
      }
      const usage = await this.deps.read(s.cwd, s.sessionId)
      if (!usage) continue // 读不到就保持原值（可能是刚启动还没有 transcript）
      const windows = this.deps.windows ?? DEFAULT_CONTEXT_WINDOWS
      const resolved = resolveContextLimit({ configured: s.model, actual: usage.model ?? s.actualModel, officialProfile: this.deps.officialProfile?.(s) }, windows)
      let limit = resolved.limit
      let limitSource = resolved.source
      // 实际占用已经超过按模型名推断的上限：说明这个会话用的是更大的窗口（配置里没写 [1m]），按扩展窗口算。
      if (usage.tokens > limit && windows.extended > limit) {
        limit = windows.extended
        limitSource = 'official'
      }
      // 配置了有效 context 上限（会话设置或槽位，TK-59）：按它计算（不超过模型窗口）；超过时不再扩大窗口，百分比可以大于 100%。
      const cfgLimit = this.deps.configuredLimit?.(s)
      let modelWindow: number | undefined
      let limitSlot: string | undefined
      let limitBeforeWindow: number | undefined
      if (cfgLimit !== undefined && cfgLimit.limit !== undefined && cfgLimit.limit > 0) {
        modelWindow = limit
        limit = Math.min(cfgLimit.limit, limit)
        limitSource = cfgLimit.source === 'slot' ? 'slot' : 'config'
        // 来源明细（TK-61）：槽位名与截断前的原始上限，左栏悬停显示用
        if (cfgLimit.slot) limitSlot = cfgLimit.slot
        if (cfgLimit.raw !== undefined && cfgLimit.raw > limit) limitBeforeWindow = cfgLimit.raw
      }
      this.deps.set(s.name, { tokens: usage.tokens, limit, limitSource, ...(modelWindow !== undefined ? { modelWindow } : {}), ...(limitSlot !== undefined ? { limitSlot } : {}), ...(limitBeforeWindow !== undefined ? { limitBeforeWindow } : {}), at: usage.at ?? now, ...(usage.model ? { model: usage.model } : {}) })
    }
  }
}
