import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'
import { MinuteStore, type MinuteRow } from './minuteStore'
import { parseTranscriptLine, readNewLines, type UsageRecord } from './transcriptReader'

/**
 * 成本索引（每个项目一份），缓存在 `<dataDir>/cost/<slug>/`：
 * - `usage.jsonl`：去重后的逐条消息用量（只含 usage / model / 时间 / sessionId / 会话名，没有任何消息正文），追加写；
 * - `offsets.json`：每个 transcript 文件已读到的偏移，增量扫描只解析新增的行。
 *
 * 为什么用 jsonl 而不是 sqlite：数据量小（一条消息约 150 字节，万级消息 ≈ 1.5MB）、只追加、可全量重建、
 * 不引入原生依赖（node-pty 之外 app 没有别的原生模块）；归集与聚合在查询时在内存里完成，
 * 任务窗口随事件变化而变化，不能在写入时固化。
 */
export interface FileOffset {
  /** 已读到的字节偏移（只前进到完整行之后） */
  off: number
  /** 该文件所属的会话名（agent-name 记录 / sessions.json 历史）；没有 → 还认不出归属 */
  name?: string
  /** 非受管文件（TK-326）：已读到 off 但不入库；只在文件增长或受管名单变化（gen 不同）时才再看，不再整文件重读 */
  skip?: true
  /** 判定为 skip 时的受管名单版本（见 {@link CostIndexDeps.rosterKey}） */
  gen?: string
}

/** 一次扫描的统计（日志用）。 */
export interface ScanStats {
  files: number
  /** 实际读取内容的文件数 */
  read: number
  bytes: number
  ms: number
}

export interface CostIndexDeps {
  /** 索引目录（`<dataDir>/cost/<slug>`） */
  dir: string
  /** 需要扫描的 transcript 目录（各会话 cwd 对应的 `~/.claude/projects/<编码>`） */
  transcriptDirs: () => Promise<string[]>
  /** 是否受管会话名（不是则忽略该 transcript） */
  isManaged: (sessionName: string) => boolean
  /** sessions.json 历史里的 sessionId → 会话名（补 agent-name 缺失的情况） */
  knownSessions: () => Promise<ReadonlyMap<string, string>>
  /** 受管会话名单 / 归属的版本串：变了就重新判定被跳过的非受管文件（TK-326；如新增 worker） */
  rosterKey?: () => string
  /** 读取文件新增行（缺省 {@link readNewLines}；测试注入以计数） */
  readLines?: typeof readNewLines
  /** 当前时间（分钟数据裁剪用，测试注入） */
  now?: () => number
}

export class ProjectCostIndex {
  private records: UsageRecord[] = []
  private seen = new Set<string>()
  private offsets: Record<string, FileOffset> = {}
  private loaded = false
  private chain: Promise<unknown> = Promise.resolve()
  private readonly minutes: MinuteStore

  constructor(private readonly deps: CostIndexDeps) {
    this.minutes = new MinuteStore(deps.dir, deps.now)
  }

  private get usageFile(): string {
    return join(this.deps.dir, 'usage.jsonl')
  }
  private get offsetsFile(): string {
    return join(this.deps.dir, 'offsets.json')
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      for (const line of (await readFile(this.usageFile, 'utf8')).split('\n')) {
        if (line === '') continue
        try {
          const r = JSON.parse(line) as UsageRecord
          if (!this.seen.has(r.id)) {
            this.seen.add(r.id)
            this.records.push(r)
          }
        } catch {
          // 截断的最后一行：忽略（下次重新扫描会补上，因为偏移只在写入成功后才保存）
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    try {
      this.offsets = JSON.parse(await readFile(this.offsetsFile, 'utf8')) as Record<string, FileOffset>
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.offsets = {}
    }
    // 分钟级数据（TK-317）：minutes.jsonl 不存在（首次上线）时用 usage.jsonl 回填；失败不影响日 / 小时统计
    try {
      await this.minutes.load(() => this.records)
    } catch (e) {
      console.error('[成本] 载入分钟数据失败：', e instanceof Error ? e.message : String(e))
    }
  }

  /** 串行执行（扫描与重建不并发）。 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  /** 增量扫描一遍：返回新增的消息数。 */
  refresh(): Promise<number> {
    return this.serial(() => this.scan())
  }

  /** 全量重建：清掉缓存后重新扫描全部 transcript。 */
  rebuild(): Promise<number> {
    return this.serial(async () => {
      this.records = []
      this.seen = new Set()
      this.offsets = {}
      this.loaded = true
      await rm(this.usageFile, { force: true })
      await rm(this.offsetsFile, { force: true })
      await this.minutes.reset()
      return this.scan()
    })
  }

  /** 当前全部记录（只读视图）。 */
  async all(): Promise<readonly UsageRecord[]> {
    await this.serial(() => this.load())
    return this.records
  }

  /** 分钟级用量行（已合并；只含最近 30 天）。 */
  async minuteRows(): Promise<MinuteRow[]> {
    await this.serial(() => this.load())
    return this.minutes.all()
  }

  /** 最近一次扫描的统计。 */
  lastStats: ScanStats = { files: 0, read: 0, bytes: 0, ms: 0 }

  private async scan(): Promise<number> {
    const t0 = Date.now()
    await this.load()
    const known = await this.deps.knownSessions()
    const gen = `${this.deps.rosterKey?.() ?? ''}|${known.size}`
    const readLines = this.deps.readLines ?? readNewLines
    const stats: ScanStats = { files: 0, read: 0, bytes: 0, ms: 0 }
    const fresh: UsageRecord[] = []
    const nextOffsets = { ...this.offsets }
    for (const dir of await this.deps.transcriptDirs()) {
      let names: string[]
      try {
        names = (await readdir(dir)).filter((n) => n.endsWith('.jsonl'))
      } catch {
        continue // 目录不存在（会话从未启动过）
      }
      for (const name of names) {
        const file = join(dir, name)
        stats.files++
        const prev = nextOffsets[file] ?? { off: 0 }
        const fileKnown = known.get(name.replace(/\.jsonl$/, ''))
        let start = prev.off
        // 被跳过的非受管文件：受管名单变了，且现在认得出归属 → 从头补录；否则只看新增部分
        if (prev.skip && prev.gen !== gen) {
          const o = prev.name ?? fileKnown
          if (o !== undefined && this.deps.isManaged(o)) start = 0
        }
        let read
        try {
          read = await readLines(file, start)
        } catch {
          continue
        }
        if (read.lines.length > 0) {
          stats.read++
          stats.bytes += read.offset - (read.offset >= start ? start : 0)
        }
        let owner = prev.name ?? fileKnown
        let parsed = read.lines.map((l) => parseTranscriptLine(l))
        for (const p of parsed) if (p?.agentName && !owner) owner = p.agentName
        if (owner === undefined || !this.deps.isManaged(owner)) {
          // 非受管：记录偏移与判定时的名单版本（TK-326），文件没增长就不再读取；之后出现 agent-name / 名单变化都能重新认出来
          nextOffsets[file] = { off: read.offset, ...(owner !== undefined ? { name: owner } : {}), skip: true, gen }
          continue
        }
        if (prev.skip && start > 0) {
          // 之前被跳过、现在认出是受管会话：从头补录整个文件
          try {
            read = await readLines(file, 0)
          } catch {
            continue
          }
          stats.read++
          stats.bytes += read.offset
          parsed = read.lines.map((l) => parseTranscriptLine(l))
        }
        for (const p of parsed) {
          const u = p?.usage
          if (!u || this.seen.has(u.id)) continue
          this.seen.add(u.id)
          fresh.push({ ...u, n: owner })
        }
        nextOffsets[file] = { off: read.offset, name: owner }
      }
    }
    stats.ms = Date.now() - t0
    this.lastStats = stats
    if (fresh.length > 0) {
      await mkdir(this.deps.dir, { recursive: true })
      await appendFile(this.usageFile, fresh.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      this.records.push(...fresh)
      // 分钟汇总（增量行）；失败只记日志，不影响原始用量入库
      try {
        await this.minutes.append(fresh)
      } catch (e) {
        console.error('[成本] 写入分钟数据失败：', e instanceof Error ? e.message : String(e))
      }
    }
    try {
      await this.minutes.prune()
    } catch (e) {
      console.error('[成本] 裁剪分钟数据失败：', e instanceof Error ? e.message : String(e))
    }
    const changed = JSON.stringify(nextOffsets) !== JSON.stringify(this.offsets)
    this.offsets = nextOffsets
    if (changed) {
      await mkdir(this.deps.dir, { recursive: true })
      await writeFileAtomic(this.offsetsFile, JSON.stringify(nextOffsets) + '\n')
    }
    return fresh.length
  }
}
