import { appendFile, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'
import type { UsageRecord } from './transcriptReader'

/**
 * 分钟级用量（TK-317）：`<dataDir>/cost/<slug>/minutes.jsonl`，每行一条
 * `{ minute, agent, model, input, output, cacheRead, cacheWrite, messages }`，只存 token 与计数，不存正文，也不存金额——
 * 等效金额在查询时按当前价格表折算，改价格后曲线随之更新。
 *
 * 写入方式：每次扫描后把新增消息按「消息时间所在分钟 + 会话名 + 模型」汇总，**追加增量行**（迟到的消息归到它自己的分钟，只是多一行）；
 * 读取时同 key 的行求和合并。文件只增不乱；裁剪（超过保留期的行）时把合并后的结果原子重写，顺带压缩。
 */
export interface MinuteRow {
  /** 该分钟的起点（ISO，UTC，秒与毫秒为 0） */
  minute: string
  /** 会话名 */
  agent: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  messages: number
}

/** minutes.jsonl 保留期：30 天。 */
export const MINUTES_RETENTION_MS = 30 * 24 * 3_600_000
/** 裁剪最小间隔：1 小时（裁剪要重写整个文件，不必每分钟做）。 */
export const PRUNE_EVERY_MS = 3_600_000
const MINUTE_MS = 60_000

const keyOf = (r: Pick<MinuteRow, 'minute' | 'agent' | 'model'>): string => `${r.minute}\u0000${r.agent}\u0000${r.model}`

const isRow = (v: unknown): v is MinuteRow => {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r.minute === 'string' && typeof r.agent === 'string' && typeof r.model === 'string' && ['input', 'output', 'cacheRead', 'cacheWrite', 'messages'].every((k) => typeof r[k] === 'number')
}

/** 把逐条消息按分钟 / 会话 / 模型汇总。 */
export function aggregateMinutes(records: readonly UsageRecord[]): MinuteRow[] {
  const map = new Map<string, MinuteRow>()
  for (const r of records) {
    const minute = new Date(Math.floor(r.t / MINUTE_MS) * MINUTE_MS).toISOString()
    const k = keyOf({ minute, agent: r.n, model: r.m })
    const row = map.get(k) ?? { minute, agent: r.n, model: r.m, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0 }
    row.input += r.i
    row.output += r.o
    row.cacheRead += r.cr
    row.cacheWrite += r.cw
    row.messages += 1
    map.set(k, row)
  }
  return [...map.values()].sort((a, b) => a.minute.localeCompare(b.minute) || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model))
}

/** 同 key（分钟 + 会话 + 模型）的行求和。 */
export function mergeMinuteRows(rows: readonly MinuteRow[]): MinuteRow[] {
  const map = new Map<string, MinuteRow>()
  for (const r of rows) {
    const k = keyOf(r)
    const cur = map.get(k)
    if (!cur) map.set(k, { ...r })
    else {
      cur.input += r.input
      cur.output += r.output
      cur.cacheRead += r.cacheRead
      cur.cacheWrite += r.cacheWrite
      cur.messages += r.messages
    }
  }
  return [...map.values()]
}

export class MinuteStore {
  private rows = new Map<string, MinuteRow>()
  private loaded = false
  private lastPruneAt = 0

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now
  ) {}

  private get file(): string {
    return join(this.dir, 'minutes.jsonl')
  }

  private add(r: MinuteRow): void {
    const k = keyOf(r)
    const cur = this.rows.get(k)
    if (!cur) this.rows.set(k, { ...r })
    else {
      cur.input += r.input
      cur.output += r.output
      cur.cacheRead += r.cacheRead
      cur.cacheWrite += r.cacheWrite
      cur.messages += r.messages
    }
  }

  /**
   * 载入；文件不存在（首次上线 / 重建后）时用 usage 记录回填，一次性完成：原子写入，崩溃只会让文件仍不存在，下次重新回填，所以可重入。
   * 已存在则不回填（之后的增量由 append 负责）。
   */
  async load(backfillFrom: () => readonly UsageRecord[]): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    let text: string | undefined
    try {
      text = await readFile(this.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    if (text === undefined) {
      for (const r of aggregateMinutes(backfillFrom())) this.add(r)
      await this.rewrite()
      return
    }
    for (const line of text.split('\n')) {
      if (line === '') continue
      try {
        const v: unknown = JSON.parse(line)
        if (isRow(v)) this.add(v)
      } catch {
        // 截断的最后一行：忽略
      }
    }
  }

  /** 追加新增消息的分钟汇总（增量行）。 */
  async append(records: readonly UsageRecord[]): Promise<void> {
    if (records.length === 0) return
    const inc = aggregateMinutes(records)
    await mkdir(this.dir, { recursive: true })
    await appendFile(this.file, inc.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    for (const r of inc) this.add(r)
  }

  /** 合并后的全部行（只读视图）。 */
  all(): MinuteRow[] {
    return [...this.rows.values()]
  }

  /** 丢掉全部内存与文件（重建索引时用）。 */
  async reset(): Promise<void> {
    this.rows = new Map()
    this.loaded = true
    await rm(this.file, { force: true })
  }

  /** 裁掉超过保留期的行，并把合并后的结果原子重写（压缩）；距上次不足 PRUNE_EVERY_MS 时跳过。返回是否执行。 */
  async prune(force = false): Promise<boolean> {
    const t = this.now()
    if (!force && this.lastPruneAt !== 0 && t - this.lastPruneAt < PRUNE_EVERY_MS) return false
    this.lastPruneAt = t
    const cutoff = t - MINUTES_RETENTION_MS
    let dropped = false
    for (const [k, r] of this.rows) {
      if (Date.parse(r.minute) < cutoff) {
        this.rows.delete(k)
        dropped = true
      }
    }
    if (dropped) await this.rewrite()
    return true
  }

  private async rewrite(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const sorted = [...this.rows.values()].sort((a, b) => a.minute.localeCompare(b.minute) || a.agent.localeCompare(b.agent))
    await writeFileAtomic(this.file, sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length > 0 ? '\n' : ''))
  }
}
