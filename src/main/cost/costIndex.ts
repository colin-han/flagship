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
  /** 该文件所属的会话名（agent-name 记录）；没有 → 不是受管会话的 transcript（用户自己用 claude 的），忽略 */
  name?: string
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

  private async scan(): Promise<number> {
    await this.load()
    const known = await this.deps.knownSessions()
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
        const prev = nextOffsets[file] ?? { off: 0 }
        let read
        try {
          read = await readNewLines(file, prev.off)
        } catch {
          continue
        }
        let owner = prev.name ?? known.get(name.replace(/\.jsonl$/, ''))
        const parsed = read.lines.map((l) => parseTranscriptLine(l))
        for (const p of parsed) if (p?.agentName && !owner) owner = p.agentName
        if (owner === undefined || !this.deps.isManaged(owner)) {
          // 不是受管会话：不推进偏移（之后若出现 agent-name 还能认出来），也不入库。
          continue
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
