import { open } from 'node:fs/promises'

/** 一条 assistant 消息的用量（只含 usage / model / 时间戳 / sessionId，不读取消息正文）。 */
export interface UsageRecord {
  /** 时间戳（毫秒） */
  t: number
  /** message.id（或 requestId）：同一条消息在 transcript 里会被多次记录，按它去重 */
  id: string
  /** transcript 中的 sessionId */
  sid: string
  /** 会话名（agent-name 或 sessions.json 历史解析出来的）；解析不到的记录不入库 */
  n: string
  /** 模型 id */
  m: string
  i: number
  o: number
  cw: number
  cr: number
  /** 子 agent（sidechain）消息 */
  sc?: 1
  /** 已知是为哪个话题或任务花的，不用按时间推断 */
  ref?: string
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

export interface ParsedLine {
  /** agent-name 记录：该 transcript 所属的会话名 */
  agentName?: string
  /** assistant 用量（缺 n：由调用方按文件补上会话名） */
  usage?: Omit<UsageRecord, 'n'>
}

/**
 * 解析 transcript 的一行。只读取 usage / model / timestamp / sessionId / message.id / isSidechain 与 agent-name，
 * 不返回任何消息正文。截断 / 非法 JSON / 无 usage / 合成消息（<synthetic>）返回 undefined。
 */
export function parseTranscriptLine(line: string): ParsedLine | undefined {
  const s = line.trim()
  if (s === '') return undefined
  const isUsage = s.includes('"usage"')
  const isName = s.includes('"agent-name"')
  if (!isUsage && !isName) return undefined
  let e: unknown
  try {
    e = JSON.parse(s)
  } catch {
    return undefined
  }
  if (typeof e !== 'object' || e === null) return undefined
  const rec = e as {
    type?: unknown
    agentName?: unknown
    sessionId?: unknown
    timestamp?: unknown
    requestId?: unknown
    isSidechain?: unknown
    message?: { id?: unknown; model?: unknown; usage?: unknown }
  }
  if (rec.type === 'agent-name' && typeof rec.agentName === 'string' && rec.agentName !== '') return { agentName: rec.agentName }
  if (rec.type !== 'assistant') return undefined
  const model = rec.message?.model
  if (typeof model !== 'string' || model === '<synthetic>') return undefined
  const u = rec.message?.usage
  if (typeof u !== 'object' || u === null) return undefined
  const usage = u as Record<string, unknown>
  const t = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN
  if (!Number.isFinite(t) || typeof rec.sessionId !== 'string') return undefined
  const i = num(usage['input_tokens'])
  const o = num(usage['output_tokens'])
  const cw = num(usage['cache_creation_input_tokens'])
  const cr = num(usage['cache_read_input_tokens'])
  if (i + o + cw + cr === 0) return undefined
  const id = typeof rec.message?.id === 'string' ? rec.message.id : typeof rec.requestId === 'string' ? rec.requestId : undefined
  if (!id) return undefined
  return { usage: { t, id, sid: rec.sessionId, m: model, i, o, cw, cr, ...(rec.isSidechain === true ? { sc: 1 as const } : {}) } }
}

/**
 * 从 offset 起增量读取：只返回完整的行（以换行结束），offset 前进到最后一个换行之后；
 * 末尾没写完的半行留给下次。文件比 offset 短（被截断 / 轮转）时从头读。
 */
export async function readNewLines(file: string, offset: number): Promise<{ lines: string[]; offset: number; size: number }> {
  const fh = await open(file, 'r')
  try {
    const { size } = await fh.stat()
    const start = size < offset ? 0 : offset
    if (size === start) return { lines: [], offset: start, size }
    const buf = Buffer.alloc(size - start)
    await fh.read(buf, 0, buf.length, start)
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl === -1) return { lines: [], offset: start, size }
    const text = buf.subarray(0, lastNl + 1).toString('utf8')
    return { lines: text.split('\n').filter((l) => l !== ''), offset: start + lastNl + 1, size }
  } finally {
    await fh.close()
  }
}
